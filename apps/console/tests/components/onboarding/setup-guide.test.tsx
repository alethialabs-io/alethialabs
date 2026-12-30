// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The setup guide's seven steps and the Clusters empty state's stage (design signed off
// 2026-12-26), both derived from the one server read `workspace.setupGuide`. Every step ticks off
// from a server fact, never a click; an in-progress or failed state changes its own step's sentence,
// button and command and never adds a step. Every command shown is a real `alethia` command.

import { describe, expect, it } from "vitest";
import type { GettingStartedState } from "@/app/server/actions/onboarding";
import { useTranslations as translatorFor } from "next-intl";
import {
	clustersStage,
	commandClouds,
	currentStep,
	getSetupSteps as stepsWith,
	type SetupStep,
	shellWord,
	stateForProject,
} from "@/components/onboarding/setup-steps";
import type { ProjectFirstRun } from "@/lib/onboarding/first-run";
import { formatRelative } from "@repo/format";

/** The steps in English: tests/setup.ts makes the translator the real English catalogue's. */
const t = translatorFor("onboarding.setupGuide");

/** A fixed clock for the "started … ago" sentence. */
const NOW = new Date("2026-12-26T12:00:00Z");

/** `getSetupSteps` with the English translator and the fixed clock. */
function getSetupSteps(state: GettingStartedState | null, picked: Parameters<typeof stepsWith>[3] = null) {
	return stepsWith("acme", state, t, picked, (at) => formatRelative(at, NOW));
}

/** A project that has never been previewed or deployed. */
const BOUTIQUE: ProjectFirstRun = {
	project: { id: "p1", slug: "boutique", name: "boutique" },
	provider: "aws",
	environments: [
		{ id: "e-staging", name: "staging", region: "eu-west-1" },
		{ id: "e-prod", name: "prod", region: "eu-west-1" },
	],
	preview: { state: "none", jobId: null, environmentId: null, environmentName: null, creates: null, totalMonthly: null, currency: null },
	deploy: { state: "none", jobId: null, environmentName: null, at: null },
};

/** An organization that has done nothing yet, on a plan that can invite. */
const FRESH: GettingStartedState = {
	hasCloud: false,
	cloud: "none",
	cloudAccount: null,
	offeredClouds: ["aws", "gcp", "azure", "alibaba", "digitalocean", "hetzner"],
	hasProject: false,
	hasPreviewed: false,
	hasProvisioned: false,
	focus: null,
	git: "none",
	terminal: false,
	canInvite: true,
	memberCount: 1,
	pendingInvites: 0,
	pendingInviteEmail: null,
	viewer: { orgName: "Acme", role: "Owner", may: { connectCloud: true, connectGit: true, invite: true } },
};

/** FRESH with a verified AWS account and the boutique project. */
const WITH_PROJECT: GettingStartedState = {
	...FRESH,
	hasCloud: true,
	cloud: "verified",
	cloudAccount: { provider: "aws", accountId: "123456789012" },
	hasProject: true,
	focus: BOUTIQUE,
};

/** The step with this key, or a failure naming the keys there are. */
function step(steps: SetupStep[], key: SetupStep["key"]): SetupStep {
	const found = steps.find((s) => s.key === key);
	if (!found) throw new Error(`no "${key}" step among ${steps.map((s) => s.key).join(", ")}`);
	return found;
}

/** The href of a step's link action. */
function href(s: SetupStep): string {
	if (s.action.kind !== "link") throw new Error(`${s.key} has no link`);
	return s.action.href;
}

describe("getSetupSteps — the seven steps", () => {
	it("has no steps until the organization's state has loaded", () => {
		expect(getSetupSteps(null)).toEqual([]);
	});

	it("is seven steps on a plan that can invite — four core, three for later — and six on one that cannot", () => {
		const steps = getSetupSteps(FRESH);
		expect(steps.map((s) => [s.key, s.group])).toEqual([
			["cloud", "core"],
			["project", "core"],
			["preview", "core"],
			["deploy", "core"],
			["git", "later"],
			["terminal", "later"],
			["invite", "later"],
		]);
		expect(getSetupSteps({ ...FRESH, canInvite: false }).map((s) => s.key)).not.toContain("invite");
	});

	it("ticks each step from its server fact", () => {
		const all: GettingStartedState = {
			...WITH_PROJECT,
			hasPreviewed: true,
			hasProvisioned: true,
			git: "active",
			terminal: true,
			memberCount: 2,
		};
		expect(getSetupSteps(all).every((s) => s.done)).toBe(true);
		expect(currentStep(getSetupSteps(all))).toBeNull();
		expect(getSetupSteps(FRESH).filter((s) => s.done)).toEqual([]);
		expect(currentStep(getSetupSteps(FRESH))?.key).toBe("cloud");
		expect(currentStep(getSetupSteps(WITH_PROJECT))?.key).toBe("preview");
	});

	it("a cloud being checked is the cloud step in progress, naming the account — not a new step", () => {
		const steps = getSetupSteps({ ...FRESH, cloud: "verifying", cloudAccount: { provider: "aws", accountId: "123456789012" } });
		const cloud = step(steps, "cloud");
		expect(cloud.done).toBe(false);
		expect(cloud.phase).toBe("running");
		expect(cloud.description).toBe("Checking access to AWS account 123456789012. This updates by itself when the check finishes.");
		expect(cloud.action).toEqual({ kind: "link", label: "Open Connectors", href: "/acme/~/connectors?type=cloud", emphasis: "secondary" });
		expect(cloud.command).toBe("alethia connector aws");
		expect(steps).toHaveLength(7);
	});

	it("the connect command names the picked cloud, only among those offered here AND connectable from the CLI", () => {
		expect(commandClouds(FRESH)).toEqual(["aws", "gcp", "azure", "alibaba", "hetzner"]);
		expect(step(getSetupSteps(FRESH), "cloud").command).toBe("alethia connector aws");
		expect(step(getSetupSteps(FRESH, "hetzner"), "cloud").command).toBe("alethia connector hetzner");
		// DigitalOcean has no `alethia connector` subcommand, so it is never put in a command.
		expect(step(getSetupSteps(FRESH, "digitalocean"), "cloud").command).toBe("alethia connector aws");
		expect(step(getSetupSteps({ ...FRESH, offeredClouds: ["digitalocean"] }), "cloud").command).toBe("alethia connector list");
	});

	it("links each step to where it is taken", () => {
		const steps = getSetupSteps(WITH_PROJECT);
		expect(href(step(steps, "cloud"))).toBe("/acme/~/connectors?type=cloud");
		expect(href(step(steps, "project"))).toBe("/acme/~/new");
		expect(href(step(steps, "preview"))).toBe("/acme/boutique/architecture");
		expect(href(step(steps, "deploy"))).toBe("/acme/boutique/architecture?environment_id=e-staging");
		expect(href(step(steps, "git"))).toBe("/acme/~/connectors?type=git");
		expect(step(steps, "terminal").action).toEqual({ kind: "install-cli", label: "Install the CLI" });
		expect(href(step(steps, "invite"))).toBe("/acme/~/settings/members");
	});

	it("every command is a real alethia command with nothing to fill in", () => {
		const steps = getSetupSteps(WITH_PROJECT);
		expect(steps.map((s) => s.command)).toEqual([
			"alethia connector aws",
			"alethia project create",
			"alethia project preview --project boutique",
			"alethia project deploy --project boutique --latest-plan",
			"alethia repo list",
			"alethia agent setup",
			"alethia members add",
		]);
		for (const s of steps) expect(s.command).not.toMatch(/[<>]/);
	});

	it("a project name the shell would split is quoted as one word", () => {
		expect(shellWord("boutique")).toBe("boutique");
		expect(shellWord("my shop")).toBe("'my shop'");
		expect(shellWord("it's")).toBe(`'it'\\''s'`);
		const steps = getSetupSteps({ ...WITH_PROJECT, focus: { ...BOUTIQUE, project: { ...BOUTIQUE.project, name: "my shop" } } });
		expect(step(steps, "preview").command).toBe("alethia project preview --project 'my shop'");
	});

	it("a running preview links to its job and follows its log", () => {
		const focus = { ...BOUTIQUE, preview: { ...BOUTIQUE.preview, state: "running" as const, jobId: "job-plan" } };
		const preview = step(getSetupSteps({ ...WITH_PROJECT, focus }), "preview");
		expect(preview.phase).toBe("running");
		expect(preview.action).toMatchObject({ href: "/acme/~/jobs/job-plan", emphasis: "secondary" });
		expect(preview.command).toBe("alethia jobs logs --latest --follow");
	});

	it("the deploy step says what the preview found — only what the plan really stated", () => {
		const done = (over: Partial<ProjectFirstRun["preview"]>): GettingStartedState => ({
			...WITH_PROJECT,
			hasPreviewed: true,
			focus: {
				...BOUTIQUE,
				preview: { ...BOUTIQUE.preview, state: "done", environmentId: "e-staging", environmentName: "staging", ...over },
			},
		});
		const tail = "Deploying builds it in your cloud account.";
		expect(step(getSetupSteps(done({ creates: 23, totalMonthly: 212, currency: "EUR" })), "deploy").description).toBe(
			`The preview of staging adds 23 resources, estimated at €212.00/mo. ${tail}`,
		);
		expect(step(getSetupSteps(done({ creates: 1 })), "deploy").description).toBe(`The preview of staging adds 1 resource. ${tail}`);
		expect(step(getSetupSteps(done({ totalMonthly: 40, currency: "USD" })), "deploy").description).toBe(
			`The preview of staging is estimated at $40.00/mo. ${tail}`,
		);
		// Neither stated: no figure is invented.
		const bare = step(getSetupSteps(done({})), "deploy").description;
		expect(bare).toBe(`staging has a preview ready. ${tail}`);
		expect(bare).not.toMatch(/\d/);
	});

	it("a running deploy opens its job and follows its log; a failed one opens the job with its log", () => {
		const running = step(
			getSetupSteps({
				...WITH_PROJECT,
				hasPreviewed: true,
				focus: { ...BOUTIQUE, deploy: { state: "running", jobId: "job-deploy", environmentName: "staging", at: "2026-12-26T11:54:00Z" } },
			}),
			"deploy",
		);
		expect(running.phase).toBe("running");
		expect(running.description).toBe("Deploying boutique / staging, started 6 min ago. Your cluster is listed once it succeeds.");
		expect(running.action).toMatchObject({ label: "Open job", href: "/acme/~/jobs/job-deploy", emphasis: "secondary" });
		expect(running.command).toBe("alethia jobs logs --latest --follow");

		const failed = step(
			getSetupSteps({
				...WITH_PROJECT,
				hasPreviewed: true,
				focus: { ...BOUTIQUE, deploy: { state: "failed", jobId: "job-deploy", environmentName: "staging", at: "2026-12-26T11:58:00Z" } },
			}),
			"deploy",
		);
		expect(failed.phase).toBe("failed");
		expect(failed.action).toMatchObject({ label: "Open job", emphasis: "primary" });
		expect(failed.command).toBe("alethia jobs logs --latest");
	});

	it("a GitHub install waiting for an owner and a pending invitation are their steps in progress", () => {
		const steps = getSetupSteps({ ...FRESH, git: "pending", pendingInvites: 1 });
		expect(step(steps, "git")).toMatchObject({ done: false, phase: "running", description: "Waiting for a GitHub owner to approve the installation." });
		expect(step(steps, "invite")).toMatchObject({ done: false, phase: "running" });
	});

	it("a pending invitation names the address it waits on, and says when there are others (D5)", () => {
		const one = getSetupSteps({ ...FRESH, pendingInvites: 1, pendingInviteEmail: "mei@acme.example" });
		expect(step(one, "invite").description).toBe("Invitation sent to mei@acme.example.");
		const two = getSetupSteps({ ...FRESH, pendingInvites: 2, pendingInviteEmail: "mei@acme.example" });
		expect(step(two, "invite").description).toBe("Invitations sent to mei@acme.example and others.");
		// The address is withheld from a viewer who may not invite; the step then says so generically.
		const unnamed = getSetupSteps({ ...FRESH, pendingInvites: 1, pendingInviteEmail: null });
		expect(step(unnamed, "invite").description).toBe("An invitation is waiting to be accepted.");
	});

	describe("a step the viewer's role cannot do says so in place of its button (Δ1)", () => {
		const MEMBER: GettingStartedState = {
			...WITH_PROJECT,
			viewer: { orgName: "Acme Cloud", role: "Viewer", may: { connectCloud: false, connectGit: false, invite: false } },
		};

		it("blocks connect a repository and invite, in the consent screen's words", () => {
			const steps = getSetupSteps(MEMBER);
			expect(step(steps, "git")).toMatchObject({
				roleCannot: true,
				description: "Your role in Acme Cloud (Viewer) can't connect repositories. An owner or admin can.",
			});
			expect(step(steps, "invite")).toMatchObject({
				roleCannot: true,
				description: "Your role in Acme Cloud (Viewer) can't invite people. An owner or admin can.",
			});
		});

		it("blocks connecting a cloud only while there is none to look at", () => {
			const none = step(getSetupSteps({ ...MEMBER, cloud: "none", cloudAccount: null, hasCloud: false }), "cloud");
			expect(none).toMatchObject({
				roleCannot: true,
				description: "Your role in Acme Cloud (Viewer) can't connect cloud accounts. An owner or admin can.",
			});
			// A check someone else started is something this viewer can watch, so it is not blocked.
			const checking = step(
				getSetupSteps({ ...MEMBER, cloud: "verifying", cloudAccount: { provider: "aws", accountId: null }, hasCloud: false }),
				"cloud",
			);
			expect(checking.roleCannot).toBe(false);
		});

		it("still counts a blocked step: whether it is done is an org fact", () => {
			const steps = getSetupSteps(MEMBER);
			expect(steps).toHaveLength(7);
			expect(currentStep(steps)?.key).toBe("preview");
		});

		it("blocks nothing for an owner", () => {
			expect(getSetupSteps(WITH_PROJECT).filter((s) => s.roleCannot)).toEqual([]);
		});
	});

	it("names no cloud in its fixed copy: which clouds are offered is the server's answer", () => {
		const copy = getSetupSteps(FRESH)
			.map((s) => `${s.title} ${s.description}`)
			.join(" ");
		const named = ["AWS", "GCP", "Azure", "Alibaba", "Hetzner", "DigitalOcean", "Civo"].filter((cloud) => copy.includes(cloud));
		expect(named).toEqual([]);
	});
});

describe("clustersStage — the Clusters empty state's stage", () => {
	const previewDone = { ...BOUTIQUE.preview, state: "done" as const };
	const cases: [string, GettingStartedState, ReturnType<typeof clustersStage>][] = [
		["no cloud", FRESH, "no-cloud"],
		["a cloud a check is running on", { ...FRESH, cloud: "verifying" }, "cloud-verifying"],
		["a cloud, no project", { ...FRESH, cloud: "verified", hasCloud: true }, "no-project"],
		["a project never previewed", WITH_PROJECT, "never-previewed"],
		["a preview running", { ...WITH_PROJECT, focus: { ...BOUTIQUE, preview: { ...BOUTIQUE.preview, state: "running", jobId: "j" } } }, "previewing"],
		["a preview ready", { ...WITH_PROJECT, focus: { ...BOUTIQUE, preview: previewDone } }, "preview-ready"],
		[
			"a first deploy running",
			{ ...WITH_PROJECT, focus: { ...BOUTIQUE, preview: previewDone, deploy: { state: "running", jobId: "j", environmentName: "staging", at: null } } },
			"deploying",
		],
		[
			"a first deploy failed",
			{ ...WITH_PROJECT, focus: { ...BOUTIQUE, preview: previewDone, deploy: { state: "failed", jobId: "j", environmentName: "staging", at: null } } },
			"deploy-failed",
		],
	];
	for (const [name, state, stage] of cases) {
		it(`${name} → ${stage}`, () => {
			expect(clustersStage(state, state.focus)).toBe(stage);
		});
	}

	it("a project the viewer cannot see names no project, and still asks for a preview", () => {
		expect(clustersStage(WITH_PROJECT, null)).toBe("never-previewed");
	});

	it("a project's own page reads THAT project's preview and deploy", () => {
		const other = { ...BOUTIQUE, project: { id: "p2", slug: "ledger", name: "ledger" }, preview: previewDone };
		const scoped = stateForProject({ ...WITH_PROJECT, hasPreviewed: false }, other);
		expect(scoped.focus?.project.slug).toBe("ledger");
		expect(scoped.hasPreviewed).toBe(true);
		expect(clustersStage(scoped, scoped.focus)).toBe("preview-ready");
		expect(stateForProject(WITH_PROJECT, null)).toBe(WITH_PROJECT);
	});
});
