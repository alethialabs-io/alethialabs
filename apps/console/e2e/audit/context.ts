// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Turning a MANIFEST ROUTE into a URL the browser can visit.
//
// The manifest is a set of Next.js route patterns (`/[org]/[project]/jobs`). The audit visits real
// pages, so every parameter has to resolve to a real row. Two rules govern how:
//
//  1. **The empty org is the subject, and it stays empty for as long as it can.** T5 ("the empty
//     state renders through `EmptyState`") can only be answered against an org with nothing in it —
//     that is why `pnpm env:up --empty` exists. So every route that needs nothing but `[org]` is
//     audited FIRST, against the untouched org, and only then are the few rows that `[project]` and
//     `[id]` require written. `routes.spec.ts` declares the two passes in that order and the
//     `audit` project sets `fullyParallel: false`, which is what makes the order real rather than
//     hoped-for.
//  2. **A parameter is never faked.** A route visited with an id that does not exist renders a
//     not-found, and a not-found is not the page — R1/R3/R4/R5 would all be measured against the
//     wrong DOM and would report PASS for a page nobody looked at.
//
// Seeding reuses `e2e/helpers/seed.ts` and `e2e/helpers/db.ts` (owner-role SQL, RLS bypassed, every
// row carrying both user_id and org_id) rather than re-implementing either.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { db, orgIdBySlug } from "../helpers/db";
import { seedAccessChangeRequest, seedApprovalRequest, seedJob, seedProject, type Owner } from "../helpers/seed";
import { seedSupportContact } from "../helpers/support-contact";
import type { RouteParam, RouteRecord } from "./manifest";

export interface AuditContext {
	orgSlug: string;
	owner: Owner;
	/** Written by `seedRouteFixtures`; absent until the empty-org pass is done. */
	projectSlug?: string;
	jobId?: string;
	supportCaseId?: string;
	/** A waiting deploy approval, for `/[org]/~/approvals/[id]`. */
	approvalId?: string;
	/** A waiting access change request, for `/[org]/~/approvals/changes/[id]`. */
	accessChangeId?: string;
	/** A cluster under management, for `/[org]/~/clusters/[cluster]`. */
	clusterId?: string;
}

/**
 * The org the signed-in persona lands in.
 *
 * `/dashboard` is the app's own "where do I belong" redirect, so this asks the product rather than
 * reconstructing the answer from a slugified name — which is how the hero fixture once resolved
 * `accept-terms` as an org slug.
 */
export async function resolveOrgSlug(page: Page): Promise<string> {
	await page.goto("/dashboard");
	await page.waitForURL(
		(url) =>
			/^\/[^/]+$/.test(url.pathname) &&
			!/^\/(signup|onboarding|login|accept-terms|dashboard|invites|start|cli)$/.test(url.pathname),
		{ timeout: 60_000 },
	);
	const slug = new URL(page.url()).pathname.replace(/^\//, "");
	if (!slug) throw new Error(`could not resolve an org slug from ${page.url()}`);
	return slug;
}

/** The owner scope (org id + a user id in it) the seeders need, looked up from the slug. */
export async function resolveOwner(orgSlug: string): Promise<Owner> {
	const orgId = await orgIdBySlug(orgSlug);
	if (!orgId) throw new Error(`no organization row for slug "${orgSlug}" — is this the right database?`);
	// SNAKE_CASE, not the schema's camelCase keys. `lib/db/schema/organizations.ts` declares
	// `organizationId` / `userId` because that is what Better Auth's adapter expects, and the drizzle
	// instance's `casing: "snake_case"` maps them to `organization_id` / `user_id` in Postgres. Raw
	// SQL talks to the COLUMNS. (`e2e/helpers/db.ts:pendingInvitationId` still quotes the camelCase
	// names and therefore cannot run at all — flagged, but out of this unit's scope to fix.)
	const rows = await db()<{ user_id: string }[]>`
		select user_id from member
		where organization_id = ${orgId} and role in ('owner', 'admin')
		order by created_at asc limit 1`;
	const userId = rows[0]?.user_id;
	if (!userId) throw new Error(`organization ${orgId} has no owner/admin member row`);
	return { userId, orgId };
}

/**
 * Writes the MINIMUM the parameterised routes need: one project (with its environment), one job,
 * one support case, one waiting approval (with the plan it approves) and one waiting access change.
 * Nothing else — every extra row is a page that can no longer answer T5.
 *
 * The cluster record (`/[org]/~/clusters/[cluster]`) needs a cluster under management
 * (`managedClusterPredicate`: its environment has a `last_deployed_at`). It gets one on a SECOND
 * environment that carries no job. Stamping the default environment instead was measured to change
 * the jobs pages (release gate run 52861525666, R11): that environment holds the seeded successful
 * DEPLOY job, and the probe scheduler (`lib/probes/dispatch.ts`) enqueues a PROBE_CLUSTER for any
 * environment with both. With no DEPLOY job behind it, the second environment is selected by none of
 * the probe scheduler, the drift scheduler or the reaper, so nothing runs against it. It is a row
 * every environment list shows, so the Evidence page's visual baselines were re-rendered with it
 * (from release gate run 52870067546).
 */
export async function seedRouteFixtures(ctx: AuditContext): Promise<void> {
	const project = await seedProject(ctx.owner, { name: `Audit ${Date.now()}` });
	const job = await seedJob(ctx.owner, { projectId: project.projectId, envId: project.envId });
	const sql = db();
	const [clusterEnv] = await sql<{ id: string }[]>`
		insert into project_environments ${sql({
			project_id: project.projectId,
			user_id: ctx.owner.userId,
			org_id: ctx.owner.orgId,
			name: "staging",
			stage: "staging",
			status: "DRAFT",
			is_default: false,
			region: "eu-central-1",
			last_deployed_at: new Date(),
		})}
		returning id`;
	const [cluster] = await sql<{ id: string }[]>`
		insert into project_cluster ${sql({
			project_id: project.projectId,
			environment_id: clusterEnv.id,
			region: "eu-central-1",
			status: "PENDING",
		})}
		returning id`;
	const [supportCase] = await sql<{ id: string }[]>`
		insert into support_cases ${sql({
			user_id: ctx.owner.userId,
			org_id: ctx.owner.orgId,
			type: "technical",
			category: "other",
			severity: "normal",
			status: "open",
			subject: "UI audit fixture case",
			context: sql.json({}),
			contact: sql.json(seedSupportContact()),
		})}
		returning id`;
	await sql`
		insert into support_messages ${sql({
			case_id: supportCase.id,
			author_type: "customer",
			author_id: ctx.owner.userId,
			body: "Opened by the console UI audit so the case detail route has a page to render.",
		})}`;
	// Settings · General shows the org's description; a sign-up org has none, so its visual baseline
	// would be the empty placeholder rather than the page as people use it (settings General freeze,
	// 2026-12-31). The description lives in the org's metadata JSON (lib/org/settings.ts); merged so
	// whatever else sign-up wrote there stays.
	await sql`
		update organization
		set metadata = (coalesce(nullif(metadata, ''), '{}')::jsonb
			|| jsonb_build_object('description', ${"Payments, storefront and data platform."}::text))::text
		where id = ${ctx.owner.orgId}`;
	await seedServiceTokens(ctx.owner, { projectId: project.projectId, stagingEnvId: clusterEnv.id });
	const approval = await seedApprovalRequest(ctx.owner, { projectId: project.projectId, envId: project.envId });
	const accessChange = await seedAccessChangeRequest(ctx.owner);
	ctx.projectSlug = project.slug;
	ctx.jobId = job.id;
	ctx.supportCaseId = supportCase.id;
	ctx.approvalId = approval.id;
	ctx.accessChangeId = accessChange.id;
	ctx.clusterId = cluster?.id;
}

/**
 * The Service tokens page's rows, so its R11 baselines draw the real table and its row menu rather
 * than the first-run empty state. That empty state is still measured: by T5 in `routes.spec.ts`'s
 * empty-org pass, which runs before this seeding.
 *
 * Every value a shot prints is FIXED so two runs render the same pixels: the names, the prefixes,
 * expiry dates on fixed calendar days, and no `last_used_at` (it would print "Never" either way, and
 * a moving "5 min ago" is masked anyway). The project name ("Audit <millis>") is masked by the shot's
 * own rules. Each `token_hash` is of fresh random bytes nobody keeps, so no client can ever present
 * any of these tokens. The prefixes are display strings only, and the hash is the only thing a
 * bearer is looked up by. The active tokens are limited to this run's project, and the one that
 * deploys without approval does so only to its STAGING environment, which carries no job.
 */
async function seedServiceTokens(owner: Owner, scope: { projectId: string; stagingEnvId: string }): Promise<void> {
	const sql = db();
	const rows: {
		name: string;
		prefix: string;
		scopes: string[];
		projects: "all" | "run";
		autoApprove: boolean;
		expiresAt: Date | null;
		revoked: boolean;
	}[] = [
		{ name: "ci-deploy", prefix: "alethia_sat_3f9a1c07", scopes: ["read", "plan", "apply"], projects: "run", autoApprove: true, expiresAt: new Date("2030-03-28T00:00:00Z"), revoked: false }, // gitleaks:allow — a display prefix, not a credential
		{ name: "claude-code", prefix: "alethia_sat_b21e44d9", scopes: ["read", "design", "plan"], projects: "all", autoApprove: false, expiresAt: new Date("2030-03-30T00:00:00Z"), revoked: false }, // gitleaks:allow — a display prefix, not a credential
		{ name: "data-nightly", prefix: "alethia_sat_e8a2f630", scopes: ["read", "plan"], projects: "run", autoApprove: false, expiresAt: new Date("2026-01-20T00:00:00Z"), revoked: false }, // gitleaks:allow — a display prefix, not a credential
		{ name: "old-jenkins", prefix: "alethia_sat_41f9b3aa", scopes: ["read", "plan", "apply"], projects: "all", autoApprove: false, expiresAt: null, revoked: true }, // gitleaks:allow — a display prefix, not a credential
	];
	for (const row of rows) {
		const [inserted] = await sql<{ id: string }[]>`
			insert into cli_service_tokens ${sql({
				organization_id: owner.orgId,
				name: row.name,
				token_hash: createHash("sha256").update(randomBytes(32)).digest("hex"),
				token_prefix: row.prefix,
				created_by: owner.userId,
				expires_at: row.expiresAt,
				revoked_at: row.revoked ? new Date() : null,
			})}
			returning id`;
		// The arrays in their own statement, so each carries an explicit cast.
		await sql`update cli_service_tokens set scopes = string_to_array(${row.scopes.join(",")}, ',')::agent_scope[] where id = ${inserted.id}`;
		if (row.projects === "run") {
			await sql`update cli_service_tokens set project_ids = array[${scope.projectId}::uuid] where id = ${inserted.id}`;
		}
		if (row.autoApprove) {
			await sql`update cli_service_tokens set auto_approve_environment_ids = array[${scope.stagingEnvId}::uuid] where id = ${inserted.id}`;
		}
	}
}

/**
 * Where the seeded ids are kept so a WORKER RESTART cannot lose them.
 *
 * Measured (2026-09-01): a single test timing out makes Playwright discard the worker and start the
 * next test in a fresh one. `beforeAll` runs again there, but the seeding STEP does not — it has
 * already reported — so `ctx.projectSlug` came back undefined and every `[project]` route in pass 2
 * raised "cannot materialise". The ids live in a file for that reason, and the file is keyed on the
 * org slug so a leftover from a PREVIOUS run (a different org, different rows) can never be picked
 * up as this run's fixture.
 */
const CONTEXT_FILE = path.resolve(process.cwd(), "e2e/.auth/audit-context.json");

/** Persist the seeded ids for whichever worker runs next. */
export function saveContext(ctx: AuditContext): void {
	mkdirSync(path.dirname(CONTEXT_FILE), { recursive: true });
	writeFileSync(
		CONTEXT_FILE,
		`${JSON.stringify(
			{
				orgSlug: ctx.orgSlug,
				projectSlug: ctx.projectSlug,
				jobId: ctx.jobId,
				supportCaseId: ctx.supportCaseId,
				approvalId: ctx.approvalId,
				accessChangeId: ctx.accessChangeId,
				clusterId: ctx.clusterId,
			},
			null,
			2,
		)}\n`,
	);
}

/** Restore the seeded ids IF they belong to this run's org. Silent when there is nothing to restore. */
export function restoreContext(ctx: AuditContext): void {
	if (!existsSync(CONTEXT_FILE)) return;
	const saved: unknown = JSON.parse(readFileSync(CONTEXT_FILE, "utf8"));
	if (typeof saved !== "object" || saved === null) return;
	if (!("orgSlug" in saved) || saved.orgSlug !== ctx.orgSlug) return;
	if ("projectSlug" in saved && typeof saved.projectSlug === "string") ctx.projectSlug = saved.projectSlug;
	if ("jobId" in saved && typeof saved.jobId === "string") ctx.jobId = saved.jobId;
	if ("supportCaseId" in saved && typeof saved.supportCaseId === "string") ctx.supportCaseId = saved.supportCaseId;
	if ("approvalId" in saved && typeof saved.approvalId === "string") ctx.approvalId = saved.approvalId;
	if ("accessChangeId" in saved && typeof saved.accessChangeId === "string") ctx.accessChangeId = saved.accessChangeId;
	if ("clusterId" in saved && typeof saved.clusterId === "string") ctx.clusterId = saved.clusterId;
}

/**
 * Parameters this audit knows how to resolve.
 *
 * Takes the whole `RouteParam`, not just its name: the zero-segment form is legal for the OPTIONAL
 * catch-all `[[...rest]]` and for nothing else. Keyed on the name alone, a REQUIRED `[...rest]`
 * resolved to "" too — and Next answers that with a not-found, which is exactly the outcome this
 * module's header says must never happen, made worse by being silent where every other unresolvable
 * parameter raises.
 */
function valueFor(param: RouteParam, route: string, ctx: AuditContext): string | null {
	if (param.name === "org") return ctx.orgSlug;
	if (param.name === "project") return ctx.projectSlug ?? null;
	if (param.name === "cluster") return ctx.clusterId ?? null;
	if (param.catchAll && param.optional) return "";
	if (param.name === "id") {
		if (route.startsWith("/[org]/~/jobs/")) return ctx.jobId ?? null;
		if (route.startsWith("/[org]/~/support/cases/")) return ctx.supportCaseId ?? null;
		if (route.startsWith("/[org]/~/approvals/changes/")) return ctx.accessChangeId ?? null;
		if (route.startsWith("/[org]/~/approvals/")) return ctx.approvalId ?? null;
		return null;
	}
	return null;
}

/** True when the route needs nothing but `[org]` — the pass that runs against the untouched org. */
export function needsOnlyOrg(route: RouteRecord): boolean {
	return route.params.every((p) => p.name === "org" || (p.optional && p.catchAll));
}

/**
 * The concrete path for a route, or a raise naming the parameter that could not be resolved.
 *
 * It RAISES rather than returning null: a route the audit quietly declined to visit and a route
 * that scored zero are the same thing in a report, and this whole wave exists because that
 * ambiguity is unacceptable.
 */
export function materialize(route: RouteRecord, ctx: AuditContext): string {
	let path = route.route;
	for (const p of route.params) {
		const value = valueFor(p, route.route, ctx);
		if (value === null) {
			throw new Error(
				`cannot materialise ${route.route}: no value for "${p.segment}". Every manifest route ` +
					`must be visitable — teach e2e/audit/context.ts how to resolve it (and seed whatever ` +
					`row it needs) rather than skipping the route.`,
			);
		}
		path = path.replace(p.segment, value);
	}
	// The optional catch-all contributes an empty segment; collapse the `//` it leaves behind.
	return path.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1");
}
