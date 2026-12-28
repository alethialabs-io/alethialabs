// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GET /api/jobs?attention=true and ?status=drift — what `alethia jobs list --attention` and
// `--status drift` read. The attention list is the Jobs page's own "Needs attention" group
// (queryJobsAttention, lib/jobs/attention.ts), ranked, each row with its reason; drift is the page's
// own derived status. Both stay inside the caller's org.

import { randomUUID } from "node:crypto";
import { inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { describeIfDb } from "./db";

vi.mock("@/lib/authz/guard", () => ({
	authorizeCli: vi.fn(),
	ensureCliOrgAccess: vi.fn(),
}));
vi.mock("@/app/server/actions/projects", () => ({
	planProject: vi.fn(),
	provisionProject: vi.fn(),
	destroyProject: vi.fn(),
}));

import { GET } from "@/app/api/jobs/route";
import { authorizeCli } from "@/lib/authz/guard";
import { getServiceDb } from "@/lib/db";
import { jobs } from "@/lib/db/schema";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const USER = randomUUID();
const OTHER_USER = randomUUID();

const bodySchema = z.object({
	jobs: z.array(z.object({ id: z.string(), status: z.string(), job_type: z.string(), attention: z.string().optional() })),
	total: z.number(),
	page: z.object({ next_cursor: z.string().nullable() }),
});

const ids: Record<string, string> = {};

/** Inserts one job and records its id under `name`. */
async function seed(
	name: string,
	row: { orgId: string; userId: string; type: string; status: string; minutesAgo: number; drifted?: number },
): Promise<void> {
	const metadata = row.drifted === undefined ? sql`null` : sql`${JSON.stringify({ drift_posture: { drifted: row.drifted } })}::jsonb`;
	const inserted = await getServiceDb().execute(sql`
		insert into jobs (user_id, org_id, job_type, status, config_snapshot, execution_metadata, created_at, completed_at)
		values (${row.userId}::uuid, ${row.orgId}::uuid, ${row.type}::provision_job_type, ${row.status}::provision_job_status, '{}'::jsonb, ${metadata},
		        now() - (${row.minutesAgo} * interval '1 minute'),
		        case when ${row.status} in ('SUCCESS', 'FAILED') then now() - (${row.minutesAgo} * interval '1 minute') else null end)
		returning id
	`);
	const [first] = z.array(z.object({ id: z.uuid() })).parse(inserted);
	if (!first) throw new Error(`seeding ${name} inserted nothing`);
	ids[name] = first.id;
}

/** Points the stubbed guard at a session of `userId` in `orgId`. */
function actingAs(userId: string, orgId: string): void {
	vi.mocked(authorizeCli).mockResolvedValue({
		actor: { credential: "session", userId, orgId },
		credential: "session",
		orgScope: [orgId, userId],
	});
}

/** Drives the route and parses a 200 body. */
async function get(query: string) {
	const res = await GET(new Request(`http://console.test/api/jobs${query}`));
	const raw: unknown = await res.json();
	if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${JSON.stringify(raw)}`);
	return bodySchema.parse(raw);
}

describeIfDb("GET /api/jobs?attention and ?status=drift", () => {
	beforeAll(async () => {
		await seed("failed", { orgId: ORG, userId: USER, type: "DEPLOY", status: "FAILED", minutesAgo: 60 });
		await seed("stuck", { orgId: ORG, userId: USER, type: "PLAN", status: "QUEUED", minutesAgo: 10 });
		await seed("drift", { orgId: ORG, userId: USER, type: "DETECT_DRIFT", status: "SUCCESS", minutesAgo: 30, drifted: 3 });
		await seed("clean", { orgId: ORG, userId: USER, type: "DETECT_DRIFT", status: "SUCCESS", minutesAgo: 20, drifted: 0 });
		await seed("fine", { orgId: ORG, userId: USER, type: "PLAN", status: "SUCCESS", minutesAgo: 5 });
		await seed("fresh", { orgId: ORG, userId: USER, type: "PLAN", status: "QUEUED", minutesAgo: 0 });
		await seed("elsewhere", { orgId: OTHER_ORG, userId: OTHER_USER, type: "DEPLOY", status: "FAILED", minutesAgo: 60 });
	});

	afterAll(async () => {
		await getServiceDb().delete(jobs).where(inArray(jobs.org_id, [ORG, OTHER_ORG]));
	});

	it("lists only what needs attention, ranked, each with its reason, and nothing from another org", async () => {
		actingAs(USER, ORG);
		const body = await get("?attention=true");
		expect(body.jobs.map((j) => [j.id, j.attention])).toEqual([
			[ids.failed, "failed"],
			[ids.stuck, "queued"],
			[ids.drift, "drift"],
		]);
		expect(body.total).toBe(3);
		expect(body.page.next_cursor).toBeNull();
	});

	it("narrows the attention list to drift with ?status=drift", async () => {
		actingAs(USER, ORG);
		const body = await get("?attention&status=drift");
		expect(body.jobs.map((j) => j.id)).toEqual([ids.drift]);
	});

	it("lists the drift checks that found drift with ?status=drift, and not the clean one", async () => {
		actingAs(USER, ORG);
		const body = await get("?status=drift&limit=100");
		expect(body.jobs.map((j) => j.id)).toEqual([ids.drift]);
		expect(body.jobs.map((j) => j.attention)).toEqual([undefined]);
	});

	it("refuses attention with a paging position: it is one bounded list", async () => {
		actingAs(USER, ORG);
		const res = await GET(new Request("http://console.test/api/jobs?attention=true&offset=5"));
		expect(res.status).toBe(400);
		const bad = await GET(new Request("http://console.test/api/jobs?attention=maybe"));
		expect(bad.status).toBe(400);
	});
});
