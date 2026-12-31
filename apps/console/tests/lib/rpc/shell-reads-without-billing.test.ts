// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The four reads behind the console shell — the project list, the job feed, the support-case feed
// and the bell's approvals — answer on an instance with NO billing configured: no Stripe key, no
// BILLING_PROVIDER. That is every self-managed install, and it is also the sandbox's branch envs
// (hosted mode, no keys), where all four were seen answering 500 on every page load.
//
// The 500s were not billing (the shared box Postgres's cluster-wide app role; see the PR), but
// "billing unconfigured" was the suspect, and this pins the answer: nothing under `lib/billing` is
// mocked here, both deployment modes are run, and each read must succeed. Mocked boundary only: the
// actor resolver (`lib/authz/guard`), the PDP (`getPdp`), and the database, whose every query
// answers no rows — so what is exercised is the procedures' own code between those, which is where a
// billing-config throw would have to live.

import { createRouterClient } from "@orpc/server";
import type { Actor } from "@/lib/authz/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const ACTOR = vi.hoisted(
	(): Actor => ({
		credential: "session",
		userId: "user-1",
		orgId: "org-acme",
	}),
);

vi.mock("@/lib/authz/guard", () => ({
	authorize: vi.fn(async () => ACTOR),
	authorizeQuiet: vi.fn(async () => ACTOR),
	authorizeRead: vi.fn(async () => ACTOR),
	currentActor: vi.fn(async () => ACTOR),
}));

vi.mock("@/lib/authz", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/lib/authz")>();
	const pdp = {
		can: async () => ({ allowed: true }),
		enforce: async () => undefined,
		bulkCheck: async (_actor: unknown, checks: readonly unknown[]) => checks.map(() => ({ allowed: true })),
		listAccessible: async () => [],
	};
	return { ...original, getPdp: () => pdp };
});

/**
 * A query builder whose every call chains and whose every await answers no rows — `[]`, with a
 * `rows: []` for a raw `execute`. It stands in for both the RLS transaction and the service pool.
 */
function emptyQuery(): unknown {
	const rows = Object.assign([], { rows: [] });
	const node: () => unknown = () => emptyQuery();
	return new Proxy(node, {
		get: (_target, prop) => {
			if (prop === "then") return (resolve: (value: unknown) => unknown) => resolve(rows);
			return () => emptyQuery();
		},
		apply: () => emptyQuery(),
	});
}

vi.mock("@/lib/db", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/lib/db")>();
	const run = async (_scope: unknown, fn: (tx: unknown) => unknown) => fn(emptyQuery());
	return {
		...original,
		getServiceDb: () => emptyQuery(),
		withScope: run,
		withActorScope: run,
		withOwnerScope: run,
	};
});

import { router } from "@/lib/rpc/router";

/** Clears every variable that configures billing, so the instance sells nothing. */
function unconfigureBilling(): void {
	for (const name of [
		"STRIPE_SECRET_KEY",
		"STRIPE_WEBHOOK_SECRET",
		"STRIPE_PRICE_PRO",
		"NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
		"BILLING_PROVIDER",
		"PADDLE_API_KEY",
	]) {
		vi.stubEnv(name, "");
	}
}

beforeEach(() => {
	unconfigureBilling();
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe.each(["self-managed", "hosted"])("the shell's reads with billing unconfigured (%s)", (mode) => {
	beforeEach(() => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", mode);
	});

	/** The read router called in-process, for the actor the route handler would have resolved. */
	function client() {
		return createRouterClient(router, { context: { actor: ACTOR } });
	}

	it("workspace.projects answers", async () => {
		await expect(client().workspace.projects()).resolves.toHaveLength(0);
	});

	it("workspace.recentJobs answers", async () => {
		await expect(client().workspace.recentJobs()).resolves.toHaveLength(0);
	});

	it("workspace.supportCases answers", async () => {
		await expect(client().workspace.supportCases()).resolves.toHaveLength(0);
	});

	it("approvals.bell answers", async () => {
		await expect(client().approvals.bell()).resolves.toBeDefined();
	});
});
