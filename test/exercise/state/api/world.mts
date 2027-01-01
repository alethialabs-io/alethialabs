// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// ONE WORLD OF THE API TIER (PX-L5e, #9427): an organization, its people, a service token, a runner
// and one environment to drive — seeded into the ephemeral console's database with the product's own
// seed builders, then driven ONLY over HTTP, except for the two things no HTTP route offers.
//
// WHAT GOES OVER HTTP. Every user action is the CLI's wire (`POST /api/jobs`, `POST /api/approvals`,
// `POST /api/cli/jobs/:id/cancel`) authenticated with an org service token, exactly as `alethia` sends
// it. Every runner action is the runner's wire (`/api/runners/heartbeat`, `/api/jobs/claim`,
// `/api/jobs/:id/status`) with the runner's id and token. The console's read for I6 is the console's
// own read router (`/{org}/~/rpc/environments/overview`) under a signed-in session cookie.
//
// WHAT DOES NOT, AND WHY.
//   * A person's approval decision. The console decides it in a server action, which nothing outside
//     Next.js can call, so this file does what apps/console/scripts/cli-demo-approval.mts does: signs
//     the owner in (a real `session` row) and calls `decideApproval`, the engine that action calls,
//     inside `withApprovalRecord`. Every rule the engine holds still applies.
//   * A runner's death. A killed runner is a heartbeat that stops; recovery acts only after
//     `runner_liveness_window()` and a 15-minute claim age. The driver cannot wait that out per kill,
//     so `kill` moves the runner's `last_heartbeat` and the job's `claimed_at` into the past — the
//     clock, not the state — and then waits for the CONSOLE's own recovery loop to act.
//
// THE RUNNER IS A STUB, AND THAT IS STATED. It speaks the real runner HTTP API and the real SQL
// behind it (claim_next_job, update_job_status, runner_heartbeat), and completes jobs with no cloud:
// a PLAN reports a plan digest, a DEPLOY or DESTROY reports success or failure. It is NOT the hermetic
// kind runner of ci.yml's T1: that one is a real runner binary against a Go stand-in control plane
// (test/e2e/controlplane.go), because the console offers no `local` cloud a project could deploy to
// (lib/db/schema/enums.ts `cloud_provider`). Wiring the real runner to this console needs that first.

import { createHash, createHmac, randomBytes } from "node:crypto";

import { decideApproval } from "../../../../apps/console/lib/approvals/decide";
import { withApprovalRecord } from "../../../../apps/console/lib/approvals/events";
import { ApprovalError } from "../../../../apps/console/lib/approvals/refusal";
import { getActiveScope } from "../../../../apps/console/lib/auth/scope";
import { actorWithCredential } from "../../../../apps/console/lib/authz/actor-credential";
import { BUILTIN_ROLE_IDS } from "../../../../apps/console/lib/authz/registry";
import { seedAuthz } from "../../../../apps/console/lib/authz/seed";
import { mintServiceToken } from "../../../../apps/console/lib/cli/service-token";
import { type Db, getServiceDb } from "../../../../apps/console/lib/db";
import { profiles } from "../../../../apps/console/lib/db/schema/accounts";
import { session } from "../../../../apps/console/lib/db/schema/auth";
import { cloudProvider } from "../../../../apps/console/lib/db/schema/enums";
import { runners } from "../../../../apps/console/lib/db/schema/runners";
import {
	RUNNER_CAPABILITY_ADDON_BYO_MARKER,
	RUNNER_CAPABILITY_BYO_ADMISSION,
	RUNNER_CAPABILITY_IAC_ENGINE_SELECT,
	RUNNER_CAPABILITY_PLACEMENT_HOST_NAMESPACES,
	RUNNER_CAPABILITY_PREVIEW_NAMESPACE_PREFIX,
} from "../../../../apps/console/lib/runners/snapshot-capabilities";
import { resolveOwner, seedConnectors, seedOrgAndPeople, seedProjects } from "../../../../apps/console/lib/seed/builders";
import { makeIds } from "../../../../apps/console/lib/seed/ids";

/** The project of the demo catalog every world drives, and the environment in it. */
const PROJECT_KEY = "payments-api";
const ENV_STAGE = "staging";

/** Every capability a current runner advertises, so no job is refused for an old runner. */
const CAPABILITIES = [
	RUNNER_CAPABILITY_ADDON_BYO_MARKER,
	RUNNER_CAPABILITY_BYO_ADMISSION,
	RUNNER_CAPABILITY_IAC_ENGINE_SELECT,
	RUNNER_CAPABILITY_PLACEMENT_HOST_NAMESPACES,
	RUNNER_CAPABILITY_PREVIEW_NAMESPACE_PREFIX,
].join(",");

/** A UUID as Postgres prints one; the only shape this file ever interpolates into SQL text. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `value` when it is a UUID; throws otherwise, so nothing else can reach a SQL string. */
export function uuid(value: string): string {
	if (!UUID.test(value)) throw new Error(`not a UUID: ${JSON.stringify(value)}`);
	return value;
}

/** One HTTP answer: the status and the parsed body (or the raw text when it is not JSON). */
export interface Answer {
	readonly status: number;
	readonly body: unknown;
}

/** `obj[key]` for an unknown value, or undefined. */
export function field(obj: unknown, key: string): unknown {
	return typeof obj === "object" && obj !== null && key in obj ? Reflect.get(obj, key) : undefined;
}

/** `obj[key]` when it is a string, else null. */
export function text(obj: unknown, key: string): string | null {
	const v = field(obj, key);
	return typeof v === "string" ? v : null;
}

/** An answer's body, cut short for a report line. */
export function excerpt(body: unknown): string {
	const s = typeof body === "string" ? body : JSON.stringify(body);
	return (s ?? "").slice(0, 240);
}

/** The seeded world one sequence runs in. */
export interface World {
	readonly label: string;
	readonly origin: string;
	readonly db: Db;
	readonly orgId: string;
	readonly orgSlug: string;
	readonly ownerId: string;
	readonly token: string;
	readonly runnerId: string;
	readonly runnerToken: string;
	readonly projectId: string;
	readonly projectSlug: string;
	readonly envId: string;
	readonly envName: string;
	readonly sessionCookie: string;
}

/**
 * Signs a session token the way Better Auth's cookie does (better-call `signCookieValue`): the token,
 * a dot, and the base64 HMAC-SHA256 of the token under the auth secret, URL-encoded.
 */
function signedSessionCookie(token: string, secret: string): string {
	const signature = createHmac("sha256", secret).update(token).digest("base64");
	return `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
}

/**
 * Seeds a fresh world named `label`: an organization with its owner (terms accepted) and the demo
 * people, the demo catalog's keyless connectors and projects, an org service token, a self runner of
 * the org with a known token, and a console session for the owner. A world per sequence, so a
 * sequence never reads another's jobs and a shrink re-run starts from the same state.
 */
export async function seedWorld(label: string, origin: string): Promise<World> {
	const secret = process.env.BETTER_AUTH_SECRET;
	if (!secret) throw new Error("BETTER_AUTH_SECRET is unset: the console's session cookie cannot be signed");
	const db = getServiceDb();
	const slug = `px-api-${label}`;
	const email = `${slug}@e2e.alethialabs.io`;
	const id = makeIds(`px-api::${slug}`);
	const now = new Date();
	const ownerId = await resolveOwner(db, email, id);
	const orgId = ownerId;
	const ctx = { db, ownerId, orgId, ownerEmail: email, slug, id, now };
	await seedOrgAndPeople(ctx);
	// The seed adds the same demo people (fixed e-mail addresses) to every organization, and an e-mail
	// is unique, so this world's people are renamed before the next world is seeded (as the CLI
	// matrix's workflow does between its two organizations).
	await db.execute(`UPDATE "user" SET email = '${slug}.' || email WHERE email LIKE '%@acme.example'`);
	// `cli_service_tokens.created_by` references `profiles`, which the seed bypasses (see
	// apps/console/scripts/seed-cli-demo-token.mts).
	await db.insert(profiles).values({ id: ownerId, email, full_name: "PX API tier", avatar_url: null }).onConflictDoNothing();
	// The owner's org-wide grant. The product writes it in the user-create hook and backfills it at
	// boot (lib/authz/seed.ts); this user was made after the console booted, by the seed, so the
	// grant is written here exactly as that backfill writes it. `seedAuthz` itself runs once per
	// process (it syncs the registry first, which the first world needs), so it cannot be the
	// per-world step. Without the grant every read and write is refused (no_grant).
	await seedAuthz();
	await db.execute(
		`INSERT INTO grants (org_id, principal_type, principal_id, role_id, resource_type)
		 SELECT '${uuid(orgId)}', 'user', '${uuid(ownerId)}', '${uuid(BUILTIN_ROLE_IDS.owner)}', 'org'
		  WHERE NOT EXISTS (SELECT 1 FROM grants g WHERE g.org_id = '${uuid(orgId)}' AND g.principal_id = '${uuid(ownerId)}'
		                      AND g.role_id = '${uuid(BUILTIN_ROLE_IDS.owner)}' AND g.resource_type = 'org')`,
	);
	const connectors = await seedConnectors(ctx);
	const seeded = await seedProjects(ctx, connectors);
	const project = seeded.find((p) => p.project.key === PROJECT_KEY);
	const env = project?.envs.find((e) => e.env.stage === ENV_STAGE);
	if (!project || !env) throw new Error(`the demo catalog has no ${PROJECT_KEY}/${ENV_STAGE}`);

	const { token } = await mintServiceToken({ organizationId: orgId, name: `px-api ${label}`, createdBy: ownerId });

	const runnerToken = randomBytes(32).toString("hex");
	const runnerId = id("runner:px-api-stub");
	await db.insert(runners).values({
		id: runnerId,
		user_id: ownerId,
		org_id: orgId,
		name: `px-api-stub-${label}`,
		operator: "self",
		provisioning: "registered",
		supported_providers: [...cloudProvider.enumValues],
		token_hash: createHash("sha256").update(runnerToken).digest("hex"),
		status: "ONLINE",
		last_heartbeat: now,
		version: "px-api-stub",
	});

	const sessionToken = randomBytes(32).toString("base64url");
	await db.insert(session).values({
		userId: ownerId,
		token: sessionToken,
		expiresAt: new Date(now.getTime() + 6 * 3600 * 1000),
		userAgent: "alethia px-api tier",
		activeOrganizationId: orgId,
	});

	return {
		label,
		origin,
		db,
		orgId,
		orgSlug: slug,
		ownerId,
		token,
		runnerId,
		runnerToken,
		projectId: project.projectId,
		projectSlug: project.project.key,
		envId: env.envId,
		envName: env.env.stage,
		sessionCookie: signedSessionCookie(sessionToken, secret),
	};
}

/** Sends one request and reads the answer; a network failure throws (that is the instrument, not the product). */
async function send(url: string, init: RequestInit): Promise<Answer> {
	const res = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
	const raw = await res.text();
	let body: unknown = raw;
	try {
		body = raw.length > 0 ? JSON.parse(raw) : null;
	} catch {
		// Not JSON: keep the text, so a 500 page is reported as it was served.
	}
	return { status: res.status, body };
}

/** A request as the CLI sends it, with the world's service token. */
export function asUser(w: World, method: "GET" | "POST", path: string, body?: unknown): Promise<Answer> {
	return send(`${w.origin}${path}`, {
		method,
		headers: { Authorization: `Bearer ${w.token}`, "Content-Type": "application/json", "User-Agent": "alethia-px-api/1" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

/** A request as the runner sends it, with its id, token and capabilities (status reports are PUT). */
export function asRunner(w: World, path: string, body: unknown, method: "POST" | "PUT" = "POST"): Promise<Answer> {
	return send(`${w.origin}${path}`, {
		method,
		headers: {
			"X-Runner-ID": w.runnerId,
			"X-Runner-Token": w.runnerToken,
			"X-Runner-Capabilities": CAPABILITIES,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

/** A read of the console's own read router, as the signed-in owner's browser makes it. */
export function asConsole(w: World, procedure: string, input: unknown): Promise<Answer> {
	return send(`${w.origin}/${w.orgSlug}/~/rpc/${procedure}`, {
		method: "POST",
		headers: { Cookie: w.sessionCookie, "Content-Type": "application/json", "cf-connecting-ip": "127.0.0.1" },
		body: JSON.stringify({ json: input }),
	});
}

/** The outcome of a person's decision: decided, or refused with the engine's code. */
export type Decision = { ok: true } | { ok: false; code: string };

/**
 * The owner decides approval `approvalId` in a console session made for this decision and signed out
 * afterwards, through the engine the console's server action calls (see the file header).
 */
export async function decide(w: World, approvalId: string, decision: "approve" | "reject"): Promise<Decision> {
	const scope = await getActiveScope(w.ownerId, w.orgId);
	const actor = actorWithCredential(scope, "session");
	const [signedIn] = await w.db
		.insert(session)
		.values({
			userId: w.ownerId,
			token: randomBytes(32).toString("base64url"),
			expiresAt: new Date(Date.now() + 10 * 60 * 1000),
			userAgent: "alethia px-api tier approver",
			activeOrganizationId: w.orgId,
		})
		.returning({ id: session.id, createdAt: session.createdAt });
	try {
		// The console's own path (#10688): the decision's Activity row is written after the commit.
		const result = await withApprovalRecord(actor, (tx, outbox) =>
			decideApproval(
				tx,
				{ actor, sessionId: signedIn.id, sessionCreatedAt: signedIn.createdAt },
				approvalId,
				{
					decision,
					confirmEnvironmentName: w.envName,
					reason: decision === "reject" ? "px-api tier: rejected by the generated sequence" : null,
				},
				outbox,
			),
		);
		return result.ok ? { ok: true } : { ok: false, code: result.error.code };
	} catch (err) {
		if (err instanceof ApprovalError) return { ok: false, code: err.code };
		throw err;
	} finally {
		await w.db.execute(`DELETE FROM "session" WHERE id = '${uuid(signedIn.id)}'`);
	}
}

/** One job of the world's environment, as the invariants read it. */
export interface JobRow {
	readonly id: string;
	readonly job_type: string;
	readonly status: string;
	readonly runner_id: string | null;
	readonly plan_job_id: string | null;
	readonly plan_sha256: string | null;
	readonly destroy_plan: boolean;
	readonly orphan_risk: boolean;
	readonly attempts: number;
}

/** Every job of the world's environment. */
export async function readJobs(w: World): Promise<JobRow[]> {
	const rows = await w.db.execute<{
		id: string;
		job_type: string;
		status: string;
		runner_id: string | null;
		plan_job_id: string | null;
		plan_sha256: string | null;
		destroy_plan: boolean | null;
		orphan_risk: boolean | null;
		attempts: number | null;
	}>(
		`SELECT id::text, job_type::text, status::text, runner_id::text, plan_job_id::text, plan_sha256,
		        destroy_plan,
		        (execution_metadata->>'orphan_risk') = 'true' AS orphan_risk,
		        attempts
		   FROM jobs WHERE environment_id = '${uuid(w.envId)}' ORDER BY created_at`,
	);
	return rows.map((r) => ({
		id: r.id,
		job_type: r.job_type,
		status: r.status,
		runner_id: r.runner_id,
		plan_job_id: r.plan_job_id,
		plan_sha256: r.plan_sha256,
		destroy_plan: r.destroy_plan === true,
		orphan_risk: r.orphan_risk === true,
		attempts: r.attempts ?? 0,
	}));
}

/** The environment's status and its last change, from the database. */
export async function readEnv(w: World): Promise<{ status: string; updated_at: string }> {
	const [row] = await w.db.execute<{ status: string; updated_at: string }>(
		`SELECT status::text, updated_at::text FROM project_environments WHERE id = '${uuid(w.envId)}'`,
	);
	if (!row) throw new Error(`environment ${w.envId} is gone`);
	return row;
}

/** One approval request of the world's environment. */
export interface ApprovalRow {
	readonly id: string;
	readonly operation: string;
	readonly status: string;
	readonly plan_job_id: string | null;
	readonly consumed_job_id: string | null;
}

/** Every approval request of the world's environment. */
export async function readApprovals(w: World): Promise<ApprovalRow[]> {
	return w.db.execute<{ id: string; operation: string; status: string; plan_job_id: string | null; consumed_job_id: string | null }>(
		`SELECT id::text, operation::text, status::text, plan_job_id::text, consumed_job_id::text
		   FROM apply_approvals WHERE environment_id = '${uuid(w.envId)}' ORDER BY created_at`,
	);
}

/**
 * The component rows of the world's environment that are ACTIVE, by table. The tables are found, not
 * listed: every table with an `environment_id` and a `status` of type `component_status`, so a
 * component table added later is read without an edit here.
 */
export async function readActiveComponents(w: World): Promise<string[]> {
	const tables = await w.db.execute<{ table_name: string }>(
		`SELECT c.table_name::text FROM information_schema.columns c
		  WHERE c.table_schema = 'public' AND c.column_name = 'status' AND c.udt_name = 'component_status'
		    AND EXISTS (SELECT 1 FROM information_schema.columns e
		                 WHERE e.table_schema = 'public' AND e.table_name = c.table_name AND e.column_name = 'environment_id')
		  ORDER BY 1`,
	);
	const active: string[] = [];
	for (const { table_name } of tables) {
		if (!/^[a-z_]+$/.test(table_name)) continue;
		const [row] = await w.db.execute<{ n: number }>(
			`SELECT count(*)::int AS n FROM "${table_name}" WHERE environment_id = '${uuid(w.envId)}' AND status = 'ACTIVE'`,
		);
		if ((row?.n ?? 0) > 0) active.push(`${table_name} (${row.n})`);
	}
	return active;
}

/**
 * Kills the world's runner while it holds jobs: its heartbeat and the claims are moved past the windows
 * recovery waits for (see the file header). The state is untouched; only the clock is.
 */
export async function lapseRunner(w: World): Promise<void> {
	await w.db.execute(`UPDATE runners SET last_heartbeat = now() - interval '2 hours' WHERE id = '${uuid(w.runnerId)}'`);
	await w.db.execute(
		`UPDATE jobs SET claimed_at = now() - interval '20 minutes', progress_at = now() - interval '40 minutes'
		  WHERE runner_id = '${uuid(w.runnerId)}' AND status IN ('CLAIMED', 'PROCESSING')`,
	);
}
