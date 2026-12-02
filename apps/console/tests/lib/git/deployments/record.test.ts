// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G12 (#6887): each apply of a git-managed project is ONE GitHub Deployment with a final status.
// PROCESSING creates it in progress, the end moves it; an apply never reported PROCESSING still gets
// one; a failed search creates none; anything but a synced git-managed DEPLOY records nothing.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import type { CreateDeploymentInput, DeploymentHost, DeploymentState } from "@/lib/git/deployments/github-deployments-host";
import {
	type DeploymentRecordDeps,
	githubEnvironmentName,
	recordGitHubDeployment,
	settleGitHubDeploymentById,
} from "@/lib/git/deployments/record";
import { type DeploymentTargetRow, deploymentTargetFrom } from "@/lib/git/deployments/store";
import { gitFailure, gitOk } from "@/lib/git/provider/git-provider";
import { testApp } from "../github-app/fake-github";

const REPO = { installationId: "99", repositoryId: "5", owner: "acme", name: "shop" };
const SHA = "c".repeat(40);
const JOB = { id: "job-1", job_type: "DEPLOY" as const, project_id: "p1", environment_id: "e1", org_id: "o1" };

/** A host that remembers the Deployments it made, by job id. */
function memoryHost(): DeploymentHost & { made: string[]; statuses: Array<{ id: string; state: string }> } {
	const byJob = new Map<string, string>();
	const made: string[] = [];
	const statuses: Array<{ id: string; state: string }> = [];
	return {
		made,
		statuses,
		findDeployment: vi.fn(async ({ jobId }: { jobId: string }) => gitOk(byJob.get(jobId) ?? null)),
		createDeployment: vi.fn(async (input: CreateDeploymentInput) => {
			const id = String(100 + made.length);
			byJob.set(input.jobId, id);
			made.push(input.sha);
			return gitOk(id);
		}),
		setDeploymentStatus: vi.fn(async ({ deploymentId, state }: { deploymentId: string; state: DeploymentState }) => {
			statuses.push({ id: deploymentId, state });
			return gitOk(null);
		}),
	};
}

/** Deps over `host` and a synced git-managed target. */
function deps(host: DeploymentHost | null, overrides: Partial<DeploymentRecordDeps> = {}): DeploymentRecordDeps {
	return {
		loadTarget: vi.fn(async () => ({
			repo: REPO,
			registrationId: null,
			sha: SHA,
			projectSlug: "shop",
			environmentName: "production",
			production: true,
		})),
		loadApp: vi.fn(async () => testApp()),
		host: vi.fn(async () => host),
		...overrides,
	};
}

describe("recordGitHubDeployment", () => {
	it("creates one Deployment at PROCESSING and moves it to success at the end", async () => {
		const host = memoryHost();
		const d = deps(host);
		expect(await recordGitHubDeployment(JOB, "PROCESSING", d)).toEqual({
			kind: "recorded",
			deploymentId: "100",
			state: "in_progress",
			created: true,
		});
		expect(await recordGitHubDeployment(JOB, "SUCCESS", d)).toEqual({
			kind: "recorded",
			deploymentId: "100",
			state: "success",
			created: false,
		});
		expect(host.made).toEqual([SHA]);
		expect(host.statuses).toEqual([
			{ id: "100", state: "in_progress" },
			{ id: "100", state: "success" },
		]);
		expect(host.createDeployment).toHaveBeenCalledWith(
			expect.objectContaining({ environment: "shop/production", production: true, jobId: "job-1" }),
		);
	});

	it.each([
		["FAILED", "failure"],
		["CANCELLED", "error"],
	] as const)("an apply never reported PROCESSING still ends with one Deployment (%s → %s)", async (status, state) => {
		const host = memoryHost();
		expect(await recordGitHubDeployment(JOB, status, deps(host))).toMatchObject({ kind: "recorded", state, created: true });
		expect(host.made).toHaveLength(1);
	});

	it("creates nothing when the search fails", async () => {
		const host = memoryHost();
		vi.mocked(host.findDeployment).mockResolvedValueOnce(gitFailure("unavailable", "down"));
		expect(await recordGitHubDeployment(JOB, "SUCCESS", deps(host))).toEqual({ kind: "failed", step: "find" });
		expect(host.createDeployment).not.toHaveBeenCalled();
	});

	it("ignores a job that is not a DEPLOY, or lacks a project, environment or org", async () => {
		const host = memoryHost();
		const d = deps(host);
		for (const job of [
			{ ...JOB, job_type: "PLAN" as const },
			{ ...JOB, environment_id: null },
			{ ...JOB, project_id: null },
			{ ...JOB, org_id: null },
		]) {
			expect(await recordGitHubDeployment(job, "SUCCESS", d)).toEqual({ kind: "ignored" });
		}
		expect(d.loadTarget).not.toHaveBeenCalled();
	});

	it("ignores a project with no target, and reports a missing App or token as unavailable", async () => {
		expect(await recordGitHubDeployment(JOB, "SUCCESS", deps(memoryHost(), { loadTarget: vi.fn(async () => null) }))).toEqual({
			kind: "ignored",
		});
		expect(await recordGitHubDeployment(JOB, "SUCCESS", deps(memoryHost(), { loadApp: vi.fn(async () => null) }))).toEqual({
			kind: "unavailable",
		});
		expect(await recordGitHubDeployment(JOB, "SUCCESS", deps(null))).toEqual({ kind: "unavailable" });
	});

	it("never throws", async () => {
		const d = deps(memoryHost(), { loadTarget: vi.fn(async () => Promise.reject(new Error("db down"))) });
		expect(await recordGitHubDeployment(JOB, "SUCCESS", d)).toEqual({ kind: "unavailable" });
	});
});

describe("settleGitHubDeploymentById — a DEPLOY that ended off the status route", () => {
	it("moves the Deployment the job already has to its final state", async () => {
		const host = memoryHost();
		const d = deps(host);
		await recordGitHubDeployment(JOB, "PROCESSING", d);
		const settled = await settleGitHubDeploymentById("job-1", "FAILED", { ...d, jobById: vi.fn(async () => JOB) });
		expect(settled).toEqual({ kind: "recorded", deploymentId: "100", state: "failure", created: false });
		expect(host.made).toHaveLength(1);
		expect(host.statuses.map((s) => s.state)).toEqual(["in_progress", "failure"]);
	});

	it("creates nothing for a job that never reported PROCESSING", async () => {
		const host = memoryHost();
		const settled = await settleGitHubDeploymentById("job-1", "CANCELLED", { ...deps(host), jobById: vi.fn(async () => JOB) });
		expect(settled).toEqual({ kind: "ignored" });
		expect(host.createDeployment).not.toHaveBeenCalled();
		expect(host.setDeploymentStatus).not.toHaveBeenCalled();
	});

	it("ignores a missing job and a job that is not a DEPLOY, and never throws", async () => {
		const host = memoryHost();
		expect(await settleGitHubDeploymentById("gone", "FAILED", { ...deps(host), jobById: vi.fn(async () => null) })).toEqual({ kind: "ignored" });
		const plan = { ...JOB, job_type: "PLAN" as const };
		expect(await settleGitHubDeploymentById("job-1", "FAILED", { ...deps(host), jobById: vi.fn(async () => plan) })).toEqual({ kind: "ignored" });
		const broken = { ...deps(host), jobById: vi.fn(async () => Promise.reject(new Error("db down"))) };
		expect(await settleGitHubDeploymentById("job-1", "FAILED", broken)).toEqual({ kind: "unavailable" });
	});
});

describe("githubEnvironmentName", () => {
	it("joins two slugs, and refuses anything GitHub would render", () => {
		expect(githubEnvironmentName("shop", "production")).toBe("shop/production");
		for (const [p, e] of [
			["shop", "a/b"],
			["", "dev"],
			["shop", "dev <b>"],
			["https://x", "dev"],
		]) {
			expect(githubEnvironmentName(p, e)).toBeNull();
		}
	});
});

describe("deploymentTargetFrom", () => {
	const row: DeploymentTargetRow = {
		managementMode: "git",
		projectOrgId: "o1",
		projectSlug: "shop",
		projectName: "Shop",
		lastSyncedSha: SHA,
		fullName: "acme/shop",
		providerRepoId: "5",
		removedAt: null,
		installationId: "99",
		registrationId: null,
		installationStatus: "active",
		installationOrgId: "o1",
		environmentName: "production",
		environmentStage: "production",
	};

	it("describes a synced git-managed project on an active installation", () => {
		expect(deploymentTargetFrom(row, "o1")).toEqual({
			repo: REPO,
			registrationId: null,
			sha: SHA,
			projectSlug: "shop",
			environmentName: "production",
			production: true,
		});
	});

	it.each([
		["a UI-managed project", { managementMode: "ui" as const }],
		["a project never synced", { lastSyncedSha: null }],
		["a removed repository", { removedAt: new Date() }],
		["a suspended installation", { installationStatus: "suspended" }],
		["an installation of another org", { installationOrgId: "o2" }],
		["a project of another org", { projectOrgId: "o2" }],
	])("records nothing for %s", (_label, change) => {
		expect(deploymentTargetFrom({ ...row, ...change }, "o1")).toBeNull();
	});
});
