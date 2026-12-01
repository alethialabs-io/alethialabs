// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G12 (#6887): the GitHub calls behind a Deployment, against an in-test fake of the REST boundary.
// The token asks for `deployments: write` and nothing that reaches contents; a Deployment is created on
// the commit with no auto-merge and no required contexts; it is found again by the job id in its
// payload, never by its commit.

import { describe, expect, it } from "vitest";
import { mintPullRequestLoopToken } from "@/lib/git/github-app/app-client";
import {
	deploymentHostFor,
	deploymentJobId,
	githubDeploymentHost,
} from "@/lib/git/deployments/github-deployments-host";
import { fakeGitHub, testApp } from "../github-app/fake-github";

const REPO = { installationId: "99", repositoryId: "5", owner: "acme", name: "shop" };
const SHA = "c".repeat(40);
const JOB = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const API = "https://api.github.com";
const EXPIRES = "2026-12-01T13:00:00Z";

describe("the deploy token", () => {
	it("asks for deployments write and metadata read on one repository, nothing else", async () => {
		const gh = fakeGitHub({
			"POST /app/installations/99/access_tokens": {
				status: 201,
				body: {
					token: "ghs_d",
					expires_at: EXPIRES,
					permissions: { deployments: "write", metadata: "read" },
					repositories: [{ id: 5 }],
				},
			},
		});
		const res = await mintPullRequestLoopToken(testApp(), { installationId: "99", repositoryId: "5", access: "deploy" }, gh.fetch);
		expect(res.ok).toBe(true);
		expect(gh.requests[0]?.body).toEqual({ repository_ids: [5], permissions: { deployments: "write", metadata: "read" } });
	});

	it("refuses a deploy token that also carries contents", async () => {
		const gh = fakeGitHub({
			"POST /app/installations/99/access_tokens": {
				status: 201,
				body: {
					token: "ghs_wide",
					expires_at: EXPIRES,
					permissions: { deployments: "write", contents: "read" },
					repositories: [{ id: 5 }],
				},
			},
		});
		expect(await deploymentHostFor(testApp(), REPO, gh.fetch)).toBeNull();
	});
});

describe("githubDeploymentHost", () => {
	it("creates a Deployment on the commit, without auto-merge or required contexts", async () => {
		const gh = fakeGitHub({ "POST /repos/acme/shop/deployments": { status: 201, body: { id: 41, payload: {} } } });
		const host = githubDeploymentHost(API, "tok", gh.fetch);
		const res = await host.createDeployment({
			repo: REPO,
			sha: SHA,
			environment: "shop/production",
			jobId: JOB,
			production: true,
			description: "Apply by Alethia",
		});
		expect(res).toEqual({ ok: true, value: "41" });
		expect(gh.requests[0]?.body).toEqual({
			ref: SHA,
			environment: "shop/production",
			description: "Apply by Alethia",
			payload: { alethia_job_id: JOB },
			auto_merge: false,
			required_contexts: [],
			production_environment: true,
			transient_environment: false,
		});
		expect(gh.requests[0]?.authorization).toBe("Bearer tok");
	});

	it("refuses a ref that is not a full commit id without a request", async () => {
		const gh = fakeGitHub({});
		const host = githubDeploymentHost(API, "tok", gh.fetch);
		const res = await host.createDeployment({
			repo: REPO,
			sha: "main",
			environment: "shop/dev",
			jobId: JOB,
			production: false,
			description: "x",
		});
		expect(res.ok).toBe(false);
		expect(gh.requests).toHaveLength(0);
	});

	it("finds the job's Deployment by its payload among the environment's", async () => {
		const gh = fakeGitHub({
			"GET /repos/acme/shop/deployments": {
				body: [
					{ id: 7, payload: { alethia_job_id: "another" } },
					{ id: 8, payload: "" },
					{ id: 9, payload: { alethia_job_id: JOB } },
				],
			},
		});
		const host = githubDeploymentHost(API, "tok", gh.fetch);
		expect(await host.findDeployment({ repo: REPO, environment: "shop/dev", jobId: JOB })).toEqual({ ok: true, value: "9" });
		expect(await host.findDeployment({ repo: REPO, environment: "shop/dev", jobId: "none" })).toEqual({ ok: true, value: null });
		expect(gh.requests[0]?.url.searchParams.get("environment")).toBe("shop/dev");
	});

	it("posts a status, marking earlier Deployments inactive only on success", async () => {
		const gh = fakeGitHub({ "POST /repos/acme/shop/deployments/41/statuses": { status: 201, body: { id: 1 } } });
		const host = githubDeploymentHost(API, "tok", gh.fetch);
		await host.setDeploymentStatus({ repo: REPO, deploymentId: "41", state: "success", description: "done" });
		await host.setDeploymentStatus({ repo: REPO, deploymentId: "41", state: "failure", description: "failed" });
		expect(gh.requests.map((r) => r.body)).toEqual([
			{ state: "success", description: "done", auto_inactive: true },
			{ state: "failure", description: "failed" },
		]);
		const before = gh.requests.length;
		const bad = await host.setDeploymentStatus({ repo: REPO, deploymentId: "../1", state: "error", description: "x" });
		expect(bad.ok).toBe(false);
		expect(gh.requests.length).toBe(before);
	});
});

describe("deploymentJobId", () => {
	it("reads only a string job id from an object payload", () => {
		expect(deploymentJobId({ alethia_job_id: JOB })).toBe(JOB);
		for (const p of [null, "", 1, {}, { alethia_job_id: 5 }]) expect(deploymentJobId(p)).toBeNull();
	});
});
