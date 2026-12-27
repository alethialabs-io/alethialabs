// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { seedAlerts } from "@/lib/seed/builders";
import { PROJECTS } from "@/lib/seed/catalog";
import { makeIds } from "@/lib/seed/ids";

/** A database that records what each insert wrote. */
function recordingDb() {
	const rows: Record<string, unknown>[] = [];
	const db = {
		insert: () => ({
			values: (v: Record<string, unknown>) => {
				rows.push(v);
				return { onConflictDoNothing: async () => undefined };
			},
		}),
	};
	return { db, rows };
}

describe("the demo seed's alerts", () => {
	it("opens drift on data-platform production and carries one resolved deploy failure", async () => {
		const { db, rows } = recordingDb();
		const id = makeIds("demo-test");
		const ctx = { db, ownerId: "o", orgId: "org-1", ownerEmail: "a@b.io", slug: "demo-test", id, now: new Date("2026-12-27T12:00:00Z") };
		const seeded = PROJECTS.map((p) => ({
			project: p,
			projectId: id(`project:${p.key}`),
			envs: p.environments.map((env) => ({ env, envId: id(`env:${p.key}/${env.stage}`) })),
		}));
		// The recording db stands in for drizzle's: only insert().values().onConflictDoNothing() is read.
		await seedAlerts({ ...ctx, db: db as never }, seeded);

		expect(rows).toHaveLength(2);
		const [open, resolved] = rows;
		expect(open).toMatchObject({ org_id: "org-1", signal: "system.project.drift", status: "open", environment_id: id("env:data-platform/production") });
		expect(resolved).toMatchObject({ signal: "system.deploy.failed", status: "resolved", resolved_reason: "auto" });
		expect(resolved.resolved_at).toBeInstanceOf(Date);
		expect(rows.every((r) => r.rule_key === "demo:seed")).toBe(true);
	});

	it("skips an alert whose environment the seed did not create", async () => {
		const { db, rows } = recordingDb();
		const ctx = { db, ownerId: "o", orgId: "org-1", ownerEmail: "a@b.io", slug: "s", id: makeIds("s"), now: new Date() };
		await seedAlerts({ ...ctx, db: db as never }, []);
		expect(rows).toHaveLength(0);
	});
});
