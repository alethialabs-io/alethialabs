// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The proposal contract: what a design proposal IS once it reaches the canvas, and the calls that
// read one and decide on its changes.
//
// A proposal is what a repository scan (or a re-scan, or the agent) suggests for a project. It is
// never applied directly. It is shown as a CHANGESET — one proposed change per component, each with
// the evidence for it and what it would cost — and a person accepts, edits or rejects each change.
// An accepted or edited change goes into the same staging area the canvas already writes to; a
// rejected one is only recorded as rejected. Nothing here writes a component.
//
// This file is the seam between three lanes that land separately: the server that stores and
// materialises proposals, the create flow that attaches one to a new project, and the canvas that
// draws one. It is a CONTRACT — the schemas, the types inferred from them and the call signatures —
// and it reads no database and makes no call, so the browser can import it too.
//
// THE SHAPES ARE STATED ONCE, AS ZOD SCHEMAS. The types are inferred from them, so the shape a
// stored proposal is validated against and the shape the canvas is typed against cannot drift.

import { z } from "zod";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import type { StagedChangePayload } from "@/types/jsonb.types";

// ── The design file's vocabulary ──────────────────────────────────────────────────────────

/**
 * What can happen to one thing a design file is compared against, in the words of
 * `packages/core/designfile` (compare.go, `Action`). The two that look alike are not:
 *
 *   - `omitted` is the only thing an absence in the file can produce. The thing is left exactly as
 *     it is; nothing is deleted.
 *   - `remove` is an explicit request to take an entry OUT OF THE FILE. No reading of a file
 *     produces it.
 */
export const DESIGN_FILE_ACTIONS = ["create", "update", "unchanged", "omitted", "remove"] as const;

/** One of {@link DESIGN_FILE_ACTIONS}. */
export type DesignFileAction = (typeof DESIGN_FILE_ACTIONS)[number];

/** The three actions a change made outside the file can ask of it (edit.go, `Edit.Action`). */
export type DesignFileEditAction = Extract<DesignFileAction, "create" | "update" | "remove">;

/**
 * One change to a component that the design file should now state — `designfile.Edit`, with its
 * fields named the way this console names JSON. `kind` is the file's component kind (`databases`,
 * `cluster`), `name` is absent for a kind with one component per environment, and `fields` are the
 * fields to write: a field not named keeps what the file says.
 */
export interface DesignFileEdit {
	environment: string;
	kind: string;
	name?: string;
	action: DesignFileEditAction;
	fields: StagedChangePayload;
}

// ── A proposed change ─────────────────────────────────────────────────────────────────────

/** What a proposed change does to a component — the values of the `change_op` enum. */
export const PROPOSAL_CHANGE_OPS = ["CREATE", "UPDATE", "DELETE"] as const;

/** One of {@link PROPOSAL_CHANGE_OPS}. */
export type ProposalChangeOp = (typeof PROPOSAL_CHANGE_OPS)[number];

/**
 * Where a person has got to with one proposed change. `pending` is undecided; `accepted` and
 * `edited` are staged (an edited one with the person's payload in place of the proposed one);
 * `rejected` is recorded and staged nowhere.
 */
export const PROPOSAL_DECISIONS = ["pending", "accepted", "edited", "rejected"] as const;

/** One of {@link PROPOSAL_DECISIONS}. */
export type ProposalDecision = (typeof PROPOSAL_DECISIONS)[number];

/** What produced a proposal. */
export const PROPOSAL_ORIGINS = ["scan", "rescan", "agent"] as const;

/** One of {@link PROPOSAL_ORIGINS}. */
export type ProposalOrigin = (typeof PROPOSAL_ORIGINS)[number];

/**
 * One reason a change is proposed: a signal found in a repository file.
 *
 * `verified` is the server's statement, not the model's: true only when `path` is a file in the
 * scanned digest and `signal` was located in it, in which case `line` is where. Evidence that could
 * not be located is kept and shown as unverified rather than dropped.
 */
export const proposalEvidenceSchema = z.object({
	repo_url: z.string(),
	path: z.string(),
	line: z.number().int().positive().optional(),
	signal: z.string(),
	verified: z.boolean(),
});

/** See {@link proposalEvidenceSchema}. */
export type ProposalEvidence = z.infer<typeof proposalEvidenceSchema>;

/**
 * What one proposed component costs per month. `basis` says where the price came from: `live`
 * from the provider's current prices, `fallback` from the built-in table used when those could not
 * be read.
 */
export const proposalCostSchema = z.object({
	monthly: z.number().nonnegative(),
	currency: z.literal("USD"),
	basis: z.enum(["live", "fallback"]),
});

/** See {@link proposalCostSchema}. */
export type ProposalCost = z.infer<typeof proposalCostSchema>;

/**
 * Who took the decision a change carries: the person, and the program they acted through. `credential`
 * is the actor's credential kind (`session` for the board, `cli_session` or `service_token` for the
 * CLI, `agent_oauth` or `agent_in_app` for an agent); `client_id` names the agent's OAuth client, and
 * `on_behalf_of_agent` is true for a CLI request `alethia mcp` made for a local agent. So an agent's
 * decision is attributed to the agent AND to the person it acts for. Absent on a change nobody has
 * decided since this was recorded.
 */
export const proposalDeciderSchema = z.object({
	user_id: z.string(),
	credential: z.string(),
	client_id: z.string().nullable(),
	on_behalf_of_agent: z.boolean(),
	decided_at: z.string(),
});

/** See {@link proposalDeciderSchema}. */
export type ProposalDecider = z.infer<typeof proposalDeciderSchema>;

/**
 * One proposed change to one component.
 *
 * `key` identifies the change across revisions of the proposal (see {@link proposalChangeKey}), so
 * a decision survives a re-materialisation. `component_type`, `component_id`, `op` and `payload`
 * are exactly what a staged change row holds, which is what lets an accepted change be staged
 * without translation. `cost` is null when no cloud is chosen to price it on.
 */
export const proposalChangeSchema = z.object({
	key: z.string().min(1),
	op: z.enum(PROPOSAL_CHANGE_OPS),
	component_type: z.string().min(1),
	component_id: z.uuid().optional(),
	payload: z.record(z.string(), z.unknown()),
	why: z.array(proposalEvidenceSchema),
	confidence: z.number().min(0).max(1),
	cost: proposalCostSchema.nullable(),
	decision: z.enum(PROPOSAL_DECISIONS),
	decided_by: proposalDeciderSchema.optional(),
});

/** See {@link proposalChangeSchema}. */
export type ProposalChange = z.infer<typeof proposalChangeSchema>;

/**
 * Every cloud a proposal can be placed on. Written as a record so the compiler requires one entry
 * per provider slug: a slug added to the catalog fails the build here until it is listed. Whether a
 * cloud is OFFERED to this organization is a separate, server-side question this does not answer.
 */
const PLACEMENT_PROVIDERS: Record<CloudProviderSlug, true> = {
	aws: true,
	gcp: true,
	azure: true,
	hetzner: true,
	alibaba: true,
};

/** True when the value is the slug of a cloud a proposal can be placed on. */
export function isPlacementProvider(value: unknown): value is CloudProviderSlug {
	return typeof value === "string" && Object.hasOwn(PLACEMENT_PROVIDERS, value);
}

/** The cloud account and region a changeset was materialised for. */
export const proposalPlacementSchema = z.object({
	identity_id: z.uuid(),
	provider: z.custom<CloudProviderSlug>(isPlacementProvider),
	region: z.string().min(1),
});

/** See {@link proposalPlacementSchema}. */
export type ProposalPlacement = z.infer<typeof proposalPlacementSchema>;

/**
 * A proposal, materialised for one placement.
 *
 * `revision` rises every time the changeset changes — a decision, an edit, a new placement — and is
 * what a decision is checked against. `base_design_revision` is the revision of the design the
 * changes were computed against, and null for a project that has no design yet. `placement` is null
 * while no verified cloud account is chosen: the changes are still listed, without a cost.
 */
export const proposalChangesetSchema = z.object({
	proposal_id: z.uuid(),
	revision: z.number().int().nonnegative(),
	base_design_revision: z.string().nullable(),
	placement: proposalPlacementSchema.nullable(),
	changes: z.array(proposalChangeSchema),
});

/** See {@link proposalChangesetSchema}. */
export type ProposalChangeset = z.infer<typeof proposalChangesetSchema>;

// ── Keys, and the way to the design file ──────────────────────────────────────────────────

/**
 * The key of a proposed change: `component_type:name`, or the bare `component_type` for a kind with
 * one component per environment. The same component gets the same key in every revision.
 */
export function proposalChangeKey(componentType: string, name?: string): string {
	return name === undefined || name === "" ? componentType : `${componentType}:${name}`;
}

/**
 * The payload field that names a component, for the types that are not named by `name`. A source
 * repository is identified by its URL: keyed by `name` it had none, so two repositories shared the key
 * `source_repo` and a decision on one landed on both.
 */
const NAME_FIELD: Readonly<Record<string, string>> = { source_repo: "repo_url" };

/** The payload field that names a component of `componentType`: `name`, or a source repository's URL. */
export function proposalNameField(componentType: string): string {
	return NAME_FIELD[componentType] ?? "name";
}

/**
 * Reads a key back into its parts. The component type ends at the FIRST colon, so a name may hold
 * one. Returns null for a key with no component type.
 */
export function parseProposalChangeKey(key: string): { componentType: string; name?: string } | null {
	const at = key.indexOf(":");
	if (at === -1) return key === "" ? null : { componentType: key };
	const componentType = key.slice(0, at);
	const name = key.slice(at + 1);
	if (componentType === "") return null;
	return name === "" ? { componentType } : { componentType, name };
}

/** One design-file action per change op; the type requires all three. */
const DESIGN_FILE_ACTION_FOR_OP: Record<ProposalChangeOp, DesignFileEditAction> = {
	CREATE: "create",
	UPDATE: "update",
	DELETE: "remove",
};

/**
 * The design-file action a proposed change stands for. A `DELETE` becomes `remove`: the entry is
 * taken out of the file. By the file's own reading rule that deletes nothing — a component the file
 * stops mentioning is left running — so destroying one is never something a proposal can reach.
 */
export function designFileActionForOp(op: ProposalChangeOp): DesignFileEditAction {
	return DESIGN_FILE_ACTION_FOR_OP[op];
}

// ── Reading a proposal ────────────────────────────────────────────────────────────────────

/**
 * A proposal as a reader sees it. The three states are the three things the canvas can say:
 * the scan is still running, it failed, or here is the changeset.
 *
 * `pending_scans` counts the scans not yet finished. `failure` is a sentence for the person, and
 * a failed proposal can be retried or set aside — never silently treated as an empty one.
 */
export type ProposalView =
	| { state: "scanning"; proposal_id: string; origin: ProposalOrigin; pending_scans: number }
	| { state: "failed"; proposal_id: string; origin: ProposalOrigin; failure: string }
	| { state: "ready"; proposal_id: string; origin: ProposalOrigin; changeset: ProposalChangeset };

/**
 * Reads one proposal by id. A proposal the caller may not see is `null`, the same as one that does
 * not exist. Reading never runs a scan and never calls a model.
 */
export type ReadProposal = (proposalId: string) => Promise<ProposalView | null>;

/**
 * Reads the proposal attached to a project and still open on it, or `null` when there is none.
 * The same visibility rule as {@link ReadProposal}.
 */
export type ReadProjectProposal = (projectId: string) => Promise<ProposalView | null>;

// ── Deciding ──────────────────────────────────────────────────────────────────────────────

/** What every decision names: the proposal, the revision the person was looking at, the change. */
const decisionTarget = {
	proposal_id: z.uuid(),
	revision: z.number().int().nonnegative(),
	key: z.string().min(1),
};

/**
 * A decision on one proposed change, as it arrives from a person.
 *
 * `accepted` stages the change as proposed; `edited` stages it with `payload` in place of the
 * proposed one; `rejected` records the rejection; `pending` takes a decision back.
 */
export const decideProposalChangeSchema = z.discriminatedUnion("decision", [
	z.object({ ...decisionTarget, decision: z.literal("accepted") }),
	z.object({
		...decisionTarget,
		decision: z.literal("edited"),
		payload: z.record(z.string(), z.unknown()),
	}),
	z.object({ ...decisionTarget, decision: z.literal("rejected") }),
	z.object({ ...decisionTarget, decision: z.literal("pending") }),
]);

/** See {@link decideProposalChangeSchema}. */
export type DecideProposalChangeInput = z.infer<typeof decideProposalChangeSchema>;

/** One decision inside a batch: the change's key and what was decided, without the proposal target. */
const batchDecisionSchema = z.discriminatedUnion("decision", [
	z.object({ key: decisionTarget.key, decision: z.literal("accepted") }),
	z.object({ key: decisionTarget.key, decision: z.literal("edited"), payload: z.record(z.string(), z.unknown()) }),
	z.object({ key: decisionTarget.key, decision: z.literal("rejected") }),
	z.object({ key: decisionTarget.key, decision: z.literal("pending") }),
]);

/** The most decisions one batch may carry: far above any proposal a scan produces. */
const MAX_BATCH_DECISIONS = 200;

/**
 * Several decisions on one proposal, taken together at ONE revision: all of them are recorded and the
 * revision rises once, or none is and the call is refused for the first change that could not be
 * decided. The canvas's "Accept all" and the Discard that takes those back are each one of these, so
 * one action on the board is one write and one revision; a later CLI or agent decides through the same
 * call. A key may appear once.
 */
export const decideProposalChangesSchema = z
	.object({
		proposal_id: decisionTarget.proposal_id,
		revision: decisionTarget.revision,
		decisions: z.array(batchDecisionSchema).min(1).max(MAX_BATCH_DECISIONS),
	})
	.refine((input) => new Set(input.decisions.map((d) => d.key)).size === input.decisions.length, {
		message: "a change may be decided once per call",
		path: ["decisions"],
	});

/** See {@link decideProposalChangesSchema}. */
export type DecideProposalChangesInput = z.infer<typeof decideProposalChangesSchema>;

/**
 * Why a decision, or a new placement, was not taken. Nothing is staged and nothing is changed in
 * any of these cases.
 *
 *   - `not_found`         — no such proposal, or not one the caller may see.
 *   - `not_ready`         — the proposal has no changeset yet (still scanning, or failed).
 *   - `stale_revision`    — the changeset has moved on from the revision named; read it again.
 *   - `unknown_change`    — the changeset has no change with that key.
 *   - `invalid_payload`   — an edited payload is not a valid configuration for that component.
 *   - `base_moved`        — the design the changes were computed against has since changed.
 *   - `unusable_identity` — the cloud account named is not one the caller may place a project on.
 */
export const PROPOSAL_REFUSAL_REASONS = [
	"not_found",
	"not_ready",
	"stale_revision",
	"unknown_change",
	"invalid_payload",
	"base_moved",
	"unusable_identity",
] as const;

/** One of {@link PROPOSAL_REFUSAL_REASONS}. */
export type ProposalRefusalReason = (typeof PROPOSAL_REFUSAL_REASONS)[number];

/** The changeset after a call that changed it, or the reason it was left as it was. */
export type ProposalChangeResult =
	| { ok: true; changeset: ProposalChangeset }
	| {
			ok: false;
			reason: ProposalRefusalReason;
			/** The change the refusal is about, for `unknown_change` and `invalid_payload`. */
			key?: string;
	  };

/** Takes one decision on one change and returns the changeset at its new revision. */
export type DecideProposalChange = (input: DecideProposalChangeInput) => Promise<ProposalChangeResult>;

/** Takes several decisions at once (see {@link decideProposalChangesSchema}). */
export type DecideProposalChanges = (input: DecideProposalChangesInput) => Promise<ProposalChangeResult>;

/**
 * Sets a proposal aside: it is closed and no longer open on its project, so the board stops drawing it
 * and a later scan starts a fresh one. This is the board's "Continue without it" for a failed scan and
 * "Set the proposal aside" for one whose base moved. Decisions already taken stay recorded on the row.
 */
export const setProposalAsideSchema = z.object({ proposal_id: z.uuid() });

/** See {@link setProposalAsideSchema}. */
export type SetProposalAsideInput = z.infer<typeof setProposalAsideSchema>;

/** Closed, or why it was not: `not_found` for a proposal the caller may not see or that is already closed. */
export type SetProposalAsideResult = { ok: true } | { ok: false; reason: "not_found" };

/** A cloud account and region to materialise a proposal for, as it arrives from a person. */
export const placeProposalSchema = z.object({
	proposal_id: z.uuid(),
	revision: z.number().int().nonnegative(),
	identity_id: z.uuid(),
	region: z.string().min(1),
});

/** See {@link placeProposalSchema}. */
export type PlaceProposalInput = z.infer<typeof placeProposalSchema>;

/**
 * Materialises a proposal for a placement and returns the changeset at its new revision. Decisions
 * already taken are carried over by key. It prices the changes again; it does not scan again and
 * does not call a model.
 */
export type PlaceProposal = (input: PlaceProposalInput) => Promise<ProposalChangeResult>;

// ── The create flow (GIT-A2) ──────────────────────────────────────────────────────────────

/**
 * The most scans one proposal is read from. Not a product limit — the Hobby plan's daily scan limit
 * is the only one — but a bound on what one request may name.
 */
export const MAX_PROPOSAL_SCANS = 100;

/** The scan jobs one proposal is made from: at least one, each named once. */
export const proposalScanJobIdsSchema = z
	.array(z.uuid())
	.min(1)
	.max(MAX_PROPOSAL_SCANS)
	.refine((ids) => new Set(ids).size === ids.length, { message: "a scan may be named once" });

/**
 * Attaches the proposal for a set of scans to a project the caller has just created. The scans may
 * still be running: the proposal is attached in whatever state it is in, and a reader of the project
 * finishes it once they are done (`ReadProjectProposal`). It is placed where the project itself runs
 * (its cloud account and region): a ready proposal at once, a scanning one when it is ready. Attaching
 * again is idempotent: the same scans on the same project answer the proposal already there.
 */
export const attachScanProposalSchema = z.object({
	project_id: z.uuid(),
	scan_job_ids: proposalScanJobIdsSchema,
});

/** See {@link attachScanProposalSchema}. */
export type AttachScanProposalInput = z.infer<typeof attachScanProposalSchema>;

/**
 * The proposal now open on the project, or `not_found`: a scan the caller may not see, or a proposal
 * already attached to a project.
 */
export type AttachScanProposalResult =
	| {
			ok: true;
			proposal_id: string;
			/** `not_placed`: the project's cloud account is not one the reader can use, so the proposal stayed where it was made. */
			placement: "placed" | "not_placed";
	  }
	/** `not_new`: the project is not one this person has just created from these scans; nothing was attached. */
	| { ok: false; reason: "not_found" | "not_new" };

/**
 * How a project lands: `attached` with the proposal it was made from — its scans' (`scan_job_ids`
 * names them) or its description's (`scan_job_ids` empty) — `unattached` (just created by this
 * person, nothing attached yet), or `not_new` (anything else: say nothing about a create).
 */
export type ProjectLanding =
	| { state: "attached"; proposal_id: string; scan_job_ids: string[] }
	| { state: "unattached" }
	| { state: "not_new" };

/**
 * Attaches a described proposal (Describe it, origin `agent`) to a project the caller has just
 * created, by the proposal's id: only the caller's own, unattached, open proposal of that origin. A
 * scan proposal is attached by its scans ({@link attachScanProposalSchema}), never by id, so this
 * cannot reach around the scan path's own checks. It is placed where the project runs, as a scan
 * proposal is: the project's own account and region, never a place the request names.
 */
export const attachDescribedProposalSchema = z.object({
	project_id: z.uuid(),
	proposal_id: z.uuid(),
});

/** See {@link attachDescribedProposalSchema}. */
export type AttachDescribedProposalInput = z.infer<typeof attachDescribedProposalSchema>;

/**
 * The described proposal now open on the project; `expired` (it is gone — swept, or replaced by a
 * newer Fill in — or too old to attach: the person fills in again); `not_found` (it exists but is not
 * the caller's own unattached described proposal); or `not_new` (the project is not one the caller
 * has just created, or it already holds another proposal: nothing was attached).
 */
export type AttachDescribedProposalResult =
	| {
			ok: true;
			proposal_id: string;
			/** `not_placed`: the project's cloud account is not one the reader can use, so the proposal stayed where it was made. */
			placement: "placed" | "not_placed";
	  }
	| { ok: false; reason: "expired" | "not_found" | "not_new" };

/**
 * Whether the caller's described proposal can still be attached, asked by the create screen BEFORE it
 * makes the project, so an expired one is said in place and nothing is created without it.
 */
export const checkDescribedProposalSchema = z.object({ proposal_id: z.uuid() });

/** See {@link checkDescribedProposalSchema}. */
export type CheckDescribedProposalInput = z.infer<typeof checkDescribedProposalSchema>;

/** `ok`, or `expired`: gone, not the caller's own unattached one, or past the check window. */
export type CheckDescribedProposalResult = { ok: true } | { ok: false; reason: "expired" };

/**
 * What a proposal would cost on one cloud account and region, asked WITHOUT placing it there: the
 * create screen prices every account it offers, and only the one chosen is ever placed.
 */
export const priceProposalSchema = z.object({
	proposal_id: z.uuid(),
	identity_id: z.uuid(),
	region: z.string().min(1),
});

/** See {@link priceProposalSchema}. */
export type PriceProposalInput = z.infer<typeof priceProposalSchema>;

/**
 * A proposal's monthly total on a placement. `monthly` is null when no change could be priced;
 * `basis` is `fallback` when any change was priced on the built-in table rather than live prices.
 * `changes` are the proposal's changes as that placement would shape and price them (its rejected
 * ones left out), so a table can say each component's shape and price on the cloud it is priced
 * on. Nothing is stored: the proposal keeps its own placement.
 */
export type ProposalPriceResult =
	| {
			ok: true;
			placement: ProposalPlacement;
			monthly: number | null;
			basis: ProposalCost["basis"] | null;
			changes: ProposalChange[];
	  }
	| { ok: false; reason: Extract<ProposalRefusalReason, "not_found" | "not_ready" | "unusable_identity"> };
