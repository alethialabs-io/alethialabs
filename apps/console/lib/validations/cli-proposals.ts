// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for repository proposals (#8730): the JSON the `/api/cli/proposals` routes
// answer and `alethia proposal` decodes, and the bodies those routes validate.
//
// Kept in its own module, as the identity features keep theirs: `lib/validations/cli-contract.ts`
// re-exports it and spreads the two maps at the bottom into its own. A route imports its schemas from
// `@/lib/validations/cli-contract` (the OpenAPI drift test counts an answer as contracted only through
// that specifier). Import nothing at runtime from cli-contract.ts: it imports this module.

import { z } from "zod";
import { PROPOSAL_CHANGE_OPS, PROPOSAL_DECISIONS, PROPOSAL_ORIGINS } from "@/lib/proposals/contract";

/** Who took a change's decision: the person, and the program they acted through. */
const cliProposalDeciderWire = z.object({
	user_id: z.string(),
	credential: z.string(),
	client_id: z.string().nullable(),
	on_behalf_of_agent: z.boolean(),
	decided_at: z.string(),
});

/**
 * One proposed change, as `alethia proposal show` reads it. `payload` is the component's proposed
 * configuration; `reasons` counts the evidence for it and `verified_reasons` the part of it found in
 * the scanned files. `monthly_cost` is null while the proposal is not placed on a cloud account.
 */
export const cliProposalChangeWire = z.object({
	key: z.string(),
	op: z.enum(PROPOSAL_CHANGE_OPS),
	component_type: z.string(),
	decision: z.enum(PROPOSAL_DECISIONS),
	confidence: z.number(),
	monthly_cost: z.number().nullable(),
	cost_basis: z.enum(["live", "fallback"]).nullable(),
	reasons: z.number().int().nonnegative(),
	verified_reasons: z.number().int().nonnegative(),
	payload: z.record(z.string(), z.unknown()),
	decided_by: cliProposalDeciderWire.nullable(),
});

/** The cloud account and region a proposal is placed on. */
const cliProposalPlacementWire = z.object({
	identity_id: z.string(),
	provider: z.string(),
	region: z.string(),
});

/**
 * The proposal open on a project. `state` is `none` when the project has no open proposal, then
 * `scanning`, `failed` (with `failure`) or `ready` (with `revision` and `changes`). A decision names
 * the `revision` it was taken at.
 */
export const cliProposalResponse = z.object({
	project_id: z.string(),
	state: z.enum(["none", "scanning", "failed", "ready"]),
	proposal_id: z.string().nullable(),
	origin: z.enum(PROPOSAL_ORIGINS).nullable(),
	pending_scans: z.number().int().nonnegative().nullable(),
	failure: z.string().nullable(),
	revision: z.number().int().nonnegative().nullable(),
	placement: cliProposalPlacementWire.nullable(),
	changes: z.array(cliProposalChangeWire),
});

/**
 * What a decision came to: the proposal at its new `revision`, the environment its accepted changes
 * were staged in, and which keys this call `staged` and `unstaged`. Nothing is applied.
 */
export const cliProposalDecisionResponse = z.object({
	project_id: z.string(),
	proposal_id: z.string(),
	revision: z.number().int().nonnegative(),
	environment_id: z.string().nullable(),
	staged: z.array(z.string()),
	unstaged: z.array(z.string()),
	changes: z.array(cliProposalChangeWire),
});

/** One decision in a request: accept or reject a change, or accept it with edited settings. */
const cliProposalDecision = z.discriminatedUnion("decision", [
	z.object({ key: z.string().min(1), decision: z.literal("accepted") }),
	z.object({ key: z.string().min(1), decision: z.literal("rejected") }),
	z.object({ key: z.string().min(1), decision: z.literal("edited"), payload: z.record(z.string(), z.unknown()) }),
]);

/**
 * The body of `POST /api/cli/proposals/decisions`: the project (name or id), the revision the
 * decisions were taken at, and the decisions, all recorded or none. `environment` names where the
 * accepted changes are staged (name, stage or id); the project's default when left out.
 */
export const cliProposalDecisionRequest = z.object({
	project: z.string().min(1),
	revision: z.number().int().nonnegative(),
	decisions: z.array(cliProposalDecision).min(1).max(200),
	environment: z.string().min(1).optional(),
});

/** The body of `POST /api/cli/proposals/placement`: price the proposal on another account and region. */
export const cliProposalPlacementRequest = z.object({
	project: z.string().min(1),
	revision: z.number().int().nonnegative(),
	identity_id: z.uuid(),
	region: z.string().min(1),
});

/** This unit's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const proposalsCliContract = {
	ProposalResponse: cliProposalResponse,
	ProposalDecisionResponse: cliProposalDecisionResponse,
} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const proposalsCliFixtures: Record<keyof typeof proposalsCliContract, string> = {
	ProposalResponse: "proposal.json",
	ProposalDecisionResponse: "proposal_decision.json",
};
