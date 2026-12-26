"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SETTINGS › SINGLE SIGN-ON › GROUP MAPPING (EDN-E6-UI, #8651): the identity provider's groups decide
// linked-team membership and the Admin or Member role, as the maintainer-signed-off design draws it
// (management design/group-mapping-2026-12-05). It sits below Enforcement (Q10).
//
// ONE SECTION, THREE BLOCKS in reading order: where groups come from (the source decides which
// mappings apply) → claim groups (only while the source is the SSO claim, and only for someone who may
// change them: the values are the identity provider's ids) → mappings. Every mapping row says whether
// it APPLIES: a mapping on the other kind of group than the source grants nothing.
//
// WHO SEES WHAT, decided before anything else:
//   - no `groupMapping` and nothing mapped: the Enterprise upsell (EmptyState + Talk to sales);
//   - no `groupMapping` but mappings exist (a lapsed licence): the mappings, Paused, with the notice
//     that nothing applies; a team LINK can still be removed (Q2) — the one way out of a team the
//     identity provider still holds;
//   - no `member:manage_members` (a member): what maps to what, read-only, without claim values;
//   - otherwise the whole section.
//
// Both lists are read whole: each is capped server-side at GROUP_MAPPING_LIST_CAP (200), which every
// write that adds a row enforces (Q9, list-standard/sso-group-mapping.json).

import { formatRelative } from "@repo/format";
import { Alert, AlertDescription } from "@repo/ui/alert";
import { Button } from "@repo/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@repo/ui/dropdown-menu";
import { EmptyState } from "@repo/ui/empty";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { StatusBadge } from "@repo/ui/status-badge";
import { useQuery } from "@tanstack/react-query";
import type { CellContext, ColumnDef } from "@tanstack/react-table";
import { MoreHorizontal } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { createContext, useContext, useMemo, useState } from "react";
import { notify } from "@repo/ui/notify";
import {
	deleteClaimGroup,
	deleteGroupMapping,
	reconcileGroupMappingsNow,
} from "@/app/server/actions/sso-group-mapping";
import { ConfirmAction, type ConfirmableMutation } from "@/components/confirm/confirm-action";
import { DataTable } from "@/components/data-table";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { TalkToSalesSheet } from "@/components/enterprise/talk-to-sales-sheet";
import { PanelSkeleton } from "@/components/skeletons/page-skeletons";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { IdpGroupSource } from "@/lib/db/schema/enterprise-identity";
import { orpc } from "@/lib/rpc/client";
import type { ClaimGroupRow, GroupMappingBootstrap, GroupMappingRow } from "@/lib/rpc/procedures/sso-group-mapping";
import { readRefusalOf, retryUnlessRefused } from "@/lib/rpc/refusal";
import { useWorkspaceStore } from "@/lib/stores/use-workspace-store";
import { ClaimGroupDialog } from "./claim-group-dialog";
import {
	claimMissingActivityHref,
	claimMissingNotice,
	claimGroupDeletionDescription,
	claimGroupDeletionLabel,
	claimGroupDeletionTitle,
	groupLabelOf,
	groupNameOf,
	mappingApplies,
	notAppliedReason,
	peoplePhrase,
	reconcileSummary,
	linkRemovalDescription,
	linkRemovalLabel,
	linkRemovalTitle,
	roleMappingRemovalDescription,
	roleMappingRemovalTitle,
	sectionLead,
	sourceLabel,
	targetLabelOf,
} from "./group-mapping-copy";
import type { GroupOption } from "./group-picker";
import { GroupSourceForm } from "./group-source-form";
import { LinkTeamDialog } from "./link-team-dialog";
import { RoleMappingDialog } from "./role-mapping-dialog";

/** The props of {@link GroupMappingSection}. */
export interface GroupMappingSectionProps {
	/** The addressed organization's id, to find its display name. */
	orgId: string;
	/** Its slug, for the Activity link and the name until the workspace knows it. */
	orgSlug: string;
}

/** Who is looking, as the section treats them. */
type Mode = "manage" | "read-only" | "lapsed";

/** The Group mapping section: pending, failed, the upsell, or the blocks for who is looking. */
export function GroupMappingSection({ orgId, orgSlug }: GroupMappingSectionProps) {
	const orgName = useWorkspaceStore((s) => s.organizations.find((o) => o.id === orgId)?.name) ?? orgSlug;
	const boot = useQuery(orpc.ssoGroupMapping.bootstrap.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const mappings = useQuery(orpc.ssoGroupMapping.mappings.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const t = useTranslations("access.groupMapping.section");
	if (readRefusalOf(boot.error) === "forbidden" || readRefusalOf(mappings.error) === "forbidden") return null;
	const failed = (boot.isError && !boot.data) || (mappings.isError && !mappings.data);
	if (failed) {
		return (
			<RegionError
				title={t("loadFailedTitle")}
				description={t("loadFailedDescription")}
				onRetry={() => {
					void boot.refetch();
					void mappings.refetch();
				}}
			/>
		);
	}
	if (!boot.data || !mappings.data) return <PanelSkeleton lines={5} />;

	const bootstrap = boot.data;
	if (!bootstrap.groupMapping && mappings.data.length === 0) return <Upsell />;
	const mode: Mode = !bootstrap.groupMapping ? "lapsed" : bootstrap.canManage ? "manage" : "read-only";
	return (
		<GroupMappingBody
			bootstrap={bootstrap}
			mappings={mappings.data}
			mode={mode}
			orgName={orgName}
			orgSlug={orgSlug}
		/>
	);
}

/** No Enterprise and nothing mapped: what group mapping is, and the one way to get it. */
function Upsell() {
	const [salesOpen, setSalesOpen] = useState(false);
	const t = useTranslations("access.groupMapping.section");
	return (
		<>
			<div className="rounded-lg border border-border bg-surface" data-slot="sso-group-mapping-upsell">
				<EmptyState
					title={t("upsellTitle")}
					description={t("upsellDescription")}
					action={
						<Button size="sm" variant="outline" onClick={() => setSalesOpen(true)}>
							{t("contactSales")}
						</Button>
					}
				/>
			</div>
			<TalkToSalesSheet open={salesOpen} onOpenChange={setSalesOpen} />
		</>
	);
}

/** The props of {@link GroupMappingBody}. */
interface BodyProps {
	bootstrap: GroupMappingBootstrap;
	mappings: GroupMappingRow[];
	mode: Mode;
	orgName: string;
	orgSlug: string;
}

/** The section's blocks for one answer of the reads. */
function GroupMappingBody({ bootstrap, mappings, mode, orgName, orgSlug }: BodyProps) {
	const [salesOpen, setSalesOpen] = useState(false);
	const manage = mode === "manage";
	const t = useTranslations("access.groupMapping.section");
	const locale = useLocale();
	const apply = useActionMutation(reconcileGroupMappingsNow, {
		outcome: { on: "screen" },
		invalidates: [orpc.ssoGroupMapping.key(), orpc.members.key()],
		// What it changed lands on Members (row 3).
		onSuccess: (result) =>
			notify.done(t("applied", { summary: reconcileSummary(result.reconciled, locale) }), { subject: "group-mapping:apply" }),
	});

	return (
		<div className="space-y-6" data-slot="sso-group-mapping" data-mode={mode}>
			<SectionHeading
				title={t("title")}
				description={mode === "read-only" ? t("leadReadOnly") : sectionLead(locale)}
				actions={
					manage ? (
						<Button size="sm" variant="outline" pending={apply.isPending} onClick={() => apply.submit(undefined)}>
							{apply.isPending ? t("applying") : t("applyNow")}
						</Button>
					) : undefined
				}
			/>

			{mode === "lapsed" ? (
				<Alert data-slot="sso-group-mapping-lapsed">
					<AlertDescription>
						{t.rich("lapsed", {
							org: orgName,
							renew: (chunks) => (
								<button
									type="button"
									onClick={() => setSalesOpen(true)}
									className="underline underline-offset-2 hover:text-text-primary"
								>
									{chunks}
								</button>
							),
						})}
					</AlertDescription>
				</Alert>
			) : null}

			{manage ? (
				<GroupSourceForm bootstrap={bootstrap} hasMappings={mappings.length > 0} />
			) : (
				<p className="text-ui-sm text-text-secondary" data-slot="sso-group-mapping-source">
					{t.rich("groupsFrom", {
						source:
							bootstrap.groupSource === "none" ? t("nowhereYet") : sourceLabel(bootstrap.groupSource, locale),
						em: (chunks) => <span className="text-text-primary">{chunks}</span>,
					})}
				</p>
			)}

			{manage && bootstrap.groupSource === "sso_claim" ? (
				<ClaimGroupsBlock bootstrap={bootstrap} mappings={mappings} orgSlug={orgSlug} />
			) : null}

			<MappingsBlock bootstrap={bootstrap} mappings={mappings} mode={mode} orgName={orgName} />
			<TalkToSalesSheet open={salesOpen} onOpenChange={setSalesOpen} />
		</div>
	);
}

// ── Claim groups ─────────────────────────────────────────────────────────────────────────────────

/** The per-render state the claim-group cells read. */
interface ClaimCells {
	rename: (group: ClaimGroupRow) => void;
	remove: (group: ClaimGroupRow) => void;
}

const ClaimCellsContext = createContext<ClaimCells | null>(null);

/** The claim-group cells' state; a cell outside the block is a wiring defect. */
function useClaimCells(): ClaimCells {
	const ctx = useContext(ClaimCellsContext);
	if (!ctx) throw new Error("A claim-group cell rendered outside ClaimCellsContext.");
	return ctx;
}

/** A claim group's value, exactly as the identity provider sends it. */
function ValueCell({ row }: CellContext<ClaimGroupRow, unknown>) {
	return <span className="break-all font-mono text-ui-xs text-text-secondary">{row.original.claimValue}</span>;
}

/** How many people the latest sign-ins placed in the group. */
function ObservedCell({ row }: CellContext<ClaimGroupRow, unknown>) {
	const t = useTranslations("access.groupMapping.section");
	const locale = useLocale();
	const n = row.original.observedMembers;
	return <span className="text-ui-sm text-text-secondary">{n === 0 ? t("nobodyYet") : peoplePhrase(n, locale)}</span>;
}

/** A claim group's menu: rename, delete. */
function ClaimActionsCell({ row }: CellContext<ClaimGroupRow, unknown>) {
	const { rename, remove } = useClaimCells();
	const t = useTranslations("access.groupMapping.section");
	const g = row.original;
	return (
		<div className="text-right">
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button variant="ghost" size="icon" className="size-7" aria-label={t("manageClaim", { label: g.label })}>
							<MoreHorizontal size={16} />
						</Button>
					}
				/>
				<DropdownMenuContent align="end" className="w-48">
					<DropdownMenuItem onClick={() => rename(g)}>{t("rename")}</DropdownMenuItem>
					<DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => remove(g)}>
						{t("delete")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

/** The claim-group table's columns: module-level, so no render hands `DataTable` a new cell type. */
/** The section's column headers, by message key. */
type ColumnKey = "colName" | "colValue" | "colProvider" | "colSeen" | "colGroup" | "colGives" | "colStatus";

/** A column header in the interface language (the column defs are module constants, so it renders). */
function ColumnHeader({ k }: { k: ColumnKey }) {
	const t = useTranslations("access.groupMapping.section");
	return <>{t(k)}</>;
}

const CLAIM_COLUMNS: ColumnDef<ClaimGroupRow>[] = [
	{ accessorKey: "label", header: () => <ColumnHeader k="colName" /> },
	{ accessorKey: "claimValue", header: () => <ColumnHeader k="colValue" />, cell: ValueCell },
	{ accessorKey: "providerId", header: () => <ColumnHeader k="colProvider" /> },
	{ accessorKey: "observedMembers", header: () => <ColumnHeader k="colSeen" />, cell: ObservedCell },
	{ id: "actions", header: "", enableSorting: false, cell: ClaimActionsCell },
];

/** The claim groups: the notice about sign-ins without the claim, the table, add/rename/delete. */
function ClaimGroupsBlock({
	bootstrap,
	mappings,
	orgSlug,
}: {
	bootstrap: GroupMappingBootstrap;
	mappings: readonly GroupMappingRow[];
	orgSlug: string;
}) {
	const groups = useQuery(orpc.ssoGroupMapping.claimGroups.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const missing = useQuery(orpc.ssoGroupMapping.claimMissing.queryOptions({ input: undefined, retry: retryUnlessRefused }));
	const [dialog, setDialog] = useState<{ renaming: ClaimGroupRow | null } | null>(null);
	const [deleting, setDeleting] = useState<ClaimGroupRow | null>(null);
	const t = useTranslations("access.groupMapping.section");
	const locale = useLocale();
	const formatLocale = useFormatLocale();
	const remove = useActionMutation(deleteClaimGroup, {
		outcome: { on: "screen" },
		invalidates: [orpc.ssoGroupMapping.key(), orpc.members.key()],
		// The row goes; only the mappings it took with it are news (row 3), so only they are said.
		onSuccess: (result) => {
			if (result.mappingsRemoved > 0) {
				notify.done(t("claimDeletedWith", { count: result.mappingsRemoved }), { subject: "group-mapping:claim" });
			}
		},
	});
	const cells = useMemo<ClaimCells>(
		() => ({ rename: (g) => setDialog({ renaming: g }), remove: (g) => setDeleting(g) }),
		[],
	);
	const readingIt = deleting
		? mappings.filter((m) => m.source.kind === "claim" && m.source.claimGroupId === deleting.id)
		: [];
	const noProvider = bootstrap.providers.length === 0;

	return (
		<section aria-label={t("claimGroups")} className="space-y-3" data-slot="sso-claim-groups">
			<SectionHeading
				level={3}
				title={t("claimGroups")}
				description={t("claimGroupsDescription")}
				actions={
					<Button
						size="sm"
						variant="outline"
						disabled={noProvider}
						title={noProvider ? t("connectFirst") : undefined}
						onClick={() => setDialog({ renaming: null })}
					>
						{t("addClaim")}
					</Button>
				}
			/>
			{missing.data && missing.data.count > 0 ? (
				<Alert data-slot="sso-claim-missing">
					<AlertDescription>
						{claimMissingNotice(missing.data.count, missing.data.days, locale)}
						{missing.data.lastAt ? t("latestWas", { when: formatRelative(missing.data.lastAt, undefined, formatLocale) }) : null}{" "}
						<Link href={claimMissingActivityHref(orgSlug)} className="underline underline-offset-2 hover:text-text-primary">
							{t("showSignIns")}
						</Link>
					</AlertDescription>
				</Alert>
			) : null}
			{groups.isError && !groups.data ? (
				<RegionError
					title={t("claimLoadFailed")}
					description={t("nothingChanged")}
					onRetry={() => void groups.refetch()}
				/>
			) : !groups.data ? (
				<PanelSkeleton lines={3} />
			) : groups.data.length === 0 ? (
				<div className="rounded-lg border border-border bg-surface">
					<EmptyState
						title={t("noClaimTitle")}
						description={t("noClaimDescription")}
					/>
				</div>
			) : (
				<ClaimCellsContext.Provider value={cells}>
					<DataTable columns={CLAIM_COLUMNS} data={groups.data} />
				</ClaimCellsContext.Provider>
			)}

			<ClaimGroupDialog
				open={dialog !== null}
				onOpenChange={(open) => setDialog(open ? dialog : null)}
				providers={bootstrap.providers}
				renaming={dialog?.renaming ?? null}
			/>
			<ConfirmAction<{ id: string }>
				open={deleting !== null}
				onOpenChange={(open) => setDeleting(open ? deleting : null)}
				title={deleting ? claimGroupDeletionTitle(deleting.label, locale) : ""}
				description={claimGroupDeletionDescription(readingIt.length, locale)}
				confirmLabel={claimGroupDeletionLabel(readingIt.length, locale)}
				pendingLabel={t("deleting")}
				severity={{ level: "confirm" }}
				gateLabel={t("removedWith")}
				gate={
					readingIt.length > 0 ? (
						<ul className="divide-y divide-border rounded-md border border-border text-ui-sm">
							{readingIt.map((m) => (
								<li key={m.id} className="flex items-center justify-between gap-3 px-3 py-2">
									<span className="text-text-primary">{targetLabelOf(m.target, locale)}</span>
									<span className="text-text-secondary">
										{m.target.kind === "team" ? t("teamEffect") : t("roleEffect")}
									</span>
								</li>
							))}
						</ul>
					) : undefined
				}
				mutation={remove}
				variables={deleting ? { id: deleting.id } : null}
			/>
		</section>
	);
}

// ── Mappings ─────────────────────────────────────────────────────────────────────────────────────

/** The per-render state the mapping cells read. */
interface MappingCells {
	source: IdpGroupSource;
	mode: Mode;
	remove: (mapping: GroupMappingRow) => void;
}

const MappingCellsContext = createContext<MappingCells | null>(null);

/** The mapping cells' state; a cell outside the block is a wiring defect. */
function useMappingCells(): MappingCells {
	const ctx = useContext(MappingCellsContext);
	if (!ctx) throw new Error("A mapping cell rendered outside MappingCellsContext.");
	return ctx;
}

/** The group a mapping reads. */
function GroupCell({ row }: CellContext<GroupMappingRow, unknown>) {
	const locale = useLocale();
	return <span className="text-ui-sm text-text-primary">{groupLabelOf(row.original.source, locale)}</span>;
}

/** What a mapping gives. */
function GivesCell({ row }: CellContext<GroupMappingRow, unknown>) {
	const locale = useLocale();
	return <span className="text-ui-sm text-text-primary">{targetLabelOf(row.original.target, locale)}</span>;
}

/** Whether a mapping applies, and why not. */
function StatusCell({ row }: CellContext<GroupMappingRow, unknown>) {
	const { source, mode } = useMappingCells();
	const t = useTranslations("access.groupMapping.section");
	const locale = useLocale();
	if (mode === "lapsed") return <StatusBadge status="paused" tier="idle" label={t("paused")} />;
	if (mappingApplies(row.original, source)) return <StatusBadge status="applies" tier="active" label={t("applies")} />;
	return (
		<span className="flex flex-col gap-0.5">
			<StatusBadge status="not_applied" tier="idle" label={t("notApplied")} />
			<span className="text-ui-xs text-text-secondary">{notAppliedReason(source, locale)}</span>
		</span>
	);
}

/** A mapping's removal: "Remove link" for a team, "Remove" for a role; while lapsed, links only. */
function RemoveCell({ row }: CellContext<GroupMappingRow, unknown>) {
	const { mode, remove } = useMappingCells();
	const t = useTranslations("access.groupMapping.section");
	const m = row.original;
	if (mode === "read-only") return null;
	if (mode === "lapsed" && m.target.kind !== "team") return null;
	return (
		<div className="text-right">
			<Button size="sm" variant="ghost" onClick={() => remove(m)}>
				{m.target.kind === "team" ? t("removeLink") : t("remove")}
			</Button>
		</div>
	);
}

/** The mapping table's columns: module-level, so no render hands `DataTable` a new cell type. */
const MAPPING_COLUMNS: ColumnDef<GroupMappingRow>[] = [
	{ id: "group", header: () => <ColumnHeader k="colGroup" />, enableSorting: false, cell: GroupCell },
	{ id: "gives", header: () => <ColumnHeader k="colGives" />, enableSorting: false, cell: GivesCell },
	{ id: "status", header: () => <ColumnHeader k="colStatus" />, enableSorting: false, cell: StatusCell },
	{ id: "actions", header: "", enableSorting: false, cell: RemoveCell },
];

/** The mappings: the table, Map to a role, Link a team, and removal. */
function MappingsBlock({
	bootstrap,
	mappings,
	mode,
	orgName,
}: {
	bootstrap: GroupMappingBootstrap;
	mappings: GroupMappingRow[];
	mode: Mode;
	orgName: string;
}) {
	const manage = mode === "manage";
	const [roleOpen, setRoleOpen] = useState(false);
	const [linkOpen, setLinkOpen] = useState(false);
	const [removing, setRemoving] = useState<GroupMappingRow | null>(null);
	const groups = useGroupOptions(bootstrap.groupSource, manage);
	const t = useTranslations("access.groupMapping.section");
	const locale = useLocale();
	const remove = useActionMutation(deleteGroupMapping, {
		outcome: { on: "screen" },
		invalidates: [orpc.ssoGroupMapping.key(), orpc.members.key()],
		// What it undid lands on Members (row 3).
		onSuccess: (result) =>
			notify.done(t("mappingRemoved", { summary: reconcileSummary(result.undone, locale) }), {
				subject: "group-mapping:remove",
			}),
	});
	const cells = useMemo<MappingCells>(
		() => ({ source: bootstrap.groupSource, mode, remove: (m) => setRemoving(m) }),
		[bootstrap.groupSource, mode],
	);

	return (
		<section aria-label={t("mappings")} className="space-y-3" data-slot="sso-group-mappings">
			<SectionHeading
				level={3}
				title={t("mappings")}
				description={mode === "read-only" ? undefined : t("mappingsDescription")}
				actions={
					manage ? (
						<div className="flex gap-2">
							<Button size="sm" variant="outline" onClick={() => setRoleOpen(true)}>
								{t("mapRole")}
							</Button>
							<Button size="sm" variant="outline" onClick={() => setLinkOpen(true)}>
								{t("linkTeam")}
							</Button>
						</div>
					) : undefined
				}
			/>
			{mappings.length === 0 ? (
				<div className="rounded-lg border border-border bg-surface">
					<EmptyState
						title={t("noMappingsTitle")}
						description={bootstrap.groupSource === "none" ? t("noMappingsNone") : t("noMappings")}
					/>
				</div>
			) : (
				<MappingCellsContext.Provider value={cells}>
					<DataTable columns={MAPPING_COLUMNS} data={mappings} />
				</MappingCellsContext.Provider>
			)}

			{manage ? (
				<>
					<RoleMappingDialog
						open={roleOpen}
						onOpenChange={setRoleOpen}
						orgName={orgName}
						groups={groups.options}
						groupsHelp={groups.help}
					/>
					<LinkTeamDialog
						open={linkOpen}
						onOpenChange={setLinkOpen}
						groups={groups.options}
						groupsHelp={groups.help}
						mappings={mappings}
					/>
				</>
			) : null}
			<RemoveMappingConfirm mapping={removing} onClose={() => setRemoving(null)} mutation={remove} />
		</section>
	);
}

/** The removal confirmation of one mapping: what it undoes, said before it happens. */
function RemoveMappingConfirm({
	mapping,
	onClose,
	mutation,
}: {
	mapping: GroupMappingRow | null;
	onClose: () => void;
	mutation: ConfirmableMutation<{ id: string }>;
}) {
	const t = useTranslations("access.groupMapping.section");
	const locale = useLocale();
	let title = "";
	let description = "";
	let confirmLabel = t("remove");
	if (mapping) {
		const group = groupNameOf(mapping.source, locale);
		if (mapping.target.kind === "team") {
			title = linkRemovalTitle(mapping.target.teamName, group, locale);
			description = linkRemovalDescription(mapping.target.teamName, mapping.people, locale);
			confirmLabel = linkRemovalLabel(mapping.people, locale);
		} else {
			title = roleMappingRemovalTitle(group, mapping.target.role, locale);
			description = roleMappingRemovalDescription(mapping.target.role, mapping.people, locale);
			confirmLabel = t("removeMapping");
		}
	}
	return (
		<ConfirmAction<{ id: string }>
			open={mapping !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={title}
			description={description}
			confirmLabel={confirmLabel}
			pendingLabel={t("removing")}
			severity={{ level: "confirm" }}
			mutation={mutation}
			variables={mapping ? { id: mapping.id } : null}
		/>
	);
}

/**
 * The groups the pickers offer, for the current source: claim groups while it is the SSO claim, SCIM
 * groups while it is SCIM, and both while it is None (when the help says nothing applies yet).
 */
function useGroupOptions(source: IdpGroupSource, enabled: boolean): { options: GroupOption[]; help: string } {
	const t = useTranslations("access.groupMapping.section");
	const wantClaim = enabled && source !== "scim";
	const wantScim = enabled && source !== "sso_claim";
	const claim = useQuery({
		...orpc.ssoGroupMapping.claimGroups.queryOptions({ input: undefined, retry: retryUnlessRefused }),
		enabled: wantClaim,
	});
	const scim = useQuery({
		...orpc.ssoGroupMapping.scimGroups.queryOptions({ input: undefined, retry: retryUnlessRefused }),
		enabled: wantScim,
	});
	const options: GroupOption[] = [
		...(wantClaim ? (claim.data ?? []) : []).map(
			(g): GroupOption => ({
				value: `claim:${g.id}`,
				name: g.label,
				kind: "claim",
				source: { kind: "claim", claimGroupId: g.id },
				observedMembers: g.observedMembers,
			}),
		),
		...(wantScim ? (scim.data ?? []) : []).map(
			(g): GroupOption => ({
				value: `scim:${g.id}`,
				name: g.displayName,
				kind: "scim",
				source: { kind: "scim", scimGroupId: g.id },
				observedMembers: null,
			}),
		),
	];
	return { options, help: t(`help.${source}`) };
}
