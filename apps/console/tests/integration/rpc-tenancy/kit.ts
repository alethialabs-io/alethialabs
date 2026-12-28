// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE TENANCY SUITE'S SHARED VOCABULARY (#8859): the seeded world, the fixture kinds, and the
// marker and outcome helpers every feature file under ./fixtures reads its answers with. The suite
// itself — the seeding, the two entry points and every assertion — is ../rpc-tenancy.shared.ts; how
// the per-feature fixture files compose into one map is ./registry.ts.

import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { getServiceDb } from "@/lib/db";
import { errorDigest } from "@/lib/errors";

/** The request the mocks describe: the address, the signed-in user, and the session's org. */
export interface RpcTenancyRequest {
	path: string;
	user: string;
	sessionOrg: string | undefined;
}

/**
 * The SHARED seeded world a fixture's markers are read against: the rows several features read (the
 * orgs, their projects and environments, jobs, people, providers …). A feature whose markers nobody
 * else reads seeds them in its own `seed` hook and keeps them in its own file ({@link TenancyFeature}),
 * so this interface does not grow with every feature (#8859).
 */
export interface Seeded {
	orgX: string;
	orgY: string;
	jobX: string;
	jobY: string;
	/** One project per org, both under the SAME slug (`PROJECT_SLUG`) — slugs are unique per org. */
	projectX: string;
	projectY: string;
	/** One support case per org, opened by the CALLER U (see `caseX` in the seeding below). */
	caseX: string;
	caseY: string;
	/** One alert delivery in each org's ledger (#6118). */
	deliveryX: string;
	deliveryY: string;
	/** One alert policy and one alert channel per org, W-authored (#6125). */
	ruleX: string;
	ruleY: string;
	channelX: string;
	channelY: string;
	/** One open alert per org, raised by its rule, with one delivery that rule sent (the bell, rule stats). */
	alertX: string;
	alertY: string;
	/** Each project's default environment (#6119's board reads name the environment they answer for). */
	envX: string;
	envY: string;
	/** One ORG-scoped cloud identity per org, W-authored, each with one inventory region (#6119). */
	identityX: string;
	identityY: string;
	/** A job on each org's project (the addressed `jobs.project` read). */
	projectJobX: string;
	projectJobY: string;
	/** One cluster under management in each org — on its project's default environment (#6122). */
	clusterX: string;
	clusterY: string;
	/** One self runner in each org, registered by W (#6123). */
	runnerX: string;
	runnerY: string;
	/** One ANALYZE_REPO job per org, with no digest yet (#6131's scan reads address a SCAN job). */
	scanJobX: string;
	scanJobY: string;
	/** One design proposal open on each org's project, still scanning (#6874's board read). */
	proposalX: string;
	proposalY: string;
	/** People & access markers (#6129): one team and one custom role per org, and a grant to each team. */
	teamX: string;
	teamY: string;
	roleX: string;
	roleY: string;
	/** #6129 part 2: one SSO provider per org (W registers it). */
	ssoX: string;
	ssoY: string;
	/** One classification dimension per org, one value on it, and that value pinned to the org's project. */
	dimensionX: string;
	dimensionY: string;
	valueX: string;
	valueY: string;
	/** The resource id of one recorded Activity-log entry per org (W's), which marks whose log answered. */
	activityX: string;
	activityY: string;
	/** AGT-L2: one approval per org, on its project's default environment (W requested, W denied). */
	approvalX: string;
	/** The plan each org's seeded approval was requested from (the Jobs Approval tab's read). */
	approvalPlanX: string;
	approvalPlanY: string;
	approvalY: string;
	/** AGT-L2: one connected agent of the CALLER U per org — a grant is only ever its own person's. */
	grantX: string;
	grantY: string;
}

/** One of the two seeded orgs. */
export type Org = "x" | "y";

/** The inventory region seeded on `org`'s cloud identity — unique per org, so it marks which one answered. */
export function regionOf(org: Org): string {
	return `it-6119-region-${org}`;
}

/** The project slug seeded in BOTH orgs, so one fixture input can address either org's project. */
export const PROJECT_SLUG = "it-6114-shared-slug";

/**
 * One procedure's tenancy fixture. Two kinds, because not every read is org-scoped, and a read that
 * is not cannot honestly report X/Y markers — a lane forced to write some would write ones that do
 * not inspect the output.
 *
 * - `org-scoped`: an input that reaches the reader, and how to find each org's marker row in its
 *   output. Enterprise must answer `{ x: false, y: true }` for an address on Y.
 * - `not-org-scoped` (the caller's own profile, the list of the caller's orgs, …): `reason` says
 *   why the answer does not depend on the org. Its assertion is that it does NOT: the output for an
 *   address on X deep-equals the output for an address on Y, in both editions. A non-member is
 *   STILL a 404 at Y — the handler refuses the address before any procedure runs, so a read's kind
 *   cannot change that, and asserting otherwise would assert a property the code does not have.
 * - `by-id` (#6119's board reads, each addressed by a project or an identity id; #6130's support
 *   case; #6121's job reads, addressed by a job or a project id): its input names a row, so there is
 *   no org-wide output to look for markers in. Its claim is about the row: at an address on Y, Y's
 *   row is revealed and X's is not (enterprise), neither is revealed (community), and the session
 *   never changes the outcome — a refusal included, by its code.
 */
export type Fixture =
	| {
			kind: "org-scoped";
			input: unknown;
			markers(out: unknown, seeded: Seeded): { x: boolean; y: boolean };
			/**
			 * Drops the fields a read stamps from the CLOCK (when it was read, a synthesized "active
			 * now"), which two reads a few milliseconds apart answer differently whatever the org — so
			 * the address-beats-session equality compares everything else. Optional; most reads have none.
			 */
			withoutClock?(out: unknown): unknown;
	  }
	| { kind: "not-org-scoped"; reason: string; input: unknown }
	| {
			kind: "by-id";
			/** The input that addresses `org`'s seeded row (a project, an environment, an identity, a job). */
			input(seeded: Seeded, org: Org): unknown;
			/** Whether the output IS that row's answer — a refusal or an empty answer reveals nothing. */
			reveals(out: unknown, seeded: Seeded, org: Org): boolean;
			/** See the `gated` variant's {@link ownerOfBoth}. */
			ownerOfBoth?: true;
	  }
	| {
			kind: "gated";
			/** Why the caller's answer may be a REFUSAL rather than rows (a permission, a plan, an edition). */
			reason: string;
			input: unknown;
			/** When the read answers with data, how to find each org's marker in it (enterprise only). */
			markers?(out: unknown, seeded: Seeded): { x: boolean; y: boolean };
			/** The outcome at each address in the enterprise edition: "ok", or the refusal's code. */
			enterprise?: { x: string; y: string };
			/**
			 * Run this read with U holding `manage_billing` in X (owner there) — granted for THIS read's
			 * calls only and put back to viewer after, so no other fixture sees U as anything but a
			 * viewer (#6209 review).
			 */
			billingAdminInX?: true;
			/**
			 * Run this read with U an OWNER of both X and Y — for THIS read's calls only, put back to viewer
			 * after. For a read only an org's administrators may see at all (EDN-P1's access changes,
			 * `member:manage_members`): as a viewer U would read nothing at either address, which proves
			 * nothing about which org answered.
			 */
			ownerOfBoth?: true;
	  };

/** The seeded support case of `org` (opened by the caller U). */
export const caseOf = (s: Seeded, org: Org) => (org === "x" ? s.caseX : s.caseY);

/** Whether a case read's output is the case with this id (`{ case: { id } }`). */
export function isCase(out: unknown, id: string): boolean {
	if (typeof out !== "object" || out === null || !("case" in out)) return false;
	const row: unknown = out.case;
	return typeof row === "object" && row !== null && "id" in row && row.id === id;
}

/** Whether an output is the one job with this id (`{ id }`, a detail read). */
export function isJob(out: unknown, id: string): boolean {
	return typeof out === "object" && out !== null && "id" in out && out.id === id;
}

/** Whether a list output (`[{ id }]`) carries a row with this id. */
export function listHas(out: unknown, id: string): boolean {
	return (
		Array.isArray(out) &&
		out.some((row: unknown) => typeof row === "object" && row !== null && "id" in row && row.id === id)
	);
}

/** Whether a log-head output (`{ lines }`) answered at all — the seeded jobs have no lines. */
export function isLogHead(out: unknown): boolean {
	return typeof out === "object" && out !== null && "lines" in out && Array.isArray(out.lines);
}

/** Whether a status-shaped output (`{ status }`) answered at all. */
export function hasStatus(out: unknown): boolean {
	return typeof out === "object" && out !== null && "status" in out && typeof out.status === "string";
}

/** The seeded job of `org`. */
export const jobOf = (s: Seeded, org: Org) => (org === "x" ? s.jobX : s.jobY);
/**
 * The `gated` kind (#6127). Some reads refuse THIS caller — U is a viewer, and the billing-admin
 * reads need `manage_billing`; the usage reads refuse the personal scope (community's answer for
 * every org address); the hosted-only reads refuse a deployment with no Stripe. A refusal is still
 * an answer the ADDRESS decides, so the claim is the same one the other kinds make, about the whole
 * outcome: the session never changes it — the value, or the refusal's code. Where the read does
 * answer with data, `markers` names whose data it is.
 */
export function outcomeOf(outcome: Outcome): unknown {
	if (outcome.ok) return { ok: true, value: outcome.value };
	const code =
		outcome.error instanceof ORPCError
			? outcome.error.code
			: isNotFound(outcome.error)
				? "NOT_FOUND"
				: String(outcome.error);
	return { ok: false, code, status: outcome.status };
}


/** A project of X the usage project reads address (seeded in `beforeAll`, authored by W). */
export const USAGE_PROJECT_X = randomUUID();

/**
 * Each org's seeded PAID period: distinct, both STARTED in the past and both still RUNNING — a paid
 * period that has ended lapses the plan's entitlements (lib/billing/plan.ts), which would switch
 * off #6118's alerting marker. The starts are what the usage reads must answer with.
 */
export const X_PERIOD = { start: new Date("2020-01-15T00:00:00.000Z"), end: new Date("2099-01-15T00:00:00.000Z") };
export const Y_PERIOD = { start: new Date("2020-06-07T00:00:00.000Z"), end: new Date("2099-06-07T00:00:00.000Z") };

/** A hosted-only read's outcome where U may make it: answered with Stripe wired, else plan-gated. */
export function hostedOr(code: string): string {
	return process.env.STRIPE_SECRET_KEY ? "ok" : code;
}

/** "ok", or the refusal code an outcome carries (as {@link outcomeOf} reports it). */
export function codeOf(outcome: Outcome): string {
	if (outcome.ok) return "ok";
	if (outcome.error instanceof ORPCError) return outcome.error.code;
	return isNotFound(outcome.error) ? "NOT_FOUND" : String(outcome.error);
}

/** Whether an access change sheet read (`{ request: { id } }`) is the request with this id. */
export function isAccessChangeSheet(out: unknown, id: string): boolean {
	if (typeof out !== "object" || out === null || !("request" in out)) return false;
	const row: unknown = out.request;
	return typeof row === "object" && row !== null && "id" in row && row.id === id;
}

/** Whether a decision-sheet read (`{ approval: { id } }`) is the approval with this id. */
export function isApprovalSheet(out: unknown, id: string): boolean {
	if (typeof out !== "object" || out === null || !("approval" in out)) return false;
	const approval: unknown = out.approval;
	return typeof approval === "object" && approval !== null && "id" in approval && approval.id === id;
}

/** Whether a request's story (`{ id, events: [...] }`) is the one of the approval with this id, and tells something. */
export function isApprovalStory(out: unknown, id: string): boolean {
	if (typeof out !== "object" || out === null || !("id" in out) || !("events" in out)) return false;
	return out.id === id && Array.isArray(out.events) && out.events.length > 0;
}

/** The request TTL in an agent-policy read (`{ settings: { approvalTtlMinutes } }`), or null. */
export function policyTtl(out: unknown): number | null {
	if (typeof out !== "object" || out === null || !("settings" in out)) return null;
	const settings: unknown = out.settings;
	if (typeof settings !== "object" || settings === null || !("approvalTtlMinutes" in settings)) return null;
	return typeof settings.approvalTtlMinutes === "number" ? settings.approvalTtlMinutes : null;
}

/** Whether a connected-agents read (`{ connected: [{ grantId }] }`) carries this grant. */
export function connectedHas(out: unknown, grantId: string): boolean {
	if (typeof out !== "object" || out === null || !("connected" in out)) return false;
	const connected: unknown = out.connected;
	return (
		Array.isArray(connected) &&
		connected.some((row: unknown) => typeof row === "object" && row !== null && "grantId" in row && row.grantId === grantId)
	);
}

/** Whether a page-shaped output (`{ rows: [{ id }] }`) carries a row with this id. */
export function hasRow(out: unknown, id: string): boolean {
	if (typeof out !== "object" || out === null || !("rows" in out)) return false;
	const rows: unknown = out.rows;
	if (!Array.isArray(rows)) return false;
	return rows.some(
		(row: unknown) => typeof row === "object" && row !== null && "id" in row && row.id === id,
	);
}

/** Whether an array output carries an element whose `field` equals `value`. */
export function hasElement(out: unknown, field: string, value: string): boolean {
	if (!Array.isArray(out)) return false;
	return out.some(
		(el: unknown) => typeof el === "object" && el !== null && field in el && Reflect.get(el, field) === value,
	);
}

/** A numeric field of an object output, or undefined. */
export function numberField(out: unknown, field: string): number | undefined {
	if (typeof out !== "object" || out === null || !(field in out)) return undefined;
	const value: unknown = Reflect.get(out, field);
	return typeof value === "number" ? value : undefined;
}

/** Whether an object output's `field` array carries an item with this id. */
export function hasItem(out: unknown, field: string, id: string): boolean {
	if (typeof out !== "object" || out === null || !(field in out)) return false;
	return hasElement(Reflect.get(out, field), "id", id);
}

/** Whether a clusters-list output carries the cluster whose row id is `id` (#6122). */
export function hasCluster(out: unknown, id: string): boolean {
	if (!Array.isArray(out)) return false;
	return out.some((el: unknown) => {
		if (typeof el !== "object" || el === null || !("project_cluster" in el)) return false;
		const cluster: unknown = el.project_cluster;
		return typeof cluster === "object" && cluster !== null && "id" in cluster && cluster.id === id;
	});
}

/** A string field of an object output, or undefined. */
export function stringField(out: unknown, field: string): string | undefined {
	if (typeof out !== "object" || out === null || !(field in out)) return undefined;
	const value: unknown = Reflect.get(out, field);
	return typeof value === "string" ? value : undefined;
}

/** Whether an evidence page (`{ rows: [{ environmentId }] }`, one row per environment) lists this environment. */
export function listsEnvironment(out: unknown, environmentId: string): boolean {
	return hasElement(field(out, "rows"), "environmentId", environmentId);
}

/** The seeded project of `org`. */
export const projectOf = (s: Seeded, org: Org) => (org === "x" ? s.projectX : s.projectY);
/** The seeded classification dimension of `org`. */
export const dimensionOf = (s: Seeded, org: Org) => (org === "x" ? s.dimensionX : s.dimensionY);
/** The seeded classification value of `org` (pinned to `org`'s project). */
export const valueOf = (s: Seeded, org: Org) => (org === "x" ? s.valueX : s.valueY);

/** Whether an Activity page (`{ rows: [{ resourceId }] }`) carries the entry recorded on `resourceId`. */
export function logsResource(out: unknown, resourceId: string): boolean {
	return hasElement(field(out, "rows"), "resourceId", resourceId);
}

/** Whether a non-empty array output answered (a chip list or a breakdown with at least one entry). */
export function nonEmpty(out: unknown): boolean {
	return Array.isArray(out) && out.length > 0;
}
/** The seeded default environment of `org`'s project. */
export const envOf = (s: Seeded, org: Org) => (org === "x" ? s.envX : s.envY);
/** The seeded cloud identity of `org`. */
export const identityOf = (s: Seeded, org: Org) => (org === "x" ? s.identityX : s.identityY);
/** The board's environment-scoped input for `org`'s project, on its default environment. */
export const boardInput = (s: Seeded, org: Org) => ({ projectId: projectOf(s, org), environmentId: null });

/**
 * The display name the suite seeds on `org`'s project (`seedProject` in `beforeAll`). Unlike the slug
 * it differs per org, so a name-addressed read (#6131's `projects.nameAvailability`) can address
 * exactly one org's project.
 */
export const projectNameOf = (s: Seeded, org: Org) => `it-6114-${(org === "x" ? s.orgX : s.orgY).slice(0, 8)}`;

/** A string field of an object output (`out.<field>`), or undefined. */
export function field(out: unknown, name: string): unknown {
	return typeof out === "object" && out !== null && name in out ? Reflect.get(out, name) : undefined;
}

/**
 * A member row with its `lastActiveAt` dropped ONLY when it is the personal scope's SYNTHESIZED
 * owner (its row id is the user's own id, and its "last active" is the read's own instant). A real
 * member's last-active comes from their sessions and stays compared.
 */
export function withoutSynthesizedClock(row: unknown): unknown {
	const synthesized = field(row, "id") !== undefined && field(row, "id") === field(row, "userId");
	return synthesized ? { ...Object(row), lastActiveAt: null } : row;
}

/** A read's output with its clock fields dropped, for fixtures that declare them. */
export function comparable(fixture: Fixture, out: unknown): unknown {
	return fixture.kind === "org-scoped" && fixture.withoutClock ? fixture.withoutClock(out) : out;
}

/** Whether a connectors board output lists the cloud account `identityId` on any connector. */
export function boardListsIdentity(out: unknown, identityId: string): boolean {
	const integrations = field(out, "integrations");
	if (!Array.isArray(integrations)) return false;
	return integrations.some((i: unknown) => {
		const accounts = field(i, "accounts");
		return Array.isArray(accounts) && accounts.some((a: unknown) => field(a, "identityId") === identityId);
	});
}

/** The input a fixture sends when it addresses `org` (an org-wide read sends the same either way). */
export function inputFor(fixture: Fixture | undefined, seeded: Seeded, org: Org): unknown {
	if (!fixture) return undefined;
	return fixture.kind === "by-id" ? fixture.input(seeded, org) : fixture.input;
}

/** An outcome reduced to what a caller can tell apart: the value, or the refusal's code. */
export function summary(outcome: Outcome): unknown {
	if (outcome.ok) return { ok: true, value: outcome.value };
	const code =
		outcome.error instanceof ORPCError ? outcome.error.code : isNotFound(outcome.error) ? "NOT_FOUND" : String(outcome.error);
	return { ok: false, code };
}

/** Walks a proxy-shaped client (oRPC's) down a dotted path, without a cast. */
export function walk(root: unknown, path: string): unknown {
	let node = root;
	for (const segment of path.split(".")) {
		if ((typeof node !== "object" && typeof node !== "function") || node === null) return undefined;
		node = Reflect.get(node, segment);
	}
	return node;
}

/** Calls a function reached by `walk`, failing loudly if the path did not lead to one. */
export async function invoke(fn: unknown, input: unknown, label: string): Promise<unknown> {
	if (typeof fn !== "function") throw new Error(`${label} is not callable`);
	return fn(input);
}

/** The outcome of one call: what it returned, or what it threw, plus the HTTP status if it crossed one. */
export type Outcome = { ok: true; value: unknown; status?: number } | { ok: false; error: unknown; status?: number };

/** Settles a call into an {@link Outcome}. */
export async function settle(call: () => Promise<unknown>, status: () => number | undefined): Promise<Outcome> {
	try {
		const value = await call();
		return { ok: true, value, status: status() };
	} catch (error) {
		return { ok: false, error, status: status() };
	}
}

/** Whether a thrown value is the server caller's not-found: Next's 404 signal, or oRPC's NOT_FOUND. */
export function isNotFound(error: unknown): boolean {
	if ((errorDigest(error) ?? "").startsWith("NEXT_HTTP_ERROR_FALLBACK;404")) return true;
	return error instanceof ORPCError && error.code === "NOT_FOUND";
}

/** The service database the suite seeds through. */
export type ServiceDb = ReturnType<typeof getServiceDb>;

/** What a feature's seed and cleanup hooks are handed: the database, the shared seeded world and the people. */
export interface SeedWorld {
	db: ServiceDb;
	/** The shared world, fully seeded before any feature's hook runs (read it; do not write it). */
	seeded: Readonly<Seeded>;
	/** The two orgs, by the name the fixtures use for them. */
	orgs: Readonly<Record<Org, string>>;
	/** U is the caller (member of X and Y), V a member of X only, W the author of every marker row. */
	users: Readonly<{ u: string; v: string; w: string }>;
}

/**
 * One feature's tenancy fixtures: the procedures of ONE router namespace (every key starts with
 * `${namespace}.`), and — when the feature's markers are rows nobody else needs — the hooks that seed
 * and remove them. A feature that seeds keeps what it seeded in its own file and reads it from its own
 * fixtures, so adding one never edits {@link Seeded} or the suite body.
 */
export interface TenancyFeature {
	namespace: string;
	fixtures: Record<string, Fixture>;
	/**
	 * Seeds this feature's markers. Runs after the shared world is seeded, once per suite, in registry
	 * order (./registry.ts); it may read {@link SeedWorld.seeded} and nothing another feature seeded.
	 */
	seed?(world: SeedWorld): Promise<void>;
	/**
	 * Removes what `seed` wrote. Runs before the shared cleanup, in REVERSE registry order, and also
	 * after a seed that failed part-way — so it must tolerate rows that were never written.
	 */
	cleanup?(world: SeedWorld): Promise<void>;
}
