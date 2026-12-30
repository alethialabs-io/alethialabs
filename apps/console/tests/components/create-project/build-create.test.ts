// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6843: what each starting point sends and which seed the canvas opens with, and where a server
// refusal is shown. A new project starts with production alone; a template needs no account; the
// refusal goes to the field the screen can show is at fault, never to the name by default.
// #6873 (GIT-A2): an import inlines nothing — it is an empty project with its scans' proposal to attach.
// Describe it does the same with the proposal its Fill in stored.

import { describe, expect, it, vi } from "vitest";
import {
	FORM_REFUSAL_KEY,
	PRODUCTION_ONLY,
	buildCreate,
	refusalFields,
} from "@/components/create-project/build-create";
import type { CreateProjectOutput } from "@/components/create-project/create-project.wizard";
import { DEFAULT_INSTANCE_TYPE } from "@/lib/cloud-providers";
import { serialiseCanvasSeed } from "@/lib/projects/canvas-handoff";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const JOB = "00000000-0000-4000-8000-0000000000aa";
const JOB_WEB = "00000000-0000-4000-8000-0000000000bb";

/** Form values for `source`, on Hetzner, with an account unless told otherwise. */
function values(source: CreateProjectOutput["source"], identityId = ACCOUNT): CreateProjectOutput {
	return {
		source,
		name: "shop",
		provider: "hetzner",
		identityId,
		region: "nbg1",
		repos: [],
		attemptId: "0f8fad5b-d9cb-469f-a165-70867728950e",
		description: "",
		proposalId: "",
	};
}

describe("buildCreate", () => {
	it("starts every project with production alone", () => {
		expect(PRODUCTION_ONLY.map((env) => [env.name, env.is_default])).toEqual([["production", true]]);
		for (const source of ["standard", "blank", "byo-helm"] as const) {
			expect(buildCreate(values(source)).input.project.environments).toEqual(PRODUCTION_ONLY);
		}
	});

	it("a template on a cloud with an account sends that cloud's cluster preset and a template seed", () => {
		const plan = buildCreate(values("ai"));
		expect(plan.input.project.cloud_identity_id).toBe(ACCOUNT);
		expect(plan.input.project.region).toBe("nbg1");
		expect(plan.input.cluster.instance_types).toEqual([DEFAULT_INSTANCE_TYPE.hetzner]);
		expect(plan.seed).toEqual({ kind: "template", templateId: "ai", provider: "hetzner" });
		// The seed is one the contract accepts, so the hand-off link can be built.
		expect(serialiseCanvasSeed(plan.seed, ["aws", "gcp", "azure", "hetzner"])).toBe("v1.template.ai.hetzner");
	});

	it("a template with no account creates an empty project and still seeds the template", () => {
		const plan = buildCreate(values("standard", ""));
		expect(plan.input.project.cloud_identity_id).toBeNull();
		expect(plan.input.cluster.instance_types).toEqual([]);
		expect(plan.seed).toEqual({ kind: "template", templateId: "standard", provider: "hetzner" });
	});

	it("blank and the two BYO starting points are empty projects with their own seeds", () => {
		expect(buildCreate(values("blank", "")).seed).toEqual({ kind: "blank" });
		expect(buildCreate(values("byo-helm", "")).seed).toEqual({ kind: "byo", attach: "chart" });
		expect(buildCreate(values("byo-iac", "")).seed).toEqual({ kind: "byo", attach: "iac" });
	});

	it("an import is an empty project on the chosen account, with every row's scan to attach", () => {
		const repos = [
			{ repoUrl: "https://github.com/acme/api", ref: "main", scanJobId: JOB },
			{ repoUrl: "https://github.com/acme/web", ref: "", scanJobId: JOB_WEB },
		];
		const plan = buildCreate({ ...values("import"), repos });
		expect(plan.input.project.project_name).toBe("shop");
		expect(plan.input.project.cloud_identity_id).toBe(ACCOUNT);
		expect(plan.input.project.environments).toEqual(PRODUCTION_ONLY);
		expect(plan.input.cluster.instance_types).toEqual([]);
		expect(plan.attach).toEqual({ kind: "scans", scanJobIds: [JOB, JOB_WEB], identityId: ACCOUNT, region: "nbg1" });
		// What the canvas opens with if the attach fails; a proposal seed replaces it once attached.
		expect(plan.seed).toEqual({ kind: "blank" });
	});

	it("an import with no account is still created, unplaced: the proposal is attached unpriced", () => {
		const plan = buildCreate({ ...values("import", ""), repos: [{ repoUrl: "", ref: "", scanJobId: JOB }] });
		expect(plan.input.project.cloud_identity_id).toBeNull();
		expect(plan.attach).toEqual({ kind: "scans", scanJobIds: [JOB], identityId: null, region: "nbg1" });
	});

	it("a description is an empty project on the chosen account, with the proposal Fill in stored to attach", () => {
		const PROPOSAL = "22222222-2222-4222-8222-222222222222";
		const plan = buildCreate({ ...values("describe"), description: "An API with Postgres", proposalId: PROPOSAL });
		expect(plan.input.project.cloud_identity_id).toBe(ACCOUNT);
		expect(plan.input.cluster.instance_types).toEqual([]);
		expect(plan.attach).toEqual({ kind: "proposal", proposalId: PROPOSAL, identityId: ACCOUNT, region: "nbg1" });
		expect(plan.seed).toEqual({ kind: "blank" });
		expect(buildCreate({ ...values("describe", ""), proposalId: PROPOSAL }).attach).toMatchObject({ identityId: null });
	});

	it("attaches nothing for any other starting point", () => {
		for (const source of ["standard", "ai", "custom", "blank", "byo-helm", "byo-iac"] as const) {
			expect(buildCreate(values(source)).attach).toBeNull();
		}
	});
});

describe("refusalFields", () => {
	it("puts a refusal on the name when the name breaks the schema's rule, without asking the server", async () => {
		const isNameTaken = vi.fn(async () => false);
		expect(await refusalFields({ message: "no", name: "!!!", identitySent: true, isNameTaken })).toEqual({
			name: ["no"],
		});
		expect(isNameTaken).not.toHaveBeenCalled();
	});

	it("puts it on the name when the org holds the name", async () => {
		expect(
			await refusalFields({ message: "taken", name: "shop", identitySent: true, isNameTaken: async () => true }),
		).toEqual({ name: ["taken"] });
	});

	it("puts it on the cloud account when an account was sent and the name is free", async () => {
		expect(
			await refusalFields({ message: "account", name: "shop", identitySent: true, isNameTaken: async () => false }),
		).toEqual({ identityId: ["account"] });
	});

	it("puts it on the name when no account was sent: nothing else on the screen is checked", async () => {
		expect(
			await refusalFields({ message: "x", name: "shop", identitySent: false, isNameTaken: async () => null }),
		).toEqual({ name: ["x"] });
	});

	it("does not read a failed name check as a free name: the refusal goes above the button", async () => {
		expect(
			await refusalFields({ message: "x", name: "shop", identitySent: true, isNameTaken: async () => null }),
		).toEqual({ [FORM_REFUSAL_KEY]: ["x"] });
	});
});
