"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Access — an inheritance info-note, one `ListToolbar` row (search · scope · effect ·
// roles · Reset, then Add grant on the right), an inline grant builder with a live preview, and the grants
// table on the shared DataTable in SERVER mode: `members.grants` pages on the keyset contract
// (`useKeysetList` + the table's `ListFooter`, LST-8 #7490), and there is no count pill — the console
// carries no list counts (it used to read 0 while the first page loaded). The reads are the `members.grants` and `members.grantOptions` GET
// procedures, prefetched by the org route (#6129); the writes are `assignGrant` / `revokeGrant`
// through `useActionMutation`, and an `access` hint refreshes the list when someone else changes a
// grant. The page header lives in the settings shell. Without the `customRoles` entitlement the
// surface shows the upsell where the list would be — and, when the org still holds grants it made
// while it had the feature, a notice that adding is on the higher plan above the same list, whose
// Revoke keeps working: a revoke only narrows access and needs no feature (lib/authz/access-write.ts).
// For such an org the server leaves its members' role grants out of the list (the Members page
// manages those), so the list appears only when there is something left to take back.

import { zodResolver } from "@hookform/resolvers/zod";
import type { ColumnDef } from "@tanstack/react-table";
import { Info, Layers, MoreHorizontal, Plus, Shield, ShieldAlert } from "lucide-react";
import { planMeta } from "@repo/plan-catalog";
import { useTranslations } from "next-intl";
import { useCallback, useId, useMemo, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import {
  assignGrant,
  type GrantOptions,
  revokeGrant,
} from "@/app/server/actions/grants";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { RegionError } from "@repo/ui/region-error";
import { manageReason } from "@/components/errors/manage-gate";
import { FormRootError } from "@/components/forms/form-root-error";
import { isForbiddenRead } from "@/components/settings/members/people-reads";
import { PeopleListSkeleton } from "@/components/settings/members/people-skeleton";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { roleDisplayName } from "@/lib/authz/registry";
import { useGrantOptionsQuery } from "@/lib/query/use-access-grants-query";
import { useKeysetList } from "@/lib/query/use-keyset-list";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import type { GrantApplyState } from "@/lib/authz/grant-revoke";
import type { AccessGrantListRow } from "@/lib/queries/access-grants";
import { orpc } from "@/lib/rpc/client";
import { lookup } from "@/lib/typed-object";
import { DataTable } from "@/components/data-table";
import { useEntitlement } from "@/components/settings/enterprise-gate";
import { FEATURE_UPSELLS } from "@/components/settings/upgrade/feature-catalog";
import { FeatureUpsell } from "@/components/settings/upgrade/feature-upsell";
// `SettingsSelect` survives here as a FORM control inside the grant builder. The console
// filter standard bans Radix Selects from FILTER BARS, where a multi-select facet is the
// right shape; picking one role to grant is a single-choice form field, which is what a
// Select is for. The toolbar's old "All scopes" Select is gone.
import { SettingsSelect } from "@/components/settings/settings-ui";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useAccessFilters } from "@/lib/stores/use-settings-filters";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@repo/ui/sheet";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { EmptyState } from "@repo/ui/empty";
import { Notice } from "@repo/ui/notice";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { formatRelative } from "@repo/format";
import { MultiCombobox } from "@repo/ui/multi-combobox";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { StatusBadge } from "@repo/ui/status-badge";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { userInitials } from "@/lib/user-display";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import {
  DEFAULT_ACCESS_FILTERS,
  EFFECT_OPTIONS,
  facetCounts,
  grantRoleLabel,
  normalizeAccessQuery,
} from "./access-filters";
import { AccessNoAccess } from "./access-no-access";
import { Combobox } from "./combobox";

/** Every read a grant write shows in: the grants list, the role catalog's grant counts. */
const GRANT_READS = [orpc.members.key()];

/** The scope types a grant can name, in the scope picker's order. */
const SCOPE_TYPES = ["org", "project", "runner", "cloud_identity"] as const;

/** One of {@link SCOPE_TYPES}. */
type ScopeType = (typeof SCOPE_TYPES)[number];

/** Whether `value` is a scope type the copy names. */
function isScopeType(value: string): value is ScopeType {
  return SCOPE_TYPES.some((type) => type === value);
}

/**
 * The Access surface. When `projectId` is given the grants list and the grant builder are scoped
 * to that single project (project-scoped Settings › Access); without it, the full org grants render.
 *
 * `customRoles` is the entitlement as the PAGE resolved it on the server (#5850). The workspace
 * store's copy is `null` until `fetchWorkspace()` answers after hydration, and `useEntitlement`
 * reads that `null` as "not entitled" — so an Enterprise org was shown the upsell, an empty state
 * with nothing marking it provisional, for as long as that round trip took. The audit's `settle()`
 * read it twice as a list of 0 rows. The server's answer is known at first paint; the store can
 * still turn the surface on later (an in-session upgrade), never off.
 */
export function AccessManager({
  projectId,
  customRoles = false,
  forbidden: forbiddenAtRender = false,
  canManage,
}: {
  projectId?: string;
  customRoles?: boolean;
  /** The route's prefetch was refused (`member:view`): the no-access render from the first paint. */
  forbidden?: boolean;
  /**
   * Whether this viewer may add and revoke grants, decided by the ROUTE with the question the writes
   * ask (`member:manage_members`, R6 E-08). `false` disables Add grant and Revoke WITH the reason.
   * Left out, the route has not decided it, and the controls stay live for the write itself to
   * rule on — the project route (CON-L11's scope) does not pass it yet.
   */
  canManage?: boolean;
} = {}) {
  /** Why the viewer cannot revoke a grant, or null when they can (or the route did not say). */
  const writeReason = canManage === undefined ? null : manageReason({ canManage });
  const storeEntitled = useEntitlement("customRoles");
  const formatLocale = useFormatLocale();
  const entitled = customRoles || storeEntitled === true;

  // Filter state: the store is the source of truth, the URL mirrors it (shareable views),
  // and the free text is DEBOUNCED — this surface had none, so every keystroke re-ran the
  // whole predicate. Fifteen `useState` calls collapse to one store plus two dialog flags.
  const filters = useAccessFilters((s) => s.filters);
  const set = useAccessFilters((s) => s.set);
  const reset = useAccessFilters((s) => s.reset);
  const urlRead = useFilterUrlSync(useAccessFilters, DEFAULT_ACCESS_FILTERS);
  // Seeded from the URL once it is read, so a pasted `?search=…` asks first for the key the link
  // names rather than spending one debounce on the pristine one (#4999, members).
  const search = useDebouncedValue(filters.search, 250, { urlRead });
  const query = useMemo(
    () => normalizeAccessQuery(filters, search, projectId),
    [filters, search, projectId],
  );

  const [creating, setCreating] = useState(false);
  // `/` focuses the search while this page is mounted (polish-wave spec §3).
  const { inputRef, shortcut } = useListSearchShortcut();
  const [deleting, setDeleting] = useState<AccessGrantListRow | null>(null);
  // What the revoke confirmation is RENDERING, which outlives `deleting` by one close.
  const t = useTranslations("access.grants");
  const [revokingCopy, setRevokingCopy] = useState(() => ({
    what: t("thisGrant"),
    who: t("thisMember"),
    deny: false,
  }));
  /** Opens the revoke confirmation for `g`, naming the grant and who holds it. */
  const askRevoke = useCallback(
    (g: AccessGrantListRow) => {
      setRevokingCopy({
        what: g.roleName ? roleDisplayName(g.roleName) : (g.permissionKey ?? t("thisGrant")),
        who: g.principalLabel,
        deny: g.effect === "deny",
      });
      setDeleting(g);
    },
    [t],
  );
  /**
   * Why the viewer cannot add an ALLOW grant on this plan, or null when they can. Without the
   * `customRoles` feature the builder still opens, for deny grants only: a deny takes access away, so
   * it needs the viewer's role and not the plan (lib/authz/access-write.ts). Adding at all, and
   * revoking, need only the role (`writeReason`).
   */
  const planName = planMeta(FEATURE_UPSELLS.access.requiredPlan).name;
  const allowReason = entitled ? null : t("allowPlanReason", { plan: planName });
  const addReason = writeReason;
  // A revoke whose access removal, or a deny whose enforcement, is still propagating: the row is
  // written, the authorization store not yet. Said where the person is looking until they act again
  // (lib/authz/grant-revoke.ts).
  const [propagating, setPropagating] = useState<"revokePropagating" | "denyPropagating" | null>(null);

  // The reads need `member:view`, not the entitlement: an org without it still lists the grants it
  // made while it had it, so they can be revoked. A route that already learned the viewer may not
  // read them (forbidden) does not ask again.
  //
  // Filtered AND paged SERVER-SIDE (#4890, LST-8 #7490): the whole normalized query is the key,
  // `members.grants` narrows in SQL a page at a time, newest first, and the first page carries the
  // scope/role/effect facets counted over the UNFILTERED grants of the same scope — so an option
  // never disappears the moment it is selected.
  const grantsList = useKeysetList(orpc.members.grants, query, {
    enabled: !forbiddenAtRender,
  });
  // The list is BUSY while what it shows may not answer the URL and the bar: before the link has
  // been read into the store, before the first answer, while the rows are the previous query's
  // placeholder, and while a typed search is still inside its debounce — the jobs, runners,
  // members, teams and activity lists' rule (#4980, #5494). `aria-busy` is what tells assistive
  // tech, and the audit's F8–F9 `settle()`, that the skeleton is loading rather than empty.
  const busy =
    !urlRead ||
    grantsList.isPending ||
    grantsList.isPlaceholderData ||
    filters.search !== search;
  // Read without the entitlement too: it names the scoped resources in the rows that are listed.
  const optionsQuery = useGrantOptionsQuery(!forbiddenAtRender);
  const options: GrantOptions | null = optionsQuery.data ?? null;
  // Forbidden is its own render (B4): the route's prefetch said so, or a live refetch did (a
  // viewer whose `member:view` went away while the page was open).
  const forbidden = forbiddenAtRender || isForbiddenRead(grantsList.query.error);

  // Resolve a scoped resource id → a friendly label via the option lists.
  const resourceLabel = useMemo(() => {
    const map = new Map<string, string>();
    if (options) {
      for (const [type, list] of Object.entries(options.resources)) {
        for (const r of list) map.set(`${type}:${r.id}`, r.label);
      }
    }
    // A scoped id the option lists do not name (deleted, or not visible to this viewer) reads as
    // "Unknown resource" — never a UUID fragment nobody can act on (R6 F-19).
    return (type: string, id: string | null) =>
      id ? (map.get(`${type}:${id}`) ?? t("unknownResource")) : "—";
  }, [options, t]);

  const revocation = useActionMutation(revokeGrant, {
    invalidates: GRANT_READS,
    outcome: { on: "screen" },
    onSuccess: (data) => setPropagating(data.state === "propagating" ? "revokePropagating" : null),
  });
  /** The grant a revoke is in flight for: its row menu is closed until it settles. */
  const revokingId = revocation.isPending ? revocation.variables?.id : undefined;

  const filtered = grantsList.rows;
  const facets = grantsList.facets;
  const counts = useMemo(
    () => ({
      scopes: facetCounts(facets?.scopes ?? []),
      roles: facetCounts(facets?.roles ?? []),
      effects: facetCounts(facets?.effects ?? []),
    }),
    [facets],
  );
  const activeFilters = countActiveFilters(filters, DEFAULT_ACCESS_FILTERS);

  const columns = useMemo<ColumnDef<AccessGrantListRow>[]>(
    () => [
      {
        id: "principal",
        // "Member or team", the builder's own label for the same field (R6 E-25): "Principal" was
        // the only place in Settings that named a member that way.
        header: t("col.principal"),
        enableSorting: false,
        cell: ({ row }) => {
          const g = row.original;
          return (
            <div className="flex items-center gap-2.5">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full border bg-muted font-mono text-ui-xs text-muted-foreground">
                {userInitials({ name: g.principalLabel })}
              </span>
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-foreground">
                  {g.principalLabel}
                </span>
                <span className="vx-label text-muted-foreground">
                  {g.principalType === "team" ? t("team") : t("member")}
                </span>
              </div>
            </div>
          );
        },
      },
      {
        id: "role",
        header: t("col.role"),
        enableSorting: false,
        cell: ({ row }) => {
          const g = row.original;
          return (
            <div className="flex items-center gap-2">
              {g.roleName ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium text-foreground">
                  <Shield size={12} className="text-muted-foreground" />
                  {roleDisplayName(g.roleName)}
                </span>
              ) : (
                <code className="font-mono text-xs text-foreground">
                  {g.permissionKey ?? "—"}
                </code>
              )}
              {/* A deny is the one thing on this row that changes its meaning, so it reads
                  through the SHARED status device rather than a local pill. */}
              {g.effect === "deny" && (
                <StatusBadge status="deny" tier="failed" label={t("effect.deny")} />
              )}
            </div>
          );
        },
      },
      {
        id: "scope",
        header: t("col.scope"),
        enableSorting: false,
        cell: ({ row }) => {
          const g = row.original;
          return (
            <div className="flex flex-col">
              <span className="text-foreground">
                {g.resourceType === "org"
                  ? t("organization")
                  : resourceLabel(g.resourceType, g.resourceId)}
              </span>
              <span className="vx-label text-muted-foreground">
                {isScopeType(g.resourceType) ? t(`scopeLevel.${g.resourceType}`) : g.resourceType}
              </span>
            </div>
          );
        },
      },
      {
        id: "reach",
        header: t("col.reach"),
        enableSorting: false,
        cell: ({ row }) => (
          <span className="whitespace-nowrap font-mono text-xs text-muted-foreground">
            {isScopeType(row.original.resourceType) ? t(`reach.${row.original.resourceType}`) : "—"}
          </span>
        ),
      },
      {
        accessorKey: "createdAt",
        header: t("col.granted"),
        cell: ({ row }) => (
          <span className="whitespace-nowrap font-mono text-xs text-muted-foreground">
            {/* WHEN the row was read comes from the payload, never from this renderer, so the
                server render and the hydrating client print the same "… ago" (React #418). */}
            {formatRelative(row.original.createdAt, new Date(row.original.asOf), formatLocale)}
          </span>
        ),
      },
      {
        id: "actions",
        header: "",
        enableSorting: false,
        cell: ({ row }) => (
          <div className="text-right">
            <DropdownMenu>
              <DropdownMenuTrigger
                disabled={revokingId === row.original.id}
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    aria-label={t("manageFor", { name: row.original.principalLabel })}
                    aria-busy={revokingId === row.original.id || undefined}
                    disabled={revokingId === row.original.id}
                  >
                    <MoreHorizontal size={16} />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuItem
                  className="text-destructive focus:text-destructive"
                  disabledReason={writeReason}
                  onClick={() => askRevoke(row.original)}
                >
                  {t("revokeAccess")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ),
      },
    ],
    [resourceLabel, revokingId, writeReason, askRevoke, t, formatLocale],
  );

  return (
    <div>
      {/* inheritance note */}
      <div className="mb-[18px] flex gap-3 rounded-lg border border-border bg-surface-sunken p-4">
        <Info size={16} className="mt-0.5 shrink-0 text-text-tertiary" />
        <p className="text-ui-sm leading-relaxed text-text-secondary">
          {t.rich(projectId ? "noteProject" : "noteOrg", {
            b: (chunks) => <b className="font-medium text-text-primary">{chunks}</b>,
          })}
        </p>
      </div>

      {!entitled && (grantsList.isPending || grantsList.universeEmpty !== false || forbidden) ? (
        // Nothing to revoke (or nothing this viewer may read): the upsell stands where the list would.
        <FeatureUpsell feature="access" />
      ) : forbidden ? (
        <AccessNoAccess />
      ) : grantsList.isPending ? (
        <PeopleListSkeleton facets={projectId ? 2 : 3} columns={6} />
      ) : grantsList.query.isError && grantsList.query.data === undefined ? (
        <RegionError
          title={t("loadFailedTitle")}
          description={t("loadFailedDescription")}
          onRetry={() => void grantsList.query.refetch()}
        />
      ) : (
        <div aria-busy={busy}>
          {!entitled && (
            <Notice className="mb-[18px]">{t("planNotice", { plan: planName })}</Notice>
          )}
          {propagating && (
            <Notice className="mb-[18px]" onDismiss={() => setPropagating(null)}>
              {t(propagating)}
            </Notice>
          )}
          <ListToolbar
            search={{
              value: filters.search,
              onChange: (v) => set("search", v),
              placeholder: t("search"),
              inputRef,
              shortcut,
            }}
            facets={[
              // Scope filter is meaningless when the list is already scoped to one project.
              ...(projectId
                ? []
                : [
                    {
                      label: t("col.scope"),
                      icon: Layers,
                      options: SCOPE_TYPES.map((value) => ({
                        value,
                        label: t(`scopeLevel.${value}`),
                        hint: String(counts.scopes[value] ?? 0),
                      })),
                      value: filters.scopes,
                      onChange: (next: string[]) => set("scopes", next),
                      searchPlaceholder: t("filterScope"),
                      emptyText: t("noScopes"),
                    },
                  ]),
              {
                label: t("effectLabel"),
                icon: ShieldAlert,
                options: EFFECT_OPTIONS.map((o) => ({
                  value: o.value,
                  label: t(`effect.${o.value}`),
                  hint: String(counts.effects[o.value] ?? 0),
                })),
                value: filters.effects,
                onChange: (next: string[]) => set("effects", next),
                searchPlaceholder: t("filterEffect"),
                emptyText: t("noEffects"),
              },
            ]}
            extra={
              /* Roles are an open-ended entity list (built-ins + every custom role + direct
                 permission grants), so this is a searchable MultiCombobox, not a facet popover. */
              <MultiCombobox
                placeholder="All roles"
                icon={Shield}
                className="w-[190px]"
                options={Object.keys(counts.roles)
                  .sort()
                  .map((value) => ({
                    value,
                    label: grantRoleLabel(value),
                    hint: String(counts.roles[value] ?? 0),
                  }))}
                value={filters.roles}
                onChange={(next) => set("roles", next)}
              />
            }
            reset={{ count: activeFilters, onReset: reset }}
            actions={
              <DisabledReason reason={addReason}>
                <Button size="sm" onClick={() => setCreating(true)}>
                  <Plus size={13} />
                  {t("add")}
                </Button>
              </DisabledReason>
            }
          />

          {/* The grant builder is a long form (who · effect · role or permission · scope, and a
              live preview), so it opens in a sheet — Settings' shape for a long create, beside the
              dialog for a short one (R6 E-20); it used to be an inline panel above the table. Before
              the options have loaded the sheet holds their skeleton, and a failed options read is an
              error with a retry inside it — never an "Add grant" that silently does nothing (R6 E-16). */}
          <Sheet open={creating} onOpenChange={setCreating}>
            <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-xl">
              <SheetHeader className="gap-1 border-b border-border/60 p-5">
                <SheetTitle className="font-display text-base">{t("newTitle")}</SheetTitle>
                <SheetDescription className="text-xs">{t("newDescription")}</SheetDescription>
              </SheetHeader>
              <div className="p-5">
                {options ? (
                  <GrantBuilder
                    options={options}
                    resourceLabel={resourceLabel}
                    projectId={projectId}
                    allowReason={allowReason}
                    onCancel={() => setCreating(false)}
                    onGranted={(state) => {
                      setCreating(false);
                      setPropagating(state === "propagating" ? "denyPropagating" : null);
                    }}
                  />
                ) : optionsQuery.isError ? (
                  <RegionError
                    title={t("optionsFailedTitle")}
                    description={t("optionsFailedDescription")}
                    onRetry={() => void optionsQuery.refetch()}
                  />
                ) : (
                  <GrantBuilderSkeleton />
                )}
              </div>
            </SheetContent>
          </Sheet>

          {filtered.length === 0 && grantsList.universeEmpty === false ? (
            <FilterEmpty noun="grants" onClear={reset} title={t("filterEmpty")} clearLabel={t("clearFilters")} />
          ) : filtered.length === 0 ? (
            <EmptyState
              className="border border-border bg-surface-sunken"
              icon={<Shield />}
              title={t("emptyTitle")}
              description={t("emptyDescription")}
              action={
                addReason === null ? (
                  <Button variant="outline" size="sm" onClick={() => setCreating(true)}>
                    <Plus size={13} />
                    {t("add")}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            /* The filter standard's `isPlaceholderData` dim: these rows are the PREVIOUS
               query's answer, kept so the table does not blank on a filter change and marked
               so they are not read as the current one. */
            <div
              className={cn(
                grantsList.isPlaceholderData && "opacity-60 transition-opacity",
              )}
            >
              <DataTable columns={columns} keyset={grantsList} />
            </div>
          )}
        </div>
      )}

      {/* The console's one confirmation (R6 E-21): it names whose access goes and stays open
          while the revoke runs. Revoking an allow takes access away; revoking a deny can give it
          back, so each says its own effect. */}
      <ConfirmAction
        open={deleting !== null}
        onOpenChange={(o) => {
          if (!o) setDeleting(null);
        }}
        title={t("revokeTitle", { what: revokingCopy.what, who: revokingCopy.who })}
        description={t(revokingCopy.deny ? "revokeDenyDescription" : "revokeDescription", { who: revokingCopy.who })}
        confirmLabel={t("revokeAccess")}
        pendingLabel={t("revoking")}
        severity={{ level: "confirm" }}
        mutation={revocation}
        variables={deleting ? { id: deleting.id } : null}
      />
    </div>
  );
}

/** The sentences the grant builder's form refuses a missing choice with. */
interface GrantFormMessages {
  pickPrincipal: string;
  pickRole: string;
  pickPermission: string;
  pickResource: string;
}

/** The grant builder's form: what is granted, to whom, where. */
const grantFormSchema = (m: GrantFormMessages) => z
  .object({
    principalId: z.string(),
    effect: z.enum(["allow", "deny"]),
    mode: z.enum(["role", "permission"]),
    roleId: z.string(),
    permissionKey: z.string(),
    scopeType: z.string(),
    resourceId: z.string(),
  })
  // Every "pick one" rule is a refinement, not a field constraint: a refinement runs only once the
  // object's own shape parses, so a field-level `min(1)` failing first would hide the others and
  // the form would reveal its missing choices one press at a time.
  .superRefine((v, ctx) => {
    if (v.principalId === "") {
      ctx.addIssue({ code: "custom", path: ["principalId"], message: m.pickPrincipal });
    }
    if (v.mode === "role" && v.roleId === "") {
      ctx.addIssue({ code: "custom", path: ["roleId"], message: m.pickRole });
    }
    if (v.mode === "permission" && v.permissionKey === "") {
      ctx.addIssue({ code: "custom", path: ["permissionKey"], message: m.pickPermission });
    }
    if (v.scopeType !== "org" && v.resourceId === "") {
      ctx.addIssue({ code: "custom", path: ["resourceId"], message: m.pickResource });
    }
  });
type GrantForm = z.infer<ReturnType<typeof grantFormSchema>>;

/** The builder fields a server field error may name. */
const GRANT_FIELDS = ["principalId", "roleId", "permissionKey", "resourceId"] as const;

/** A field's inline error, referenced by its control's `aria-describedby`. */
function GrantFieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} role="alert" className="mt-1.5 text-ui-xs text-destructive">
      {message}
    </p>
  );
}

/**
 * The inline grant builder — principal · effect · role/permission · scope + live preview. When
 * `projectId` is set the scope is fixed to that project (the picker is hidden).
 *
 * A react-hook-form form over a zod schema (R6 E-16): every field has a visible label its control is
 * named by, a missing choice is said under that field when Add grant is pressed (rather than a button
 * that stays disabled without saying why), and the write goes through the mutation contract —
 * pending (no second grant while one is in flight), field refusals under their field, any other
 * refusal (a grant above your own access, a principal who is not an active member) in the form.
 */
function GrantBuilder({
  options,
  resourceLabel,
  projectId,
  allowReason,
  onCancel,
  onGranted,
}: {
  options: GrantOptions;
  resourceLabel: (type: string, id: string | null) => string;
  projectId?: string;
  /** Why an allow grant cannot be added on this plan, or null: the builder then offers deny only. */
  allowReason: string | null;
  onCancel: () => void;
  /** Called with the write's state: `propagating` while a deny is not yet enforced everywhere. */
  onGranted: (state: GrantApplyState) => void;
}) {
  const ids = {
    principal: useId(),
    principalError: useId(),
    grant: useId(),
    whatError: useId(),
    scope: useId(),
    resourceError: useId(),
    effect: useId(),
  };
  const t = useTranslations("access.grants");
  const schema = useMemo(
    () =>
      grantFormSchema({
        pickPrincipal: t("pickPrincipal"),
        pickRole: t("pickRole"),
        pickPermission: t("pickPermission"),
        pickResource: t("pickResource"),
      }),
    [t],
  );
  const form = useForm<GrantForm>({
    resolver: zodResolver(schema),
    defaultValues: {
      principalId: "",
      effect: allowReason === null ? "allow" : "deny",
      mode: "role",
      roleId: "",
      permissionKey: "",
      scopeType: projectId ? "project" : "org",
      resourceId: projectId ?? "",
    },
  });
  const { errors } = form.formState;
  const values = useWatch({ control: form.control });

  const grant = useActionMutation(assignGrant, {
    invalidates: GRANT_READS,
    outcome: { on: "screen" },
    form: { instance: form, fields: GRANT_FIELDS },
    onRefusal: (error) =>
      form.setError("root.server", { type: "server", message: error.message }),
    onSuccess: (data) => onGranted(data.state),
  });

  const principalOpts = options.principals.map((p) => ({
    value: p.id,
    label: p.type === "team" ? t("teamSuffix", { name: p.label }) : p.label,
  }));
  const permissionOpts = options.permissions.map((p) => ({
    value: p.key,
    label: p.key,
  }));
  const scopeType = values.scopeType ?? "org";
  const mode = values.mode ?? "role";
  const effect = values.effect ?? "allow";
  const resourceOpts = (lookup(options.resources, scopeType) ?? []).map((r) => ({
    value: r.id,
    label: r.label,
  }));

  // The preview reads the CURRENT choices and appears once they name a complete grant.
  const preview = useMemo(() => {
    const parsed = schema.safeParse(values);
    if (!parsed.success) return null;
    const v = parsed.data;
    const pName = options.principals.find((p) => p.id === v.principalId)?.label ?? "—";
    const wName =
      v.mode === "role"
        ? (options.roles.find((r) => r.id === v.roleId)?.name ?? "—")
        : v.permissionKey;
    const sName =
      v.scopeType === "org" ? t("theOrganization") : resourceLabel(v.scopeType, v.resourceId);
    const reach = isScopeType(v.scopeType) ? t(`reach.${v.scopeType}`) : "—";
    return { pName, wName, sName, reach };
  }, [values, options, resourceLabel, schema, t]);

  const submit = form.handleSubmit((v) => {
    const principal = options.principals.find((p) => p.id === v.principalId);
    grant.submit({
      principalType: principal?.type ?? "user",
      principalId: v.principalId,
      effect: v.effect,
      roleId: v.mode === "role" ? v.roleId : null,
      permissionKey: v.mode === "permission" ? v.permissionKey : null,
      resourceType: v.scopeType === "org" ? "org" : v.scopeType,
      resourceId: v.scopeType === "org" ? null : v.resourceId,
    });
  });

  const whatError = mode === "role" ? errors.roleId?.message : errors.permissionKey?.message;

  return (
    <form
      noValidate
      aria-label={t("newTitle")}
      onSubmit={(e) => void submit(e)}
    >

      <fieldset disabled={grant.isPending} className="m-0 min-w-0 border-0 p-0">
        <div className="grid gap-3">
          <div>
            <div id={ids.principal} className="mb-1.5 text-ui-xs text-text-tertiary">
              {t("col.principal")}
            </div>
            <Controller
              control={form.control}
              name="principalId"
              render={({ field }) => (
                <Combobox
                  options={principalOpts}
                  value={field.value}
                  onChange={field.onChange}
                  placeholder={t("selectPrincipal")}
                  labelledBy={ids.principal}
                  describedBy={errors.principalId ? ids.principalError : undefined}
                  invalid={Boolean(errors.principalId)}
                />
              )}
            />
            <GrantFieldError id={ids.principalError} message={errors.principalId?.message} />
          </div>
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span id={ids.grant} className="text-ui-xs text-text-tertiary">
                {t("grant")}
              </span>
              <Controller
                control={form.control}
                name="mode"
                render={({ field }) => (
                  <Toggle
                    label={t("modeLabel")}
                    value={field.value}
                    onChange={field.onChange}
                    options={[
                      { value: "role", label: t("mode.role") },
                      { value: "permission", label: t("mode.permission") },
                    ]}
                  />
                )}
              />
            </div>
            {mode === "role" ? (
              <Controller
                control={form.control}
                name="roleId"
                render={({ field }) => (
                  <SettingsSelect
                    aria-label={t("col.role")}
                    value={field.value}
                    onChange={field.onChange}
                    options={[
                      { value: "", label: t("selectRole") },
                      ...options.roles.map((r) => ({
                        value: r.id,
                        label: r.builtin ? t("builtIn", { name: roleDisplayName(r.name, true) }) : r.name,
                      })),
                    ]}
                  />
                )}
              />
            ) : (
              <Controller
                control={form.control}
                name="permissionKey"
                render={({ field }) => (
                  <Combobox
                    options={permissionOpts}
                    value={field.value}
                    onChange={field.onChange}
                    placeholder={t("selectPermission")}
                    labelledBy={ids.grant}
                    describedBy={errors.permissionKey ? ids.whatError : undefined}
                    invalid={Boolean(errors.permissionKey)}
                  />
                )}
              />
            )}
            <GrantFieldError id={ids.whatError} message={whatError} />
          </div>
          <div>
            <div id={ids.scope} className="mb-1.5 text-ui-xs text-text-tertiary">
              {t("col.scope")}
            </div>
            {projectId ? (
              // Fixed to this project — the list is already project-scoped.
              <div
                aria-labelledby={ids.scope}
                className="flex h-9 items-center rounded-md border border-border bg-surface-sunken px-3 text-ui-sm text-text-secondary"
              >
                {resourceLabel("project", projectId)}
              </div>
            ) : (
              <>
                <Controller
                  control={form.control}
                  name="scopeType"
                  render={({ field }) => (
                    <SettingsSelect
                      aria-label={t("col.scope")}
                      value={field.value}
                      onChange={(v) => {
                        field.onChange(v);
                        form.setValue("resourceId", "");
                        form.clearErrors("resourceId");
                      }}
                      options={SCOPE_TYPES.map((value) => ({ value, label: t(`scopeOption.${value}`) }))}
                    />
                  )}
                />
                {scopeType !== "org" && (
                  <div className="mt-2">
                    <Controller
                      control={form.control}
                      name="resourceId"
                      render={({ field }) => (
                        <Combobox
                          options={resourceOpts}
                          value={field.value}
                          onChange={field.onChange}
                          placeholder={t("selectResource")}
                          labelledBy={ids.scope}
                          describedBy={errors.resourceId ? ids.resourceError : undefined}
                          invalid={Boolean(errors.resourceId)}
                        />
                      )}
                    />
                  </div>
                )}
                <GrantFieldError id={ids.resourceError} message={errors.resourceId?.message} />
              </>
            )}
          </div>
        </div>

        <div className="mt-3 flex items-center gap-2">
          <span id={ids.effect} className="text-ui-xs text-text-tertiary">
            {t("effectLabel")}
          </span>
          <Controller
            control={form.control}
            name="effect"
            render={({ field }) => (
              <Toggle
                label={t("effectLabel")}
                value={field.value}
                onChange={field.onChange}
                options={[
                  { value: "allow", label: t("effect.allow"), disabledReason: allowReason },
                  { value: "deny", label: t("effect.deny"), disabledReason: null },
                ]}
              />
            )}
          />
        </div>
      </fieldset>

      {preview && (
        <div className="mt-3 flex items-start gap-2 rounded-md border border-border bg-surface-sunken px-3 py-2.5">
          <Info size={13} className="mt-0.5 shrink-0 text-text-tertiary" />
          <span className="text-ui-sm text-text-secondary">
            {t.rich(effect === "deny" ? "preview.deny" : "preview.allow", {
              p: preview.pName,
              w: preview.wName,
              s: preview.sName,
              reach: preview.reach.toLowerCase(),
              b: (chunks) => <b className="font-medium text-text-primary">{chunks}</b>,
            })}
          </span>
        </div>
      )}

      <FormRootError form={form} className="mt-3" />

      <div className="mt-3 flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={grant.isPending} onClick={onCancel}>
          {t("cancel")}
        </Button>
        <Button type="submit" size="sm" pending={grant.isPending}>
          {grant.isPending ? t("adding") : t("add")}
        </Button>
      </div>
    </form>
  );
}

/** The grant builder before its options have loaded: its box, three fields and its buttons. */
function GrantBuilderSkeleton() {
  return (
    <div aria-busy>
      <div aria-hidden>
        <Skeleton className="mb-2 h-4 w-24" />
        <Skeleton className="mb-3 h-3 w-2/3" />
        <div className="grid gap-3">
          {[0, 1, 2].map((i) => (
            <div key={i}>
              <Skeleton className="mb-1.5 h-3 w-16" />
              <Skeleton className="h-9 w-full rounded-md" />
            </div>
          ))}
        </div>
        <div className="mt-3 flex justify-end gap-2">
          <Skeleton className="h-8 w-16 rounded-md" />
          <Skeleton className="h-8 w-24 rounded-md" />
        </div>
      </div>
    </div>
  );
}

/**
 * A small two-option segmented toggle; each option reports whether it is the chosen one. An option
 * with a `disabledReason` cannot be chosen and says why.
 */
function Toggle<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  /** What the choice is, for assistive tech: the group's name. */
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: string; disabledReason?: string | null }[];
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex gap-0.5 rounded-sm border border-border-strong bg-surface-sunken p-[2px]"
    >
      {options.map((o) => (
        <DisabledReason key={o.value} reason={o.disabledReason ?? null}>
          <button
            type="button"
            aria-pressed={o.value === value}
            disabled={Boolean(o.disabledReason)}
            onClick={() => onChange(o.value)}
            className={cn(
              "rounded-[3px] px-2 py-0.5 text-ui-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
              o.value === value
                ? "bg-surface text-text-primary shadow-sm"
                : "text-text-tertiary hover:text-text-secondary",
            )}
          >
            {o.label}
          </button>
        </DisabledReason>
      ))}
    </div>
  );
}
