// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Moving an environment to another region (beta run 2026-12-22: AKSCapacityHeavyUsage in
// swedencentral all day, and no way out but destroy and re-create the project). Pure, so the rules
// are tested without a database and the board can show the same answer the server enforces.
//
// WHERE THE REGION LIVES. `project_environments.region` is the environment's region; NULL inherits
// `projects.region`. The config snapshot already places a job with `environment.region ??
// project.region`. A design carries one `project.region`, and every design write (the board, the
// CLI's design route and MCP's apply_design_patch all go through `updateProjectDesign`) reads it as
// THE REGION OF THE ENVIRONMENT BEING WRITTEN — never as "every environment of the project".
//
// WHAT A MOVE DOES TO THE CLOUD. Nothing until a plan and a deploy. Then it depends on how the
// cloud's OpenTofu provider finds a resource that is already in state:
// - Azure, GCP and Hetzner read a resource by an id that does not name the provider's region, so
//   the resource is found, its location differs from the design's, and the plan REPLACES it: it is
//   destroyed where it is and created in the new region. The plan says so, resource by resource.
// - AWS and Alibaba read every resource through a provider bound to ONE region. Planned in the new
//   region, a resource in the old one reads as "not found", drops out of state, and is planned as a
//   new create — the old one is never destroyed and keeps billing, and the plan shows only adds.
//   That plan would lie, so the move is refused while the environment may hold resources: destroy
//   it first (the destroy runs in the region its resources are in), then move it.

import type { EnvFootprint } from "@/lib/db/env-status";

/**
 * The clouds whose provider reads state through one region, so a plan in another region cannot see
 * (or destroy) what the old one holds. See the header for why each cloud is on the side it is on.
 */
const REGION_BOUND_STATE_PROVIDERS: ReadonlySet<string> = new Set(["aws", "alibaba"]);

/** A region change of one environment: where its resources are, and where the design now puts it. */
export interface RegionMove {
	readonly from: string;
	readonly to: string;
}

/** Whether `provider` can move an environment that holds resources (see {@link REGION_BOUND_STATE_PROVIDERS}). */
export function canMoveWithResources(provider: string | null | undefined): boolean {
	return !!provider && !REGION_BOUND_STATE_PROVIDERS.has(provider);
}

/**
 * Why moving an environment from `from` to `to` is refused, or null when it may be saved. Only a
 * move of an environment that may hold resources (`footprint` not `none`) on a region-bound cloud
 * is refused; a move to the same region is not a move.
 */
export function regionMoveRefusal(input: {
	provider: string | null | undefined;
	footprint: EnvFootprint;
	from: string;
	to: string;
}): string | null {
	if (input.from === input.to || input.footprint === "none") return null;
	if (canMoveWithResources(input.provider)) return null;
	return (
		`This environment may still have resources in ${input.from}, and a plan in ${input.to} cannot see them: ` +
		`they would be left running and billing. Destroy the environment first, then change its region.`
	);
}

/** A design write refused because it moves an environment whose resources the move would strand. */
export class RegionMoveRefusedError extends Error {
	/** Builds the refusal from {@link regionMoveRefusal}'s sentence. */
	constructor(message: string) {
		super(message);
		this.name = "RegionMoveRefusedError";
	}
}

/**
 * What a region change writes. The environment moves with every environment placed on its Fabric
 * (a `namespace` or `vcluster` guest runs on the moved cluster, so it is where the cluster is), and
 * the Fabric records the region too.
 */
interface RegionWritePlan {
	/** The new `projects.region`, or null to leave it. */
	readonly projectRegion: string | null;
	/**
	 * When `projects.region` changes, the region the project's OTHER environments that inherit it
	 * (region NULL) are pinned to first, so none of them moves silently; null when none needs it.
	 */
	readonly pinInheritingOthersTo: string | null;
}

/** A guest environment's region is its host cluster's: moving it alone is refused with this. */
export const GUEST_MOVE_REFUSAL =
	"This environment runs on another environment's cluster, so it is in that cluster's region. Change the region of the environment that owns the cluster.";

/**
 * What changing the written environment's region to `next` writes, or null when `next` is already
 * its region. The default environment's region is the project's (the overview shows it), so a move of
 * the default environment moves `projects.region` too, after pinning the environments that inherit it.
 */
export function planRegionWrite(input: {
	isDefault: boolean;
	environmentRegion: string | null;
	projectRegion: string;
	next: string;
}): RegionWritePlan | null {
	const { isDefault, environmentRegion, projectRegion, next } = input;
	if (next === (environmentRegion ?? projectRegion)) return null;
	if (!isDefault || projectRegion === next) return { projectRegion: null, pinInheritingOthersTo: null };
	return { projectRegion: next, pinInheritingOthersTo: projectRegion };
}

/** The footprint of a group of environments: the most that any one of them may hold. */
export function widestFootprint(footprints: readonly EnvFootprint[]): EnvFootprint {
	if (footprints.includes("deployed")) return "deployed";
	return footprints.includes("partial") ? "partial" : "none";
}

/**
 * The region move the review must warn about: the region the environment's resources are in
 * (`deployedRegion`, from its last deploy that began applying) against the region its saved design
 * names. Null when nothing was applied, or the regions agree.
 */
export function pendingRegionMove(input: {
	footprint: EnvFootprint;
	deployedRegion: string | null;
	designRegion: string;
}): RegionMove | null {
	if (input.footprint === "none" || !input.deployedRegion) return null;
	if (input.deployedRegion === input.designRegion) return null;
	return { from: input.deployedRegion, to: input.designRegion };
}

/**
 * The footprint as the board's environment status shows it: deployed when a deploy is on record
 * (`deployState` is not `never`), partial when a failed first deploy may have left resources, none
 * when torn down or never applied. The same reading as `envFootprint` on the server.
 */
export function footprintOfStatus(status: {
	deployState: "never" | "ahead" | "in-sync";
	partialDeploy: unknown;
	destroyed: boolean;
}): EnvFootprint {
	if (status.destroyed) return "none";
	if (status.deployState !== "never") return "deployed";
	return status.partialDeploy ? "partial" : "none";
}

/**
 * The move the review shows: a region change still in the draft (`draftFrom` → `draftTo`) of an
 * environment that holds resources, else the saved one the server reported. The draft's origin is the
 * region the resources are in when the server knows it.
 */
export function reviewRegionMove(input: {
	saved: RegionMove | null | undefined;
	draft: { from: unknown; to: unknown } | null;
	footprint: EnvFootprint;
}): RegionMove | null {
	const { saved, draft, footprint } = input;
	if (draft && footprint !== "none" && typeof draft.to === "string" && draft.to.length > 0) {
		const from = saved?.from ?? (typeof draft.from === "string" ? draft.from : null);
		if (from && from !== draft.to) return { from, to: draft.to };
		if (from === draft.to) return null;
	}
	return saved ?? null;
}

/** The board's query parameter that puts a region in the draft and opens the review on it. */
export const MOVE_REGION_PARAM = "move_region";

/**
 * The board's address with {@link MOVE_REGION_PARAM} set, keeping the environment it names: the
 * target of "Move to <region>" on a job that failed for capacity. Opening it changes nothing saved.
 */
export function moveRegionHref(input: {
	org: string;
	projectSlug: string;
	environmentId: string | null;
	region: string;
}): string {
	const query = new URLSearchParams();
	if (input.environmentId) query.set("environment_id", input.environmentId);
	query.set(MOVE_REGION_PARAM, input.region);
	return `/${input.org}/${input.projectSlug}/architecture?${query.toString()}`;
}
