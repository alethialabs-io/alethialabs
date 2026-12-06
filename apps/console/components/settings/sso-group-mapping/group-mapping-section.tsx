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
import { createContext, useContext, useMemo, useState } from "react";
import { toast } from "sonner";
import {
	deleteClaimGroup,
	deleteGroupMapping,
	reconcileGroupMappingsNow,
} from "@/app/server/actions/sso-group-mapping";
import { ConfirmAction, type ConfirmableMutation } from "@/components/confirm/confirm-action";
import { DataTable } from "@/components/data-table";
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
	SECTION_LEAD,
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

	if (readRefusalOf(boot.error) === "forbidden" || readRefusalOf(mappings.error) === "forbidden") return null;
	const failed = (boot.isError && !boot.data) || (mappings.isError && !mappings.data);
	if (failed) {
		return (
			<RegionError
				title="Couldn't load group mapping"
				description="The mappings didn't load. Nothing about your teams or roles changed."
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
	return (
		<>
			<div className="rounded-lg border border-border bg-surface" data-slot="sso-group-mapping-upsell">
				<EmptyState
					title="Group mapping is part of Enterprise"
					description="Let your identity provider's groups decide team membership and the Admin role, through SCIM or the SSO sign-in."
					action={
						<Button size="sm" variant="outline" onClick={() => setSalesOpen(true)}>
							Contact sales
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
	const apply = useActionMutation(reconcileGroupMappingsNow, {
		invalidates: [orpc.ssoGroupMapping.key(), orpc.members.key()],
		onSuccess: (result) => toast.success("Group mappings applied", { description: reconcileSummary(result.reconciled) }),
	});

	return (
		<div className="space-y-6" data-slot="sso-group-mapping" data-mode={mode}>
			<SectionHeading
				title="Group mapping"
				description={mode === "read-only" ? `${SECTION_LEAD.replace(" Owners are never changed.", "")} Only owners and admins change this.` : SECTION_LEAD}
				actions={
					manage ? (
						<Button size="sm" variant="outline" pending={apply.isPending} onClick={() => apply.submit(undefined)}>
							{apply.isPending ? "Applying…" : "Apply now"}
						</Button>
					) : undefined
				}
			/>

			{mode === "lapsed" ? (
				<Alert data-slot="sso-group-mapping-lapsed">
					<AlertDescription>
						Group mapping is paused: {orgName}&apos;s Enterprise licence has lapsed. Your mappings are kept, but nothing
						is applied: nobody is put on or taken off a team, and no role changes. Linked teams stay locked to their
						groups as they are now; remove a link to edit its team by hand.{" "}
						<button
							type="button"
							onClick={() => setSalesOpen(true)}
							className="underline underline-offset-2 hover:text-text-primary"
						>
							Renew Enterprise
						</button>
					</AlertDescription>
				</Alert>
			) : null}

			{manage ? (
				<GroupSourceForm bootstrap={bootstrap} hasMappings={mappings.length > 0} />
			) : (
				<p className="text-ui-sm text-text-secondary" data-slot="sso-group-mapping-source">
					Groups come from{" "}
					<span className="text-text-primary">
						{bootstrap.groupSource === "none" ? "nowhere yet" : sourceLabel(bootstrap.groupSource)}
					</span>
					.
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
	const n = row.original.observedMembers;
	return <span className="text-ui-sm text-text-secondary">{n === 0 ? "Nobody yet" : peoplePhrase(n)}</span>;
}

/** A claim group's menu: rename, delete. */
function ClaimActionsCell({ row }: CellContext<ClaimGroupRow, unknown>) {
	const { rename, remove } = useClaimCells();
	const g = row.original;
	return (
		<div className="text-right">
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button variant="ghost" size="icon" className="size-7" aria-label={`Manage claim group ${g.label}`}>
							<MoreHorizontal size={16} />
						</Button>
					}
				/>
				<DropdownMenuContent align="end" className="w-48">
					<DropdownMenuItem onClick={() => rename(g)}>Rename</DropdownMenuItem>
					<DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => remove(g)}>
						Delete
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

/** The claim-group table's columns: module-level, so no render hands `DataTable` a new cell type. */
const CLAIM_COLUMNS: ColumnDef<ClaimGroupRow>[] = [
	{ accessorKey: "label", header: "Name" },
	{ accessorKey: "claimValue", header: "Value", cell: ValueCell },
	{ accessorKey: "providerId", header: "Provider" },
	{ accessorKey: "observedMembers", header: "In latest sign-ins", cell: ObservedCell },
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

	const remove = useActionMutation(deleteClaimGroup, {
		invalidates: [orpc.ssoGroupMapping.key(), orpc.members.key()],
		onSuccess: (result) =>
			toast.success(
				result.mappingsRemoved > 0
					? `Deleted. ${result.mappingsRemoved} ${result.mappingsRemoved === 1 ? "mapping" : "mappings"} removed.`
					: "Claim group deleted",
			),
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
		<section aria-label="Claim groups" className="space-y-3" data-slot="sso-claim-groups">
			<SectionHeading
				level={3}
				title="Claim groups"
				description="Matched on the exact value your IdP sends (for Entra ID, the group's object ID), never on the name. The name is for this page."
				actions={
					<Button
						size="sm"
						variant="outline"
						disabled={noProvider}
						title={noProvider ? "Connect an identity provider first." : undefined}
						onClick={() => setDialog({ renaming: null })}
					>
						Add claim group
					</Button>
				}
			/>
			{missing.data && missing.data.count > 0 ? (
				<Alert data-slot="sso-claim-missing">
					<AlertDescription>
						{claimMissingNotice(missing.data.count, missing.data.days)}
						{missing.data.lastAt ? ` The latest was ${formatRelative(missing.data.lastAt)}.` : null}{" "}
						<Link href={claimMissingActivityHref(orgSlug)} className="underline underline-offset-2 hover:text-text-primary">
							Show the sign-ins
						</Link>
					</AlertDescription>
				</Alert>
			) : null}
			{groups.isError && !groups.data ? (
				<RegionError
					title="Couldn't load the claim groups"
					description="Nothing about your teams or roles changed."
					onRetry={() => void groups.refetch()}
				/>
			) : !groups.data ? (
				<PanelSkeleton lines={3} />
			) : groups.data.length === 0 ? (
				<div className="rounded-lg border border-border bg-surface">
					<EmptyState
						title="No claim groups yet"
						description="Add the value your IdP sends for each group you want to map."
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
				title={deleting ? claimGroupDeletionTitle(deleting.label) : ""}
				description={claimGroupDeletionDescription(readingIt.length)}
				confirmLabel={claimGroupDeletionLabel(readingIt.length)}
				pendingLabel="Deleting…"
				severity={{ level: "confirm" }}
				gateLabel="Removed with it"
				gate={
					readingIt.length > 0 ? (
						<ul className="divide-y divide-border rounded-md border border-border text-ui-sm">
							{readingIt.map((m) => (
								<li key={m.id} className="flex items-center justify-between gap-3 px-3 py-2">
									<span className="text-text-primary">{targetLabelOf(m.target)}</span>
									<span className="text-text-secondary">
										{m.target.kind === "team"
											? "Everyone but owners taken off"
											: "People go back to their earlier role, unless another mapping applies"}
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
	return <span className="text-ui-sm text-text-primary">{groupLabelOf(row.original.source)}</span>;
}

/** What a mapping gives. */
function GivesCell({ row }: CellContext<GroupMappingRow, unknown>) {
	return <span className="text-ui-sm text-text-primary">{targetLabelOf(row.original.target)}</span>;
}

/** Whether a mapping applies, and why not. */
function StatusCell({ row }: CellContext<GroupMappingRow, unknown>) {
	const { source, mode } = useMappingCells();
	if (mode === "lapsed") return <StatusBadge status="paused" tier="idle" label="Paused" />;
	if (mappingApplies(row.original, source)) return <StatusBadge status="applies" tier="active" label="Applies" />;
	return (
		<span className="flex flex-col gap-0.5">
			<StatusBadge status="not_applied" tier="idle" label="Not applied" />
			<span className="text-ui-xs text-text-secondary">{notAppliedReason(source)}</span>
		</span>
	);
}

/** A mapping's removal: "Remove link" for a team, "Remove" for a role; while lapsed, links only. */
function RemoveCell({ row }: CellContext<GroupMappingRow, unknown>) {
	const { mode, remove } = useMappingCells();
	const m = row.original;
	if (mode === "read-only") return null;
	if (mode === "lapsed" && m.target.kind !== "team") return null;
	return (
		<div className="text-right">
			<Button size="sm" variant="ghost" onClick={() => remove(m)}>
				{m.target.kind === "team" ? "Remove link" : "Remove"}
			</Button>
		</div>
	);
}

/** The mapping table's columns: module-level, so no render hands `DataTable` a new cell type. */
const MAPPING_COLUMNS: ColumnDef<GroupMappingRow>[] = [
	{ id: "group", header: "Group", enableSorting: false, cell: GroupCell },
	{ id: "gives", header: "Gives", enableSorting: false, cell: GivesCell },
	{ id: "status", header: "Status", enableSorting: false, cell: StatusCell },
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

	const remove = useActionMutation(deleteGroupMapping, {
		invalidates: [orpc.ssoGroupMapping.key(), orpc.members.key()],
		onSuccess: (result) => toast.success("Mapping removed", { description: reconcileSummary(result.undone) }),
	});
	const cells = useMemo<MappingCells>(
		() => ({ source: bootstrap.groupSource, mode, remove: (m) => setRemoving(m) }),
		[bootstrap.groupSource, mode],
	);

	return (
		<section aria-label="Mappings" className="space-y-3" data-slot="sso-group-mappings">
			<SectionHeading
				level={3}
				title="Mappings"
				description={
					mode === "read-only"
						? undefined
						: "A linked team's members are exactly its group's members. Admin wins over Member; when no role mapping applies, the person's earlier role comes back."
				}
				actions={
					manage ? (
						<div className="flex gap-2">
							<Button size="sm" variant="outline" onClick={() => setRoleOpen(true)}>
								Map to a role
							</Button>
							<Button size="sm" variant="outline" onClick={() => setLinkOpen(true)}>
								Link a team
							</Button>
						</div>
					) : undefined
				}
			/>
			{mappings.length === 0 ? (
				<div className="rounded-lg border border-border bg-surface">
					<EmptyState
						title="No mappings yet"
						description={
							bootstrap.groupSource === "none"
								? "Map a group to the Admin or Member role, or link a team to a group. Nothing applies until you choose a source above."
								: "Map a group to the Admin or Member role, or link a team to a group."
						}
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
	let title = "";
	let description = "";
	let confirmLabel = "Remove";
	if (mapping) {
		const group = groupNameOf(mapping.source);
		if (mapping.target.kind === "team") {
			title = linkRemovalTitle(mapping.target.teamName, group);
			description = linkRemovalDescription(mapping.target.teamName, mapping.people);
			confirmLabel = linkRemovalLabel(mapping.people);
		} else {
			title = roleMappingRemovalTitle(group, mapping.target.role);
			description = roleMappingRemovalDescription(mapping.target.role, mapping.people);
			confirmLabel = "Remove mapping";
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
			pendingLabel="Removing…"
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
	const help: Record<IdpGroupSource, string> = {
		sso_claim: "Claim groups, because the source is the SSO sign-in claim.",
		scim: "SCIM groups, because the source is SCIM.",
		none: "Claim groups and SCIM groups. Nothing applies until you choose a source.",
	};
	return { options, help: help[source] };
}
