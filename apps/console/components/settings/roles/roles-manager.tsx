"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings · Roles — IAM-style master/detail. A left rail (built-in + custom roles) and a
// right detail panel (read-only permission matrix + classification). Both halves are GET reads the
// route prefetches (#6129): `members.roleCatalog` (built-ins, entitlement, manage check) and
// `members.roles` (custom roles, searched, kind-filtered and PAGED server-side on the keyset contract
// — `useKeysetList` + a `ListFooter` under the rail's custom bucket, LST-8 #7490). No count pill: the
// console carries no list counts. Custom roles are created/edited through the
// AccordionForm RoleSheet and deleted here, each through `useActionMutation`; an `access` hint
// refreshes the page when someone else changes a role. Authoring is gated on customRoles.

import { Lock, Pencil, Plus, Shield, Trash2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { planMeta } from "@repo/plan-catalog";
import { deleteRole, type RoleRow } from "@/app/server/actions/roles";
import { ClassificationChips } from "@/components/classification/classification-chips";
import { ClassificationControl } from "@/components/classification/classification-control";
import { useEntitlement } from "@/components/settings/enterprise-gate";
import { roleDisplayName } from "@/lib/authz/registry";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { manageReason } from "@/components/errors/manage-gate";
import { FEATURE_UPSELLS } from "@/components/settings/upgrade/feature-catalog";
import { hrefWithParamPatch, selectionFromUrl, selectionPatch } from "@/lib/query/view-url-params";
import { RegionError } from "@repo/ui/region-error";
import { isForbiddenRead } from "@/components/settings/members/people-reads";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useFilterUrlSync } from "@/hooks/use-filter-url-sync";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { ListFooter } from "@/components/list/list-footer";
import { useKeysetList } from "@/lib/query/use-keyset-list";
import { useListSearchShortcut } from "@/lib/shortcuts/use-list-search-shortcut";
import { useRoleCatalogQuery } from "@/lib/query/use-roles-query";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { orpc } from "@/lib/rpc/client";
import { countActiveFilters } from "@/lib/stores/create-filter-store";
import { useRolesFilters } from "@/lib/stores/use-settings-filters";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { EmptyState } from "@repo/ui/empty";
import { FilterEmpty } from "@repo/ui/filter-bar";
import { ListToolbar } from "@repo/ui/list-toolbar";
import { Notice } from "@repo/ui/notice";
import { Spinner } from "@repo/ui/spinner";
import { cn } from "@repo/ui/utils";
import {
	DEFAULT_ROLES_FILTERS,
	filterBuiltins,
	hasNoMatches,
	normalizeRolesQuery,
	ROLE_KIND_OPTIONS,
	showsKind,
} from "./roles-filters";
import { PermissionMatrix } from "./permission-matrix";
import {
	DETAIL_BODY_CLASS,
	DETAIL_CLASS,
	DETAIL_DESCRIPTION_CLASS,
	DETAIL_FOOTER_CLASS,
	DETAIL_HEADER_CLASS,
	DETAIL_ICON_SIZE,
	DETAIL_KIND_PILL_CLASS,
	DETAIL_NAME_CLASS,
	DETAIL_TITLE_ROW_CLASS,
	PERMISSIONS_COUNT_CLASS,
	PERMISSIONS_LABEL_CLASS,
	RAIL_CLASS,
	RAIL_DIVIDER_CLASS,
	RAIL_HEADING_CLASS,
	RAIL_NOTE_CLASS,
	RAIL_ROW_CLASS,
	RAIL_ROW_COUNT_CLASS,
	RAIL_ROW_NAME_CLASS,
	ROLES_GRID_CLASS,
} from "./roles-parts";
import { RolesNoAccess } from "./roles-no-access";
import { RolesSkeleton } from "./roles-skeleton";
import { RoleSheet } from "./role-sheet";

/** Every read a role write shows in: the rail, the catalog's grant counts, the grant builder. */
const ROLE_READS = [orpc.members.key()];

/** The catalog's built-ins before it answers. */
const NO_BUILTINS: RoleRow[] = [];

/** A rail row — selectable role with its permission count. */
function RailRow({
	name,
	count,
	active,
	onClick,
}: {
	name: string;
	count: number;
	active: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			// The list-item marker (#7673, components/data-table.tsx): the rail IS the roles list.
			data-list-item=""
			// The rail is a set of buttons choosing which role the detail pane shows — the WAI-ARIA
			// "current item in a set" case, so `aria-current`, not `aria-pressed` (a toggle that would
			// unpress on a second click) nor `aria-selected` (valid only on option/tab/row roles).
			// Without it the selected row was indistinguishable from the rest to a screen reader, and
			// R8 filed the default `owner` row inert for doing nothing when pressed again (#4980).
			aria-current={active ? "true" : undefined}
			className={cn(
				RAIL_ROW_CLASS,
				"transition-colors",
				active ? "bg-surface-muted" : "hover:bg-surface-muted/60",
			)}
		>
			<span
				className={cn(
					RAIL_ROW_NAME_CLASS,
					active ? "font-medium text-text-primary" : "text-text-secondary",
				)}
			>
				{name}
			</span>
			<span className={RAIL_ROW_COUNT_CLASS}>
				{count}
			</span>
		</button>
	);
}

/** Why Create role is disabled for an org whose plan has no custom roles (R6 E-09). */
export const CUSTOM_ROLES_PLAN_REASON = `Custom roles are available on the ${planMeta(FEATURE_UPSELLS.roles.requiredPlan).name} plan.`;

/**
 * Why Create role is unavailable, or null when it is: the plan first (no role can fix that), then
 * the viewer's role. One answer, shown on the disabled button — it used to be an enabled button that
 * opened an upgrade dialog, beside Edit and Delete disabled with no reason at all (R6 E-09).
 */
export function createRoleReason(
	entitled: boolean,
	canManage: boolean,
	planReason: string = CUSTOM_ROLES_PLAN_REASON,
): string | null {
	if (!entitled) return planReason;
	return manageReason({ canManage });
}

/** Settings · Roles: the built-in and custom role rail beside the selected role's permissions. */
export function RolesManager() {
	// The catalog is prefetched by the route; the server answered `customRoles` and `canManage` from
	// the addressed org's actor, and the store can still turn authoring on later (an in-session
	// upgrade), never off.
	const catalog = useRoleCatalogQuery();
	const t = useTranslations("access.roles.manager");
	const tRoles = useTranslations("access.roles");
	const builtin = catalog.data?.builtin ?? NO_BUILTINS;
	const canManage = catalog.data?.canManage === true;
	const storeEntitled = useEntitlement("customRoles");
	const entitled = catalog.data?.customRoles === true || storeEntitled === true;

	// Filter state: the store is the source of truth, the URL mirrors it (shareable views),
	// and the free text is debounced before it can reach a query key.
	const filters = useRolesFilters((s) => s.filters);
	const set = useRolesFilters((s) => s.set);
	const reset = useRolesFilters((s) => s.reset);
	const urlRead = useFilterUrlSync(useRolesFilters, DEFAULT_ROLES_FILTERS);
	// `urlRead`: a search the link carried lands at once; only typing is debounced (#5861).
	const search = useDebouncedValue(filters.search.trim(), 250, { urlRead });
	const query = useMemo(
		() => normalizeRolesQuery(filters, search),
		[filters, search],
	);
	const searching = Boolean(query.search);

	// Custom roles are filtered AND paged SERVER-SIDE (`queryRolesPage`): the search and the kind
	// selection are the key, a page arrives at a time, alphabetically, and the first page carries the
	// Kind facet counted over the UNFILTERED universe — so the hint never moves as you search.
	// `isPlaceholderData` is the other half of the hook's `keepPreviousData` (lib/query/README.md,
	// step 5): the rail keeps the previous search's roles while the next one loads, and the dim below
	// is what says they are stale. Keeping them silently renders the previous answer as the current
	// one.
	const customList = useKeysetList(orpc.members.roles, query);
	const { isPending, isPlaceholderData } = customList;
	const custom = showsKind(query, "custom") ? customList.rows : NO_BUILTINS;
	const kindCounts = useMemo(() => {
		const byKind: Record<string, number> = {};
		for (const o of customList.facets?.kinds ?? []) byKind[o.value] = o.count;
		return byKind;
	}, [customList.facets]);

	// The selected role is URL state (R6 E-23): a link to a role opens on it, and a refresh keeps it.
	// Written with `history.replaceState`, so picking a role is not a server navigation.
	const searchParams = useSearchParams();
	const selectedId = selectionFromUrl(searchParams) ?? "";
	const setSelectedId = (id: string) =>
		window.history.replaceState(
			null,
			"",
			hrefWithParamPatch(window.location.pathname, window.location.search, selectionPatch(id || null)),
		);
	const [sheetOpen, setSheetOpen] = useState(false);
	// `/` focuses the search while this page is mounted (polish-wave spec §3); before the early
	// returns below, as every hook must be.
	const { inputRef, shortcut } = useListSearchShortcut();
	const [editingRole, setEditingRole] = useState<RoleRow | null>(null);
	const [deleting, setDeleting] = useState<RoleRow | null>(null);
	// The name the delete confirmation is RENDERING, which outlives `deleting` by one close.
	const [deletingName, setDeletingName] = useState("");
	// The plan sentence in the interface language, from the hook: the catalogue index is not imported
	// here, so the roles page does not carry every namespace in both languages (R10).
	const createReason = createRoleReason(
		entitled,
		canManage,
		t("planReason", { plan: planMeta(FEATURE_UPSELLS.roles.requiredPlan).name }),
	);

	// Built-ins ship with the page bootstrap, not the query, so they are narrowed by the pure
	// `filterBuiltins` predicate rather than a server round-trip.
	const builtinList = useMemo(
		() => filterBuiltins(builtin, query),
		[builtin, query],
	);
	const activeFilters = countActiveFilters(filters, DEFAULT_ROLES_FILTERS);
	// Filters are active and neither bucket kept a row — read off the SETTLED lists only. While a
	// search is in flight `custom` is the previous search's answer (placeholder data) or the `[]`
	// default (first load), so neither may decide "nothing matches"; the dimmed master-detail
	// stays up until the current query answers.
	const noMatches = hasNoMatches({
		activeFilters,
		builtinCount: builtinList.length,
		customCount: custom.length,
		settled: !isPending && !isPlaceholderData,
	});

	// A linked custom role the loaded pages do not hold (a deep link to a role on page three) is read
	// BY ID through the same builder and scope as the rail (`members.roles` with `id`), so the detail
	// opens at once rather than falling back to the first built-in.
	const selectedLoaded = selectedId !== "" && [...builtin, ...custom].some((r) => r.id === selectedId);
	const selectedRead = useQuery({
		...orpc.members.roles.queryOptions({ input: { id: selectedId || undefined } }),
		enabled: selectedId !== "" && !selectedLoaded && !catalog.isPending,
		retry: retryUnlessRefused,
	});
	const selected =
		[...builtin, ...custom].find((r) => r.id === selectedId) ??
		selectedRead.data?.rows.find((r) => r.id === selectedId) ??
		builtin[0] ??
		null;

	/** Opens the role sheet empty, to author a new custom role. */
	function openCreate() {
		if (createReason !== null) return;
		setEditingRole(null);
		setSheetOpen(true);
	}

	/** Opens the role sheet on `r`. */
	function openEdit(r: RoleRow) {
		setEditingRole(r);
		setSheetOpen(true);
	}

	// A delete, or a rewrite that took permissions away, whose access removal is still propagating: the
	// change is saved, the access it removes not yet gone everywhere — said in place until dismissed.
	const [propagating, setPropagating] = useState<"deletePropagating" | "editPropagating" | null>(null);
	const removal = useActionMutation(deleteRole, {
		invalidates: ROLE_READS,
		outcome: { on: "screen" },
		onSuccess: ({ id, state }) => {
			if (selectedId === id) setSelectedId("");
			setPropagating(state === "propagating" ? "deletePropagating" : null);
		},
	});
	/** The role a delete is in flight for: its Edit/Delete are disabled until it settles. */
	const removingId = removal.isPending ? removal.variables?.id : undefined;

	// A viewer whose `member:view` went away while the page was open: the live refetch is refused,
	// and the page says so rather than keep a rail it may no longer read (B4).
	if (isForbiddenRead(catalog.error) || isForbiddenRead(customList.query.error)) {
		return <RolesNoAccess />;
	}
	if (catalog.isPending) return <RolesSkeleton />;
	if (catalog.isError && catalog.data === undefined) {
		return (
			<RegionError
				title={t("loadFailedTitle")}
				description={t("loadFailedDescription")}
				onRetry={() => void catalog.refetch()}
			/>
		);
	}

	return (
		<div>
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
					{
						label: t("kind"),
						icon: Shield,
						options: ROLE_KIND_OPTIONS.map((o) => ({
							value: o.value,
							label: tRoles(`kind.${o.value}`),
							// From the first page's facet pass, over the unfiltered universe; unstated until it lands.
							hint: o.value in kindCounts ? String(kindCounts[o.value]) : undefined,
						})),
						value: filters.kinds,
						onChange: (next: string[]) => set("kinds", next),
						searchPlaceholder: t("filterKind"),
						emptyText: t("noKinds"),
					},
				]}
				extra={
					searching && isPlaceholderData ? (
						<Spinner className="size-3.5 text-text-tertiary" />
					) : undefined
				}
				reset={{ count: activeFilters, onReset: reset }}
				actions={
					<DisabledReason reason={createReason}>
						<Button size="sm" onClick={openCreate}>
							{entitled ? <Plus size={13} /> : <Lock size={13} />}
							{t("create")}
						</Button>
					</DisabledReason>
				}
			/>

			{/* Zero results: the shared empty state IN PLACE OF the master-detail, not a muted
			    line in each rail bucket. The detail pane would otherwise keep showing a role the
			    filters just excluded (`selected` falls back to the first built-in), and the audit's
			    F10 reads `[data-slot="empty"]` for exactly this state (#4939). */}
			{noMatches ? (
				// The universe always holds the built-ins, so no match is always a FILTERED empty.
				<FilterEmpty noun="roles" onClear={reset} title={t("filterEmpty")} clearLabel={t("clearFilters")} />
			) : (
			<div
				className={cn(
					ROLES_GRID_CLASS,
					isPlaceholderData && "opacity-60 transition-opacity",
				)}
			>
				{/* rail */}
				<div className={RAIL_CLASS}>
					{/* The Kind facet hides a whole bucket rather than emptying it — an
					    unexplained empty "Built-in" heading reads as a broken fetch. */}
					{showsKind(query, "builtin") && (
						<>
							<div className={RAIL_HEADING_CLASS}>{tRoles("kind.builtin")}</div>
							{builtinList.length === 0 ? (
								<div className={RAIL_NOTE_CLASS}>
									{t("noMatchingBuiltin")}
								</div>
							) : (
								builtinList.map((r) => (
									<RailRow
										key={r.id}
										name={roleDisplayName(r.name, r.builtin)}
										count={r.permissionKeys.length}
										active={selected?.id === r.id}
										onClick={() => setSelectedId(r.id)}
									/>
								))
							)}
						</>
					)}
					{showsKind(query, "builtin") && showsKind(query, "custom") && (
						<div className={RAIL_DIVIDER_CLASS} />
					)}
					{showsKind(query, "custom") && (
						<>
							<div className={RAIL_HEADING_CLASS}>{tRoles("kind.custom")}</div>
							{custom.length === 0 ? (
								<div className={RAIL_NOTE_CLASS}>
									{searching ? t("noMatchingCustom") : t("noCustom")}
								</div>
							) : (
								<>
									{custom.map((r) => (
										<RailRow
											key={r.id}
											name={roleDisplayName(r.name, r.builtin)}
											count={r.permissionKeys.length}
											active={selected?.id === r.id}
											onClick={() => setSelectedId(r.id)}
										/>
									))}
									{/* The next page of custom roles: a scroll sentinel plus an always-
									    visible "Load more", and a retry line if a later page fails. */}
									<ListFooter list={customList} />
								</>
							)}
						</>
					)}
				</div>

				{/* detail */}
				<div className={DETAIL_CLASS}>
					{selected ? (
						<RoleDetail
							role={selected}
							manageReason={
								manageReason({ canManage }) ??
								(removingId === selected.id ? t("beingDeleted") : null)
							}
							onEdit={() => openEdit(selected)}
							onDelete={() => {
								setDeletingName(roleDisplayName(selected.name, selected.builtin));
								setDeleting(selected);
							}}
						/>
					) : (
						<EmptyState
							title={t("noneSelectedTitle")}
							description={t("noneSelectedDescription")}
						/>
					)}
				</div>
			</div>
			)}

			<RoleSheet
				open={sheetOpen}
				onOpenChange={setSheetOpen}
				role={editingRole}
				templates={builtin}
				canManage={canManage}
				onPropagating={() => setPropagating("editPropagating")}
			/>

			{/* The console's one confirmation (R6 E-21): it names the role, stays open while the
			    delete runs and closes once it has succeeded. */}
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => {
					if (!o) setDeleting(null);
				}}
				title={t("deleteTitle", { name: deletingName })}
				description={t("deleteDescription", {
					who:
						deleting && deleting.grantCount > 0
							? t("granted", { count: deleting.grantCount })
							: t("noneGranted"),
				})}
				confirmLabel={t("deleteConfirm")}
				pendingLabel={t("deleting")}
				severity={{ level: "confirm" }}
				mutation={removal}
				variables={deleting ? { id: deleting.id } : null}
			/>
		</div>
	);
}

/** Read-only detail for a role: header + description + view-only matrix + classification.
 *  Custom roles get Edit/Delete affordances (gated on canManage). */
function RoleDetail({
	role,
	manageReason: reason,
	onEdit,
	onDelete,
}: {
	role: RoleRow;
	/** Why Edit/Delete are unavailable, or null when they are (shown on the disabled control). */
	manageReason: string | null;
	onEdit: () => void;
	onDelete: () => void;
}) {
	const canManage = reason === null;
	const t = useTranslations("access.roles");
	return (
		<div>
			<div className={DETAIL_HEADER_CLASS}>
				<div className="min-w-0">
					<div className={DETAIL_TITLE_ROW_CLASS}>
						<Shield size={DETAIL_ICON_SIZE} className="text-text-tertiary" />
						<span className={DETAIL_NAME_CLASS}>
							{roleDisplayName(role.name, role.builtin)}
						</span>
						<span className={DETAIL_KIND_PILL_CLASS}>
							{t(role.builtin ? "kind.builtin" : "kind.custom")}
						</span>
					</div>
					{role.description && (
						<p className={DETAIL_DESCRIPTION_CLASS}>
							{role.description}
						</p>
					)}
				</div>
				{!role.builtin && (
					<div className="flex shrink-0 items-center gap-2">
						<DisabledReason reason={reason}>
							<Button variant="outline" size="sm" onClick={onEdit}>
								<Pencil size={13} />
								{t("manager.edit")}
							</Button>
						</DisabledReason>
						<DisabledReason reason={reason}>
							<Button variant="destructive" size="sm" onClick={onDelete}>
								<Trash2 size={13} />
								{t("manager.delete")}
							</Button>
						</DisabledReason>
					</div>
				)}
			</div>
			<div className={DETAIL_BODY_CLASS}>
				<p className={PERMISSIONS_LABEL_CLASS}>
					{t("manager.permissions")}{" "}
					<span className={PERMISSIONS_COUNT_CLASS}>
						({role.permissionKeys.length})
					</span>
				</p>
				<PermissionMatrix value={role.permissionKeys} readOnly />
			</div>
			{/* Classification — built-in roles show read-only chips; custom roles the control. */}
			<div className={DETAIL_FOOTER_CLASS}>
				{role.builtin ? (
					<ClassificationChips kind="role" id={role.id} />
				) : (
					<ClassificationControl kind="role" id={role.id} canEdit={canManage} />
				)}
			</div>
		</div>
	);
}
