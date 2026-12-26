"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Members — toolbar (description / invite) + filter bar + a bulk bar, over the shared
// DataTable in SERVER mode: the `members.page` read pages members and invitations together on the
// keyset contract (`useKeysetList` + the table's `ListFooter`, LST-8 #7490), so the browser holds the
// pages it asked for and never the whole org. No count pill: the console carries no list counts. A pending invitation says when it was sent and can be re-sent (R6 E-13); the viewer's
// own row offers no suspend or remove (R6 E-10); and the selection is always a subset of the rows on
// screen, so a bulk action acts on what the person can see (R6 E-11). Real members + pending invitations, filtered SERVER-SIDE by the `members.page` GET
// procedure (rows + facets), prefetched by the route with the `members.gate` read that decides the
// toolbar (#6129). Inline role change, suspend/reactivate (real PDP grant revoke), remove, invite
// and cancel all go through `useActionMutation`: each row shows its own pending state, and the
// list is invalidated when the write settles.

import type { CellContext, ColumnDef } from "@tanstack/react-table";
import { useQuery } from "@tanstack/react-query";
import { MoreHorizontal, Plus, Shield, Users } from "lucide-react";
import { useTranslations } from "next-intl";
import { useSearchParams } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import { setMemberSuspended } from "@/app/server/actions/members";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { RegionNotice, useRegionNotice } from "@/lib/actions/region-notice";
import { ClassificationControl } from "@/components/classification/classification-control";
import { RegionError } from "@repo/ui/region-error";
import { useAssignmentsForKind } from "@/lib/query/use-classification-query";
import type { AssignedValue } from "@/lib/queries/classification";
import { DataTable } from "@/components/data-table";
import { InviteMemberDialog } from "@/components/settings/members/invite-member-dialog";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { type ActionResult, describeActionError } from "@/lib/actions/result";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { type KeysetList, useKeysetList } from "@/lib/query/use-keyset-list";
import { hrefWithParamPatch, selectionFromUrl, selectionPatch } from "@/lib/query/view-url-params";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { useMembersGateQuery } from "@/lib/query/use-members-query";
import type { MembersListRow } from "@/lib/queries/members";
import { orpc } from "@/lib/rpc/client";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useMembersFilters } from "@/lib/stores/use-settings-filters";
import { type DateLocale, formatRelative } from "@repo/format";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { EmptyState } from "@repo/ui/empty";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { MultiCombobox } from "@repo/ui/multi-combobox";
import { SectionHeading } from "@repo/ui/section-heading";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@repo/ui/select";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { authClient } from "@/lib/auth/client";
import { type OrgRole, toOrgRole, toPdpRole } from "@/lib/authz/org-access-control";
import { useNoticeCopy } from "@/components/gifts/banners/gift-notice-copy";
import { ReadOnlyStrip } from "@/components/gifts/read-only-strip";
import { BUILT_IN_ROLE_LABELS, roleDisplayName } from "@/lib/authz/registry";
import { userInitials } from "@/lib/user-display";
import {
  ASSIGNABLE_ROLE_OPTIONS,
  DEFAULT_MEMBERS_FILTERS,
  MEMBER_ROLE_FILTER_OPTIONS,
  MEMBER_STATUS_OPTIONS,
  type MemberRowView,
  normalizeMembersQuery,
} from "./members-filters";
import {
  MANAGED_BY_IDP,
  managedRoleLine,
  managedRoleReason,
  managedTeamChipTitle,
} from "@/components/settings/sso-group-mapping/group-mapping-copy";
import { viaAuth } from "./auth-action";
import { PeopleListSkeleton } from "./people-skeleton";

// A member's lifecycle state is not one of the product statuses `statusTier()` knows —
// "suspended" would fall through to `idle` by accident rather than by decision — so the tier
// is stated here and the SHARED badge renders it. This replaces a file-local `StatusBadge`
// that collided by name with @repo/ui's and with the one in billing/transactions-table.tsx.
const MEMBER_STATUS_TIER: Record<MemberRowView["status"], StatusTier> = {
  active: "active",
  pending: "pending",
  suspended: "idle",
};

/** The grayscale pill for one member's lifecycle state. */
function MemberStatusBadge({ status }: { status: MemberRowView["status"] }) {
  const t = useTranslations("settings.members");
  return (
    <StatusBadge
      status={status}
      tier={MEMBER_STATUS_TIER[status]}
      label={<span className="capitalize">{t(`status.${status}`)}</span>}
    />
  );
}

/**
 * What one row's actions menu is a menu FOR — the second half of its accessible name.
 *
 * Every row's trigger used to be called just "Manage", which is the defect
 * `e2e/audit/destructive.spec.ts` names in its own header: N identically-named controls, so a
 * locator resolves one of them and records the verdict against whichever it happened to be. Two
 * readers are hurt by it and both are served here:
 *
 *   · a screen-reader user, who hears "Manage" N times down a column and cannot tell which person
 *     each button belongs to;
 *   · anything that has to REACH a specific row — `destructive-actions.yaml` carries one entry per
 *     control, and `Cancel invitation` exists only on an invitation's menu while `Reactivate` exists
 *     only on a suspended member's, so a chain that opens "the first Manage" opens the wrong menu
 *     for two of the four row controls and withholds their verdict.
 *
 * The KIND comes before the name so the prefix is selectable on its own ("Manage member …",
 * "Manage suspended member …", "Manage invitation …") without any fixture having to be named.
 */
function rowMenuSubject(r: MemberRowView, t: MembersT): string {
  if (r.kind !== "member") return t("subject.invitation", { name: r.name });
  return r.status === "suspended"
    ? t("subject.suspended", { name: r.name })
    : t("subject.member", { name: r.name });
}

/**
 * A destructive members action a person has asked for but not yet confirmed.
 *
 * Five of this table's controls take something away — removing a member (1), cancelling an
 * invitation (2), suspending (3), and the two bulk actions (4, 5) — which is why the union below has
 * five variants. Reactivating gives access back, so it runs on the click with no question and no
 * toast: the row's status pill is the confirmation (confirmation ladder, #10094). Each is recorded in
 * `apps/console/destructive-actions.yaml` (`members.*`), and each now opens the console's ONE
 * confirmation, `ConfirmAction`. Held as a single discriminated union rather than six booleans: the
 * dialog is one component, so its copy has to be derived from one value, and six independent flags
 * make "two dialogs open at once" representable.
 */
type PendingMemberAction =
  | { kind: "remove"; memberId: string; who: string }
  | { kind: "cancel-invite"; invitationId: string; who: string }
  | { kind: "suspend"; memberId: string; who: string }
  | { kind: "bulk-remove"; count: number }
  | { kind: "bulk-suspend"; count: number };

/** The `settings.members` translator the table's non-hook helpers are handed. */
export type MembersT = ReturnType<typeof useTranslations<"settings.members">>;

interface ConfirmCopy {
  title: string;
  description: string;
  confirmLabel: string;
}

/**
 * What the confirmation holds before anything has been asked for.
 *
 * Never painted — a closed `AlertDialog` renders no content at all — but the dialog is mounted from
 * the first render, so the fields have to hold something, and an empty title on an
 * `AlertDialogTitle` is a nameless dialog rather than an unused one.
 */
function closedCopy(t: MembersT): ConfirmCopy {
  return { title: t("confirm.closedTitle"), description: "", confirmLabel: t("confirm.closedLabel") };
}

/**
 * The confirmation copy for one pending action.
 *
 * Every `confirmLabel` is distinct from the dialog's own "Cancel" escape AND from the trigger that
 * opened it. Two buttons reading "Cancel" is the one confirmation that means nothing, and a confirm
 * label identical to the trigger gives the destructive-action spec's locator two matches on one
 * page — an ambiguity it reports as a withheld verdict rather than a pass. Cancelling an invitation
 * is therefore confirmed with "Revoke invitation": the menu item says "Cancel invitation" and the
 * way out says "Cancel", so a third spelling is what keeps all three legible.
 */
function confirmCopy(pending: PendingMemberAction, t: MembersT): ConfirmCopy {
  switch (pending.kind) {
    case "remove":
      return {
        title: t("confirm.removeTitle"),
        description: t("confirm.removeDescription", { who: pending.who }),
        confirmLabel: t("confirm.removeLabel"),
      };
    case "cancel-invite":
      return {
        title: t("confirm.cancelInviteTitle"),
        description: t("confirm.cancelInviteDescription", { who: pending.who }),
        confirmLabel: t("confirm.cancelInviteLabel"),
      };
    case "suspend":
      return {
        title: t("confirm.suspendTitle"),
        description: t("confirm.suspendDescription", { who: pending.who }),
        confirmLabel: t("confirm.suspendLabel"),
      };
    case "bulk-remove":
      return {
        title: t("confirm.bulkRemoveTitle"),
        description: t("confirm.bulkRemoveDescription", { count: pending.count }),
        confirmLabel: t("confirm.bulkRemoveLabel"),
      };
    case "bulk-suspend":
      return {
        title: t("confirm.bulkSuspendTitle"),
        description: t("confirm.bulkSuspendDescription", { count: pending.count }),
        confirmLabel: t("confirm.bulkSuspendLabel"),
      };
  }
}

/**
 * A compact, borderless Select for a member's role.
 *
 * This is a FORM control that performs a mutation, not a filter — the console filter
 * standard bans Radix Selects from filter bars, and the role FILTER above is a facet. The two
 * option lists are deliberately different: `owner` is filterable but not assignable.
 */
function RoleSelect({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const t = useTranslations("settings.members");
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger
        size="sm"
        aria-label={t("roleLabel")}
        className="h-7 w-auto gap-1 border-0 bg-transparent px-2 text-xs font-medium shadow-none hover:bg-muted focus-visible:ring-0"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {ASSIGNABLE_ROLE_OPTIONS.map((ro) => (
          <SelectItem key={ro} value={ro} className="text-xs">
            {BUILT_IN_ROLE_LABELS[ro]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

// ── STABLE CELLS (#5023) ─────────────────────────────────────────────────────────────────────
//
// Every cell below is a MODULE-LEVEL component, and the columns that name them are memoized on
// `canManage` alone. That is the whole fix, and the reason is how the table renders a cell:
// `DataTable` calls TanStack's `flexRender(columnDef.cell, ctx)`, which for a function is
// `React.createElement(cell, ctx)` — the `cell` function IS the component type. The columns used to
// be array literals rebuilt on every render of `MembersTable`, so every `({ row }) => …` was a NEW
// type each time, and React unmounted and re-created every cell on every re-render. A window-focus
// refetch, a `useSession` tick, the collaboration or classification query settling, a debounced
// keystroke, a checkbox ticked in another row — any of them tore down the cell holding an open Base
// UI row menu, which closed it under the person using it. `e2e/audit/destructive.spec.ts` saw the
// same thing as a withheld verdict ("not rendered … for this persona").
//
// What changes from render to render — the selection, the pending-action writer, the role writer,
// the classification map — travels through `MembersCellsContext` instead. A context change
// RE-RENDERS a consumer; only a new component type REMOUNTS it.
// `tests/components/members-table-stable-cells.test.tsx` holds a real menu open across both.

/** The per-render state the table's cells read, delivered by context so no cell type changes. */
interface MembersCells {
  canManage: boolean;
  /** Re-sends a pending invitation (no confirmation: it removes nothing). */
  resend: (row: MemberRowView) => void;
  /** Gives a suspended member access back (no confirmation: it removes nothing). */
  reactivate: (memberId: string) => void;
  /** Row keys with a write in flight: their controls are disabled until it settles. */
  busy: ReadonlySet<string>;
  selected: ReadonlySet<string>;
  toggle: (key: string) => void;
  askFor: (action: PendingMemberAction) => void;
  changeRole: (memberId: string, value: string) => void;
  classMap: Record<string, AssignedValue[]>;
}

const MembersCellsContext = createContext<MembersCells | null>(null);

/**
 * The classification map before its query answers. One module-level object rather than a `{}`
 * default in the destructure, which would be a new value every render and re-render every cell
 * through the context for nothing.
 */
const NO_CLASSIFICATIONS: Record<string, AssignedValue[]> = {};

/** The members table's cell state; a cell rendered outside `MembersTable` is a wiring defect. */
function useMembersCells(): MembersCells {
  const ctx = useContext(MembersCellsContext);
  if (!ctx) {
    throw new Error("A members-table cell rendered outside MembersCellsContext.");
  }
  return ctx;
}

/** The row-selection checkbox. The viewer's own row has none: no bulk action applies to yourself. */
function SelectCell({ row }: CellContext<MemberRowView, unknown>) {
  const { selected, toggle } = useMembersCells();
  const t = useTranslations("settings.members");
  const r = row.original;
  if (r.isYou) return null;
  return (
    <input
      type="checkbox"
      aria-label={t("selectLabel", { name: r.name })}
      className="size-4 cursor-pointer accent-ink align-middle"
      checked={selected.has(r.key)}
      onChange={() => toggle(r.key)}
    />
  );
}

/** Avatar, name, address and (members only) classification chips. */
function MemberCell({ row }: CellContext<MemberRowView, unknown>) {
  const { canManage, classMap } = useMembersCells();
  const t = useTranslations("settings.members");
  const r = row.original;
  return (
    <div className="flex items-center gap-2.5">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full border bg-muted font-mono text-ui-xs text-muted-foreground">
        {r.avatar}
      </span>
      {/* THE MEMBER CELL WRAPS, so the row's LAST column stays on screen. Table cells are
          `whitespace-nowrap`, and the shell's table wrapper is `overflow-x: clip` (no scroll
          container, by design — `@repo/ui/table`), so one long monospace address used to set
          this column's width and push Status, Last active and the "Manage …" trigger every
          per-row destructive control hangs off past the clip edge. Measured on the release
          gate at 1280px: all three clipped, unreachable by a person and by Playwright alike.
          `break-all` on the address gives the column a small min-content width, so the
          table's auto layout shrinks this column instead of overflowing. */}
      <div className="flex min-w-0 flex-col whitespace-normal">
        <span className="flex items-center gap-1.5 break-words text-foreground">
          {r.name}
          {r.isYou && (
            <span className="rounded-full border px-1.5 py-px font-mono text-ui-3xs uppercase tracking-wide text-muted-foreground">
              {t("you")}
            </span>
          )}
        </span>
        <span className="break-all font-mono text-ui-2xs text-muted-foreground">
          {r.meta}
        </span>
        {r.expiry && <InvitationExpiryLine row={r} />}
        {/* Classification (Workstream B) — members only (not invites). */}
        {r.kind === "member" && (
          <ClassificationControl
            kind="member"
            id={r.refId}
            canEdit={canManage}
            initialAssignments={classMap[r.refId]}
            className="mt-1"
            compact
          />
        )}
      </div>
    </div>
  );
}

/**
 * When a pending invitation's link stops working, against the page's `asOf` like every relative time
 * here (#5377). Better Auth keeps an expired invitation `pending`, so this comparison is the only
 * thing that tells the two apart.
 */
export function invitationExpiry(
  expiresAt: string,
  asOf: string | undefined,
  t: MembersT,
  locale: DateLocale = "en-GB",
): { label: string; expired: boolean } {
  const now = asOf ? new Date(asOf) : undefined;
  const expired = new Date(expiresAt).getTime() <= (now ?? new Date()).getTime();
  const when = formatRelative(expiresAt, now, locale);
  return { label: expired ? t("expired", { when }) : t("expires", { when }), expired };
}

/**
 * The invitation's expiry under its sent line. An expired one says so and, for a manager, offers
 * Resend right there — the same write as the menu's "Resend invitation", which issues a fresh link.
 */
function InvitationExpiryLine({ row: r }: { row: MemberRowView }) {
  const { canManage, resend, busy } = useMembersCells();
  const t = useTranslations("settings.members");
  if (!r.expiry) return null;
  const reason = resendReason(r, t);
  return (
    <span className="flex flex-wrap items-center gap-2 font-mono text-ui-2xs text-muted-foreground">
      <span>{t("link", { state: r.expiry.label })}</span>
      {r.expiry.expired && canManage && (
        <DisabledReason reason={reason}>
          <Button
            variant="outline"
            size="xs"
            disabled={busy.has(r.key)}
            onClick={() => resend(r)}
            aria-label={t("resendLabel", { name: r.name })}
          >
            {t("resend")}
          </Button>
        </DisabledReason>
      )}
    </span>
  );
}

/** The owner's fixed label, an editable role for a manageable member, plain text otherwise. */
function RoleCell({ row }: CellContext<MemberRowView, unknown>) {
  const { canManage, changeRole, busy } = useMembersCells();
  const t = useTranslations("settings.members");
  const r = row.original;
  if (r.kind === "member" && r.role === "owner") {
    return (
      <span className="flex flex-col">
        <span className="inline-flex items-center gap-1.5 px-2 text-xs font-medium text-foreground">
          <Shield size={13} className="text-muted-foreground" />
          {BUILT_IN_ROLE_LABELS.owner}
        </span>
        {/* An owner on a linked team is the one person the group does not move (#8651 Q11). */}
        {r.managedTeams ? (
          <span className="px-2 text-ui-2xs text-text-secondary">{t("ownersNeverChanged")}</span>
        ) : null}
      </span>
    );
  }
  if (r.kind === "member" && canManage) {
    // A role a group mapping sets is the identity provider's (#8651 Q4): the server refuses a hand
    // change, so the select is disabled with the group named rather than live and refused.
    const managed = r.roleManagedBy;
    return (
      <span className="flex flex-col">
        <DisabledReason reason={managed ? managedRoleReason(managed) : null}>
          <RoleSelect
            value={r.role}
            disabled={r.status === "suspended" || busy.has(r.key) || managed !== undefined}
            onChange={(v) => changeRole(r.refId, v)}
          />
        </DisabledReason>
        {managed ? <span className="px-2 text-ui-2xs text-text-secondary">{managedRoleLine(managed)}</span> : null}
      </span>
    );
  }
  return (
    <span className="px-2 text-xs font-medium text-foreground">
      {roleDisplayName(r.role)}
    </span>
  );
}

/** A row's team chips, or a dashed "No team" placeholder. */
function TeamsCell({ row }: CellContext<MemberRowView, unknown>) {
  const t = useTranslations("settings.members");
  return (
    <div className="flex flex-wrap gap-1.5">
      {row.original.teams.length > 0 ? (
        row.original.teams.map((team) => {
          // A linked team's chip carries the managed mark's ringed dot and says which group put
          // the member there (#8651 Q3).
          const linked = row.original.managedTeams?.has(team) === true;
          return (
            <span
              key={team}
              title={linked ? managedTeamChipTitle(team, row.original.managedTeams?.get(team) ?? null) : undefined}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-ui-2xs text-muted-foreground"
            >
              {linked ? <StatusBadge status="managed" tier="idle" showLabel={false} aria-hidden /> : null}
              {team}
              {linked ? <span className="sr-only"> ({MANAGED_BY_IDP})</span> : null}
            </span>
          );
        })
      ) : (
        <span className="rounded-full border border-dashed px-2 py-0.5 font-mono text-ui-2xs text-text-tertiary">
          {t("noTeam")}
        </span>
      )}
    </div>
  );
}

/** The row's lifecycle pill; an invitation whose link has expired says so instead of "Pending". */
function StatusCell({ row }: CellContext<MemberRowView, unknown>) {
  const t = useTranslations("settings.members");
  if (row.original.expiry?.expired) {
    return <StatusBadge status="expired" tier="disabled" label={t("expiredBadge")} />;
  }
  return <MemberStatusBadge status={row.original.status} />;
}

/**
 * What a member can do in an org whose gifted plan ended (#8089, gift-design SPEC §4): the owner keeps
 * full access, everyone else can view and change nothing. Nobody is removed. An invitation has none.
 */
function AccessCell({ row }: CellContext<MemberRowView, unknown>) {
  const words = useNoticeCopy();
  const r = row.original;
  if (r.kind !== "member") return <span className="text-muted-foreground">—</span>;
  return toPdpRole(r.role) === "owner" ? (
    <StatusBadge status="active" label={words.accessFull} />
  ) : (
    <StatusBadge status="disabled" label={words.accessViewOnly} />
  );
}

/** When the member was last active, already formatted by the row builder against the page's `asOf`. */
function ActivityCell({ row }: CellContext<MemberRowView, unknown>) {
  return (
    <span className="whitespace-nowrap font-mono text-xs text-muted-foreground">
      {row.original.activity}
    </span>
  );
}

/**
 * Why a pending invitation cannot be re-sent from here, or null when it can. A re-send repeats the
 * invitation at its role, and only the three invitable roles can be sent; anything else (a role
 * stored by an older path) is cancelled and invited again instead.
 */
function resendReason(r: MemberRowView, t: MembersT): string | null {
  const role = toOrgRole(r.role);
  return role && role !== "owner"
    ? null
    : t("resendRefused");
}

/**
 * One row's "Manage …" menu. Every destructive item only RECORDS the action (`askFor`); the table's
 * one `ConfirmAction` decides whether it happens. The owner's row has no menu, and neither has the
 * viewer's own: suspending or removing yourself from this table is not something it offers.
 */
function ActionsCell({ row }: CellContext<MemberRowView, unknown>) {
  const { askFor, busy, resend, reactivate } = useMembersCells();
  const t = useTranslations("settings.members");
  const r = row.original;
  if (r.kind === "member" && r.role === "owner") return null;
  if (r.isYou) return null;
  // A row whose write is in flight takes no second one: the menu is closed to it and the trigger
  // says so, which is also the double-submit guard for a confirmation answered twice.
  const pending = busy.has(r.key);
  return (
    <div className="text-right">
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={pending}
          render={
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={t("manageLabel", { subject: rowMenuSubject(r, t) })}
              aria-busy={pending || undefined}
              disabled={pending}
            >
              <MoreHorizontal size={16} />
            </Button>
          }
        />
        <DropdownMenuContent align="end" className="w-56">
          {r.kind === "member" ? (
            <>
              {r.status === "suspended" ? (
                <DropdownMenuItem
                  onClick={() => reactivate(r.refId)}
                >
                  {t("reactivate")}
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem
                  onClick={() =>
                    askFor({ kind: "suspend", memberId: r.refId, who: r.name })
                  }
                >
                  {t("suspend")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onClick={() =>
                  askFor({ kind: "remove", memberId: r.refId, who: r.name })
                }
              >
                {t("removeFromOrg")}
              </DropdownMenuItem>
            </>
          ) : (
            <>
              <DropdownMenuItem disabledReason={resendReason(r, t)} onClick={() => resend(r)}>
                {t("resendInvitation")}
              </DropdownMenuItem>
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onClick={() =>
                  askFor({
                    kind: "cancel-invite",
                    invitationId: r.refId,
                    who: r.name,
                  })
                }
              >
                {t("cancelInvitation")}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * The table's columns. They depend on `canManage` — whether the select and actions columns exist at
 * all — and on `lapsed`, whether the Access column of an org whose gifted plan ended exists (#8089).
 * Every `cell` is a module-level component, so the same two answers always yield the same types.
 */
function membersColumns(canManage: boolean, lapsed: boolean, t: MembersT): ColumnDef<MemberRowView>[] {
  const selectCols: ColumnDef<MemberRowView>[] = canManage
    ? [{ id: "select", header: "", enableSorting: false, cell: SelectCell }]
    : [];
  const actionCols: ColumnDef<MemberRowView>[] = canManage
    ? [{ id: "actions", header: "", enableSorting: false, cell: ActionsCell }]
    : [];
  return [
    ...selectCols,
    { id: "member", header: t("columns.member"), enableSorting: false, cell: MemberCell },
    { id: "role", header: t("columns.role"), enableSorting: false, cell: RoleCell },
    { id: "teams", header: t("columns.teams"), enableSorting: false, cell: TeamsCell },
    { accessorKey: "status", header: t("columns.status"), cell: StatusCell },
    ...(lapsed ? [{ id: "access", header: t("columns.access"), enableSorting: false, cell: AccessCell }] : []),
    {
      accessorKey: "activity",
      header: t("columns.lastActive"),
      enableSorting: false,
      cell: ActivityCell,
    },
    ...actionCols,
  ];
}

/** Every read the members page shows; each write below invalidates all of them. */
const MEMBERS_READS = [orpc.members.key()];

/** One row of a bulk write: the row's key, its name as the table shows it, and the write to run. */
interface BulkStep {
  key: string;
  label: string;
  run: () => Promise<ActionResult<unknown>>;
}

/** What a bulk run answers: the one result the mutation reports, and the rows that failed. */
interface BulkOutcome {
  result: ActionResult<{ done: number }>;
  failedKeys: string[];
}

/** How many failed rows a partial-failure message names before it says "and N more". */
const BULK_FAILURES_NAMED = 3;

/**
 * The partial-failure sentence (R6 E-12): how many failed, WHICH rows (with the server's reason when
 * it gave one), and that they are still selected — it used to give a count and nothing else.
 */
export function bulkFailureMessage(
  failures: readonly { label: string; reason: string | null }[],
  total: number,
  t: MembersT,
): string {
  const named = failures
    .slice(0, BULK_FAILURES_NAMED)
    .map((f) => (f.reason ? `${f.label} (${f.reason})` : f.label));
  const more = failures.length - named.length;
  const list = more > 0 ? t("bulkFailedMore", { named: named.join(", "), more }) : named.join(", ");
  return t("bulkFailed", { failed: failures.length, total, list });
}

/**
 * Runs a bulk write row by row and answers once: success when every row succeeded, otherwise a
 * `conflict` naming the rows that did not — the rows that did are already written, and the list is
 * invalidated either way. The failed rows' keys come back so the table can keep them selected.
 */
async function runBulk(steps: BulkStep[], t: MembersT): Promise<BulkOutcome> {
  const failures: { key: string; label: string; reason: string | null }[] = [];
  for (const step of steps) {
    const result = await step.run();
    if (!result.ok) {
      failures.push({ key: step.key, label: step.label, reason: describeActionError(result.error) });
    }
  }
  if (failures.length > 0) {
    return {
      failedKeys: failures.map((f) => f.key),
      result: {
        ok: false,
        error: { kind: "conflict", message: bulkFailureMessage(failures, steps.length, t) },
      },
    };
  }
  return { failedKeys: [], result: { ok: true, data: { done: steps.length } } };
}

/**
 * One row of the `members.page` read as the table renders it — a member or a pending invitation.
 * Every relative time is measured from the row's own `asOf` (the instant its page was read, #5377).
 */
function toRowView(r: MembersListRow, t: MembersT, locale: DateLocale = "en-GB"): MemberRowView {
  const asOf = new Date(r.asOf);
  if (r.kind === "member") {
    return {
      id: `m:${r.id}`,
      key: `m:${r.id}`,
      kind: "member",
      refId: r.id,
      name: r.name?.trim() || r.email,
      meta: r.email,
      avatar: userInitials({ name: r.name, email: r.email }),
      role: r.role,
      teams: r.teams,
      status: r.status === "suspended" ? "suspended" : "active",
      activity: r.lastActiveAt ? formatRelative(r.lastActiveAt, asOf, locale) : "—",
      isYou: r.isYou,
      roleManagedBy: r.roleManagedBy ? r.roleManagedBy.groups : undefined,
      managedTeams:
        r.managedTeams && r.managedTeams.length > 0
          ? new Map(r.managedTeams.map((mt) => [mt.team, mt.group]))
          : undefined,
    };
  }
  return {
    id: `i:${r.id}`,
    key: `i:${r.id}`,
    kind: "invite",
    refId: r.id,
    name: r.email,
    // WHEN it was sent. It rides in the member cell's second line, which WRAPS, and not in "Last
    // active", which is `whitespace-nowrap`: "invited less than a minute ago" there widened that
    // column until the row's last column — the "Manage …" trigger — was pushed past the table's clip
    // edge.
    meta: t("invitedBy", { name: r.inviterName, when: formatRelative(r.createdAt, asOf, locale) }),
    avatar: userInitials({ email: r.email }),
    role: r.role,
    teams: [],
    status: "pending",
    activity: t("invitedActivity"),
    isYou: false,
    // When its link stops working (#6827, CON-PB2): Better Auth keeps an expired invitation
    // `pending`, so this comparison is the only thing that tells the two apart.
    expiry: invitationExpiry(r.expiresAt, r.asOf, t, locale),
  };
}

/**
 * One row as a finished list — the linked row's own one-row table: everything shown, nothing further
 * to page, nothing loading or failed (the caller renders those states before it has the row).
 */
function oneRowList(row: MemberRowView): KeysetList<MemberRowView> {
  return {
    rows: [row],
    facets: null,
    universeEmpty: null,
    query: { isLoading: false, isError: false, data: [row], error: null, refetch: () => undefined },
    isPending: false,
    isPlaceholderData: false,
    hasMore: false,
    loadingMore: false,
    loadMoreFailed: false,
    loadMore: () => undefined,
  };
}

/** Settings · Members: the filterable members + invitations table and its confirmations. */
export function MembersTable() {
  const t = useTranslations("settings.members");
  const formatLocale = useFormatLocale();
  const words = useNoticeCopy();
  // The gate is the SERVER's answer, prefetched with the rows (#6129, F017): whether this org may
  // manage members (the select and actions columns) and invite, and why not. `canManage` unlocks
  // on a known `true` only, so a gate that has not answered renders no management column at all.
  const gate = useMembersGateQuery();
  const canManage = gate.data?.canManage === true;
  const lapse = gate.data?.lapse ?? null;

  // Filter state: the store is the source of truth, the URL mirrors it (shareable views),
  // and the free text is debounced. The role filter is a FACET, not the Radix Select it used
  // to be — Selects are banned from filter bars by the console filter standard.
  const filters = useMembersFilters((s) => s.filters);
  // `/` focuses the search while this page is mounted (polish-wave spec §3); before the early
  // returns below, as every hook must be.
  const { inputRef, shortcut } = useListSearchShortcut();
  const set = useMembersFilters((s) => s.set);
  const reset = useMembersFilters((s) => s.reset);
  // A filter change is a new list key, so the walk restarts at its first page — the cursor is the
  // infinite query's page param, never in the key and never in the URL (`?page=` is retired).
  const urlRead = useFilterUrlSync(useMembersFilters, DEFAULT_MEMBERS_FILTERS);
  // Seeded from the URL, so a pasted `?search=…&statuses=…` asks first for the key the route
  // prefetched — not `{statuses}` alone, which it did not (#4999, as #4980 on `~/runners`).
  const search = useDebouncedValue(filters.search, 250, { urlRead });
  const query = useMemo(
    () => normalizeMembersQuery(filters, search),
    [filters, search],
  );

  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Nothing in this table mutates on a bare click any more; the click records what was asked for
  // and the ConfirmAction at the bottom of the render decides whether it happens.
  const [pending, setPending] = useState<PendingMemberAction | null>(null);
  // The copy the confirmation is RENDERING, which outlives `pending` by exactly one close.
  //
  // The dialog is mounted for the life of the table and driven by `open` (the other six
  // `ConfirmAction` call sites in the console all do this; unmounting a base-ui `AlertDialog.Root`
  // mid-close kills the exit transition and drops focus to `<body>` instead of returning it to the
  // row). That makes `pending === null` a state the dialog still RENDERS in for the length of the
  // close, so the question cannot be derived from `pending` alone without blanking out as it fades.
  // This is presentation only — `pending` remains the single source of truth for what happens and
  // for whether the dialog is open — and `askFor` is the only writer of either, so the two cannot
  // drift apart.
  const [copy, setCopy] = useState<ConfirmCopy>(() => closedCopy(t));
  const askFor = useCallback((action: PendingMemberAction) => {
    setCopy(confirmCopy(action, t));
    setPending(action);
  }, [t]);

  // Filtered AND paged SERVER-SIDE: `members.page` narrows members AND pending invitations in SQL,
  // a page at a time in one alphabetical keyset order, and its first page carries the status/role/
  // team facets counted over the org's UNFILTERED universe, so an option never disappears as you
  // select it. The normalized query IS the key, and `keepPreviousData` (in the hook) keeps the
  // table's rows across a filter change — `isPlaceholderData` is what marks them stale while the
  // next answer loads.
  const list = useKeysetList(orpc.members.page, query);
  // The list is BUSY while what it shows may not answer the URL and the bar: before the link has
  // been read into the store, before the first answer, while the rows are the previous query's
  // placeholder, and while a typed search is still inside its debounce. Exposed as `aria-busy` on
  // the table's root, so assistive tech — and the audit's F8 read, which refuses a busy read as an
  // answer (#4980) — can tell an answer from a stand-in (#4999). The dim below stays the
  // placeholder half only: dimming the first paint of every visit would flash a correct page.
  const busy =
    !urlRead || list.isPending || list.isPlaceholderData || filters.search !== search;

  // ── Writes (ADR 0005 D4) ──────────────────────────────────────────────────────────────────
  // Every one invalidates every members read when it settles, and every one is pending while in
  // flight — the row it acts on is disabled (`busy` below), which is the double-submit guard.
  const roleChange = useActionMutation(
    ({ memberId, role }: { memberId: string; role: OrgRole }) =>
      viaAuth(() => authClient.organization.updateMemberRole({ memberId, role })),
    { invalidates: MEMBERS_READS, outcome: { on: "screen" } },
  );
  const removal = useActionMutation(
    ({ memberId }: { memberId: string }) =>
      viaAuth(() => authClient.organization.removeMember({ memberIdOrEmail: memberId })),
    { invalidates: MEMBERS_READS, outcome: { on: "screen" } },
  );
  const cancellation = useActionMutation(
    ({ invitationId }: { invitationId: string }) =>
      viaAuth(() => authClient.organization.cancelInvitation({ invitationId })),
    { invalidates: MEMBERS_READS, outcome: { on: "screen" } },
  );
  const suspension = useActionMutation(setMemberSuspended, {
    invalidates: MEMBERS_READS,
    // The row's status pill changes in place.
    outcome: { on: "screen" },
  });
  // Re-sending repeats the invitation at its role: Better Auth refreshes the pending row's expiry and
  // sends the email again rather than creating a second invitation.
  const resendInvite = useActionMutation(
    ({ email, role }: { invitationId: string; email: string; role: Exclude<OrgRole, "owner"> }) =>
      viaAuth(() => authClient.organization.inviteMember({ email, role, resend: true })),
    {
      invalidates: MEMBERS_READS,
      outcome: { on: "elsewhere", say: () => t("invitationResent") },
    },
  );
  const bulkRegion = useRegionNotice();
  const bulk = useActionMutation(
    async ({ steps }: { steps: BulkStep[]; keys: string[] }) => {
      const outcome = await runBulk(steps, t);
      // A partial failure keeps exactly the rows that failed selected, so a retry acts on them.
      if (outcome.failedKeys.length > 0) setSelected(new Set(outcome.failedKeys));
      return outcome.result;
    },
    {
      invalidates: MEMBERS_READS,
      outcome: { on: "elsewhere", say: (d) => t("rowsUpdated", { count: d.done }) },
      // A partial failure ("2 of 5 were not changed: …") is said inside the confirmation, which stays
      // open on the rows that failed, never in a toast that leaves with the question (SPEC §2 row 9).
      region: bulkRegion,
      onSuccess: () => setSelected(new Set()),
    },
  );

  const changeRole = useCallback(
    (memberId: string, value: string) => {
      const role = toOrgRole(value);
      if (!role || role === "owner") return;
      roleChange.mutate({ memberId, role });
    },
    [roleChange],
  );

  /** The row keys a write is in flight for — `m:<member id>` / `i:<invitation id>`. */
  const busyKeys = useMemo(() => {
    const keys = new Set<string>();
    if (roleChange.isPending && roleChange.variables) keys.add(`m:${roleChange.variables.memberId}`);
    if (removal.isPending && removal.variables) keys.add(`m:${removal.variables.memberId}`);
    if (suspension.isPending && suspension.variables) keys.add(`m:${suspension.variables.memberId}`);
    if (cancellation.isPending && cancellation.variables) {
      keys.add(`i:${cancellation.variables.invitationId}`);
    }
    if (resendInvite.isPending && resendInvite.variables) {
      keys.add(`i:${resendInvite.variables.invitationId}`);
    }
    if (bulk.isPending && bulk.variables) for (const k of bulk.variables.keys) keys.add(k);
    return keys;
  }, [
    roleChange.isPending,
    roleChange.variables,
    removal.isPending,
    removal.variables,
    suspension.isPending,
    suspension.variables,
    cancellation.isPending,
    cancellation.variables,
    resendInvite.isPending,
    resendInvite.variables,
    bulk.isPending,
    bulk.variables,
  ]);

  // Every loaded row, in the server's one keyset order (members and invitations interleaved). WHO
  // is viewing (`isYou`) and WHEN each page was read (`asOf`) both come from the payload, never from
  // this renderer: the route dehydrates the payload, so the server render and the hydrating client
  // read the same values and produce the same markup (#5377, React #418).
  const rows = useMemo(() => list.rows.map((r) => toRowView(r, t, formatLocale)), [list.rows, t, formatLocale]);
  // The table renders the SAME list, its rows mapped for display: the footer, the busy state and
  // the stale notice all still read the list's own paging state.
  const tableList = useMemo<KeysetList<MemberRowView>>(() => ({ ...list, rows }), [list, rows]);

  // A deep link (`?selected=<member or invitation id>`) opens that row AT ONCE, wherever it sits in
  // the alphabet: when the loaded pages do not hold it, it is read BY ID through the same builder
  // and scope as the list (`members.page` with `id`), so a link can open only what the list would
  // show. It renders above the list, in its own one-row table with the same controls.
  const searchParams = useSearchParams();
  const selectedId = selectionFromUrl(searchParams);
  const loadedSelected = selectedId === null ? undefined : list.rows.find((r) => r.id === selectedId);
  const selectedRead = useQuery({
    ...orpc.members.page.queryOptions({ input: { id: selectedId ?? undefined } }),
    enabled: selectedId !== null && loadedSelected === undefined && !list.isPending,
    retry: retryUnlessRefused,
  });
  const selectedRow = loadedSelected ?? selectedRead.data?.rows.find((r) => r.id === selectedId);
  const linked = useMemo(() => (selectedRow ? oneRowList(toRowView(selectedRow, t, formatLocale)) : null), [selectedRow, t, formatLocale]);
  const clearSelection = useCallback(() => {
    window.history.replaceState(
      null,
      "",
      hrefWithParamPatch(window.location.pathname, window.location.search, selectionPatch(null)),
    );
  }, []);

  // One batched query hydrates every member row's classification chips (invites aren't
  // classifiable). Keyed on the member row id (member.id).
  const { data: classMap = NO_CLASSIFICATIONS } = useAssignmentsForKind(
    "member",
    rows.filter((r) => r.kind === "member").map((r) => r.refId),
  );

  // The server already applied the query, so the rows ARE the result. The facet counts come
  // from the first page's second, unfiltered pass — never from these rows.
  const filtered = rows;
  const facets = list.facets;
  const counts = useMemo(() => {
    const tally = (options: { value: string; count: number }[]) => {
      const out: Record<string, number> = {};
      for (const o of options) out[o.value] = o.count;
      return out;
    };
    return {
      statuses: tally(facets?.statuses ?? []),
      roles: tally(facets?.roles ?? []),
      teams: tally(facets?.teams ?? []),
    };
  }, [facets]);
  const activeFilters = countActiveFilters(filters, DEFAULT_MEMBERS_FILTERS);

  // THE SELECTION IS ALWAYS A SUBSET OF THE ROWS ON SCREEN (R6 E-11). `selected` keeps what was
  // ticked; what the bar counts, the cells show and the bulk actions act on is its intersection with
  // the current rows. A filter that hides a ticked row takes it out of the selection — "2 selected"
  // can no longer change 5 — and clearing the filter brings the tick back, because nothing was
  // forgotten, only not shown. Derived, not synchronised in an effect, so the two can never disagree
  // for a render.
  const visibleSelected = useMemo(() => {
    const onScreen = new Set(rows.filter((r) => !r.isYou).map((r) => r.key));
    return new Set([...selected].filter((key) => onScreen.has(key)));
  }, [rows, selected]);

  const toggle = useCallback((key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  /**
   * Removes the selected rows: members leave the org, invitations are revoked; owners are skipped.
   * Settles when the batch has.
   */
  function bulkRemove() {
    const picked = filtered.filter((x) => visibleSelected.has(x.key) && !x.isYou);
    const steps: BulkStep[] = [];
    for (const r of picked) {
      if (r.kind === "member") {
        if (r.role === "owner") continue;
        steps.push({
          key: r.key,
          label: r.name,
          run: () =>
            viaAuth(() => authClient.organization.removeMember({ memberIdOrEmail: r.refId })),
        });
      } else {
        steps.push({
          key: r.key,
          label: r.name,
          run: () => viaAuth(() => authClient.organization.cancelInvitation({ invitationId: r.refId })),
        });
      }
    }
    return bulk.mutateAsync({ steps, keys: steps.map((step) => step.key) });
  }

  /** Suspends every active, non-owner member in the selection. Settles when the batch has. */
  function bulkSuspend() {
    const steps: BulkStep[] = filtered
      .filter((r) => visibleSelected.has(r.key) && !r.isYou)
      .filter((r) => r.kind === "member" && r.role !== "owner" && r.status === "active")
      .map((r) => ({
        key: r.key,
        label: r.name,
        run: () => setMemberSuspended({ memberId: r.refId, suspended: true }),
      }));
    return bulk.mutateAsync({ steps, keys: steps.map((step) => step.key) });
  }

  /**
   * Runs the action the open confirmation was asked for. The promise settles when the write has:
   * the confirmation closes when it resolves and stays open when it rejects.
   */
  function runPending(): Promise<unknown> | undefined {
    if (!pending) return undefined;
    switch (pending.kind) {
      case "remove":
        return removal.mutateAsync({ memberId: pending.memberId });
      case "cancel-invite":
        return cancellation.mutateAsync({ invitationId: pending.invitationId });
      case "suspend":
        return suspension.mutateAsync({ memberId: pending.memberId, suspended: true });
      case "bulk-remove":
        return bulkRemove();
      case "bulk-suspend":
        return bulkSuspend();
    }
  }

  // Memoized on `canManage` alone, and every `cell` is a module-level component (see STABLE
  // CELLS above): a re-render of this table must never hand DataTable a new cell TYPE.
  const lapsed = lapse !== null;
  const columns = useMemo(() => membersColumns(canManage, lapsed, t), [canManage, lapsed, t]);
  const resend = useCallback(
    (r: MemberRowView) => {
      const role = toOrgRole(r.role);
      if (r.kind !== "invite" || !role || role === "owner") return;
      resendInvite.submit({ invitationId: r.refId, email: r.name, role });
    },
    [resendInvite],
  );
  // `mutate` is stable across renders; the mutation object around it is not.
  const setSuspended = suspension.mutate;
  const reactivate = useCallback(
    (memberId: string) => setSuspended({ memberId, suspended: false }),
    [setSuspended],
  );
  const cells = useMemo<MembersCells>(
    () => ({
      canManage,
      resend,
      reactivate,
      busy: busyKeys,
      selected: visibleSelected,
      toggle,
      askFor,
      changeRole,
      classMap,
    }),
    [canManage, resend, reactivate, busyKeys, visibleSelected, toggle, askFor, changeRole, classMap],
  );

  // Pending is the route skeleton's shape, not a second, different one (B2). The route prefetches
  // the first answer, so this is reached only when the cache was evicted under the page.
  if (list.isPending) {
    return <PeopleListSkeleton facets={2} columns={canManage ? 7 : 5} />;
  }
  // A failed first load is an ERROR, never "No members yet" (B4). A failed REFRESH behind rows is
  // the table's stale notice, and a failed later page is the footer's retry line.
  if (list.query.isError && list.query.data === undefined) {
    return (
      <RegionError
        title={t("loadFailedTitle")}
        description={t("loadFailedDescription")}
        onRetry={() => void list.query.refetch()}
      />
    );
  }

  const inviteButton = (
    <Button size="sm">
      <Plus size={13} />
      {t("inviteMember")}
    </Button>
  );
  // Invite is offered when the server says this org may invite; otherwise the SAME button is shown
  // disabled with the reason, which names the plan the badge shows (F017, F057) — no upsell modal
  // behind an enabled control. Before the gate answers there is no button at all.
  const inviteAction = gate.data ? (
    gate.data.canInvite ? (
      <InviteMemberDialog trigger={inviteButton} />
    ) : (
      <DisabledReason reason={gate.data.inviteBlockedReason}>{inviteButton}</DisabledReason>
    )
  ) : undefined;
  const bulkPending = bulk.isPending;

  return (
    <div aria-busy={busy}>
      {/* The owner's strip; a member reads the shell's own read-only strip (#8089). */}
      {lapse !== null && !lapse.viewerReadOnly ? (
        <div className="mb-4">
          <ReadOnlyStrip body={words.readOnlyMembers(lapse.orgName)} canRestore={lapse.canRestore} />
        </div>
      ) : null}
      {/* The stat-card strip that used to sit here is gone (banned by CLAUDE.md §6). Every
          figure it carried — seats, active, pending, suspended — is now the Status facet's
          option counts, computed over the same unfiltered rows, so nothing was lost. */}
      <ListToolbar
        search={{
          value: filters.search,
          onChange: (v) => set("search", v),
          placeholder: t("searchPlaceholder"),
          inputRef,
          shortcut,
        }}
        facets={[
          {
            label: t("statusFacet"),
            icon: Users,
            options: MEMBER_STATUS_OPTIONS.map((o) => ({
              value: o.value,
              label: t(`statusOption.${o.value}`),
              hint: String(counts.statuses[o.value] ?? 0),
            })),
            value: filters.statuses,
            onChange: (next: string[]) => set("statuses", next),
            searchPlaceholder: t("filterStatus"),
            emptyText: t("noStatuses"),
          },
          {
            label: t("roleFacet"),
            icon: Shield,
            options: MEMBER_ROLE_FILTER_OPTIONS.map((o) => ({
              value: o.value,
              label: o.label,
              hint: String(counts.roles[o.value] ?? 0),
            })),
            value: filters.roles,
            onChange: (next: string[]) => set("roles", next),
            searchPlaceholder: t("filterRole"),
            emptyText: t("noRoles"),
          },
        ]}
        extra={
          /* Teams are an open-ended entity list, so this is a searchable combobox rather than
             a fixed facet popover — the same split the standard draws for authors/projects. */
          Object.keys(counts.teams).length > 0 ? (
            <MultiCombobox
              placeholder="All teams"
              icon={Users}
              className="w-[180px]"
              options={Object.keys(counts.teams)
                .sort()
                .map((team) => ({
                  value: team,
                  label: team,
                  hint: String(counts.teams[team] ?? 0),
                }))}
              value={filters.teams}
              onChange={(next) => set("teams", next)}
            />
          ) : undefined
        }
        reset={{ count: activeFilters, onReset: reset }}
        actions={inviteAction}
      />

      {linked && (
        <section
          aria-label={linked.rows[0]?.kind === "invite" ? t("linkedInvitation") : t("linkedMember")}
          data-slot="members-linked"
          className="mb-4 rounded-md border border-foreground"
        >
          <SectionHeading
            className="px-3 pt-2"
            level={2}
            title={linked.rows[0]?.kind === "invite" ? t("linkedInvitation") : t("linkedMember")}
            actions={
              <Button variant="ghost" size="sm" onClick={clearSelection}>
                {t("clear")}
              </Button>
            }
          />
          <MembersCellsContext.Provider value={cells}>
            <DataTable columns={columns} keyset={linked} />
          </MembersCellsContext.Provider>
        </section>
      )}

      {/* bulk bar */}
      {canManage && visibleSelected.size > 0 && (
        <div className="mb-3 flex items-center justify-between gap-4 rounded-md border border-foreground bg-muted py-[9px] pl-4 pr-[14px]">
          <div className="flex items-center gap-3 text-ui-sm text-foreground">
            <span>
              {t.rich("selected", {
                count: visibleSelected.size,
                b: (chunks) => <b className="font-semibold">{chunks}</b>,
              })}
            </span>
            <button
              type="button"
              className="font-mono text-ui-xs text-muted-foreground hover:text-foreground"
              onClick={() => setSelected(new Set())}
            >
              {t("clear")}
            </button>
          </div>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={bulkPending}
              onClick={() =>
                askFor({ kind: "bulk-suspend", count: visibleSelected.size })
              }
            >
              {t("suspend")}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={bulkPending}
              onClick={() =>
                askFor({ kind: "bulk-remove", count: visibleSelected.size })
              }
            >
              {t("remove")}
            </Button>
          </div>
        </div>
      )}

      {filtered.length === 0 && list.universeEmpty === false ? (
        <FilterEmpty noun={t("noun")} onClear={reset} />
      ) : filtered.length === 0 ? (
        <EmptyState
          className="border border-border bg-surface-sunken"
          icon={<Users />}
          title={t("emptyTitle")}
          description={t("emptyDescription")}
        />
      ) : (
        <div
          className={list.isPlaceholderData ? "opacity-60 transition-opacity" : undefined}
        >
          <MembersCellsContext.Provider value={cells}>
            <DataTable columns={columns} keyset={tableList} />
          </MembersCellsContext.Provider>
        </div>
      )}

      {/* The one confirmation every destructive control on this table passes through. It stays
          MOUNTED and is driven by `open` — the shape the console's other `ConfirmAction` call
          sites already use (environments-view, policies-panel, channels-panel, node-inspector,
          pending-changes-bar). The pending action is still the single source of open state, so the
          two cannot disagree; what conditional mounting cost was the close itself. `onOpenChange`
          clears `pending` in the same tick, so an unmounted Root was torn out while still `open`:
          base-ui's exit transition never ran, and focus had nothing to return to — the
          `DropdownMenuItem` that opened the dialog is gone by then, so the keyboard landed on
          `<body>` instead of the row. `copy` is what survives that close (see its declaration).
          `ConfirmAction` stays open while the write runs and closes itself once it has succeeded,
          so `runPending` still reads the action the dialog was opened for. */}
      <ConfirmAction
        open={pending !== null}
        onOpenChange={(next) => {
          if (!next) {
            setPending(null);
            bulkRegion.clear();
          }
        }}
        title={copy.title}
        description={copy.description}
        confirmLabel={copy.confirmLabel}
        severity={{ level: "confirm" }}
        run={runPending}
        notice={<RegionNotice handle={bulkRegion} />}
      />

    </div>
  );
}
