// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The release row of the approvals table (lib/approvals/policy.ts `releaseRequirement`, #6927),
// written out from the founder's ruling of 2026-12-04 independently of the code: a person's own
// session — the console's or their CLI login — releases with no approval; work done for an agent
// (an agent credential, or a CLI request marked as made for one) and a service token wait for a
// person; nothing is ever automatic. Every credential kind is enumerated, so a new one cannot fall
// through untested.

import { describe, expect, it } from "vitest";
import { applyRequirement, type Requirement } from "@/lib/approvals/policy";
import { CREDENTIAL_KINDS, type CredentialKind } from "@/lib/authz/types";
import type { EnvironmentStage } from "@/lib/db/schema/enums";

const STAGES: readonly EnvironmentStage[] = ["development", "staging", "production"];
const NONE: Requirement = { kind: "none" };
const APPROVAL: Requirement = { kind: "approval" };

/** The ruling, cell by cell, with agent access on and agents allowed on production. */
const RULING: Record<CredentialKind, Requirement> = {
	session: NONE,
	cli_session: NONE,
	agent_oauth: APPROVAL,
	agent_in_app: APPROVAL,
	service_token: APPROVAL,
};

/** The release requirement for one credential, stage and set of toggles. */
function ask(
	credential: CredentialKind,
	stage: EnvironmentStage,
	opts: { agentAccessEnabled?: boolean; agentsMayNotApplyToProduction?: boolean; onBehalfOfAgent?: boolean; tokenAuto?: boolean } = {},
): Requirement {
	return applyRequirement({
		credential,
		operation: "release",
		stage,
		policy: {
			agentAccessEnabled: opts.agentAccessEnabled ?? true,
			agentsMayNotApplyToProduction: opts.agentsMayNotApplyToProduction ?? false,
		},
		tokenAutoApprovesEnvironment: opts.tokenAuto ?? false,
		onBehalfOfAgent: opts.onBehalfOfAgent,
	});
}

describe("the release row", () => {
	it("names every credential kind", () => {
		expect(Object.keys(RULING).sort()).toEqual([...CREDENTIAL_KINDS].sort());
	});

	it.each(CREDENTIAL_KINDS.flatMap((credential) => STAGES.map((stage) => ({ credential, stage }))))(
		"$credential on $stage answers the ruling",
		({ credential, stage }) => {
			expect(ask(credential, stage)).toEqual(RULING[credential]);
		},
	);

	it("a person's CLI login releases directly, unlike its deploy and destroy", () => {
		for (const stage of STAGES) {
			expect(ask("cli_session", stage)).toEqual(NONE);
			expect(applyRequirement({ ...releaseInput("cli_session", stage), operation: "destroy" })).toEqual(APPROVAL);
		}
	});

	it("a request marked as made for an agent waits for a person, under a person's session or CLI login", () => {
		for (const stage of STAGES) {
			expect(ask("cli_session", stage, { onBehalfOfAgent: true })).toEqual(APPROVAL);
			expect(ask("session", stage, { onBehalfOfAgent: true })).toEqual(APPROVAL);
		}
	});

	it("a service token's release is never automatic, even for an environment it deploys automatically", () => {
		for (const stage of STAGES) expect(ask("service_token", stage, { tokenAuto: true })).toEqual(APPROVAL);
	});

	it("the kill switch refuses an agent's release; it never refuses a person's", () => {
		expect(ask("agent_oauth", "development", { agentAccessEnabled: false })).toEqual({
			kind: "refused",
			reason: "agent_access_disabled",
		});
		expect(ask("cli_session", "development", { agentAccessEnabled: false, onBehalfOfAgent: true })).toEqual({
			kind: "refused",
			reason: "agent_access_disabled",
		});
		expect(ask("cli_session", "development", { agentAccessEnabled: false })).toEqual(NONE);
	});

	it("'no agents on production' refuses an agent's release of production, and only of production", () => {
		const off = { agentsMayNotApplyToProduction: true };
		expect(ask("agent_in_app", "production", off)).toEqual({ kind: "refused", reason: "agents_not_on_production" });
		expect(ask("cli_session", "production", { ...off, onBehalfOfAgent: true })).toEqual({
			kind: "refused",
			reason: "agents_not_on_production",
		});
		expect(ask("agent_in_app", "staging", off)).toEqual(APPROVAL);
		expect(ask("cli_session", "production", off)).toEqual(NONE);
	});
});

/** The input `ask` builds, for an operation other than release. */
function releaseInput(credential: CredentialKind, stage: EnvironmentStage) {
	return {
		credential,
		operation: "release" as const,
		stage,
		policy: { agentAccessEnabled: true, agentsMayNotApplyToProduction: false },
		tokenAutoApprovesEnvironment: false,
	};
}

// A project delete (#8877) is answered by the same row, founder ruling 2026-12-05 ("same rules as
// release"): every credential kind on every stage, written out from the RULING table above rather
// than from the code, and the two agent refusals.
describe("a project delete is answered by the release row", () => {
	/** The project-delete requirement for one credential and stage. */
	function askDelete(
		credential: CredentialKind,
		stage: EnvironmentStage,
		opts: { agentsMayNotApplyToProduction?: boolean; onBehalfOfAgent?: boolean; tokenAuto?: boolean } = {},
	): Requirement {
		return applyRequirement({
			...releaseInput(credential, stage),
			operation: "delete_project",
			policy: { agentAccessEnabled: true, agentsMayNotApplyToProduction: opts.agentsMayNotApplyToProduction ?? false },
			tokenAutoApprovesEnvironment: opts.tokenAuto ?? false,
			onBehalfOfAgent: opts.onBehalfOfAgent,
		});
	}

	it.each(CREDENTIAL_KINDS.flatMap((credential) => STAGES.map((stage) => ({ credential, stage }))))(
		"$credential on $stage answers the release ruling",
		({ credential, stage }) => {
			expect(askDelete(credential, stage)).toEqual(RULING[credential]);
		},
	);

	it("a CLI request marked as made for an agent waits; a service token never deletes on its own", () => {
		for (const stage of STAGES) {
			expect(askDelete("cli_session", stage, { onBehalfOfAgent: true })).toEqual(APPROVAL);
			expect(askDelete("service_token", stage, { tokenAuto: true })).toEqual(APPROVAL);
		}
	});

	it("'no agents on production' refuses an agent's delete of a production project, never a person's", () => {
		const off = { agentsMayNotApplyToProduction: true };
		expect(askDelete("agent_oauth", "production", off)).toEqual({ kind: "refused", reason: "agents_not_on_production" });
		expect(askDelete("cli_session", "production", off)).toEqual(NONE);
	});
});
