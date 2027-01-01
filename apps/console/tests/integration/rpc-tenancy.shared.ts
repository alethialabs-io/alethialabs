// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE READ ROUTER'S TENANCY PROOF (#6113, ADR 0005 §10 Q4) — the body both edition files run.
//
// `rpc-tenancy.enterprise.test.ts` and `rpc-tenancy.community.test.ts` are two thin wrappers that
// pin `ALETHIA_EDITION` and install the three mocks below; everything they assert is HERE, so the
// two editions cannot drift apart. `vi.mock` has to live in the test file itself (it is hoisted per
// file), so the wrappers repeat three short mock factories — and `beforeAll` below checks that the
// wiring they installed is the wiring this body expects, so a wrapper that drifts goes red rather
// than proving something else.
//
// WHAT IS REAL. Postgres with RLS (the read runs as the app role), the PDP, `urlScopedOrgId`,
// `currentActor`, `getActiveScope`, the enterprise module (when the edition loads it), the oRPC
// client, handler and router. WHAT IS MOCKED, and only this:
//   · `next/headers` → `x-alethia-path` from `h.path`: the address the proxy publishes;
//   · `getOwnerScope` (the session lookup) → `{ userId: h.user, activeOrgId: h.sessionOrg }`: the
//     session is the INPUT under test, not the unit;
//   · `hasAcceptedCurrentDocuments` → true: the Terms gate has its own unit test (route.test.ts).
//
// WHAT IT PROVES, for EVERY procedure in `router` (enumerated from the router object — never a
// hand list), through BOTH entry points — the `/{org}/~/rpc` route handler, driven by a real
// `RPCLink` whose `fetch` is the handler, and the in-process server caller `serverOrpc()`:
//   1. ADDRESS BEATS SESSION. U (member of X and Y) with the session on X and the address on Y gets
//      exactly what U gets with the session on Y. In the enterprise edition that answer contains Y's
//      marker row and not X's.
//   2. A NON-MEMBER IS A 404. V (member of X only) addressing Y gets HTTP 404 from the handler and a
//      404 from the server caller — never Y's rows, and never X's.
//   3. WHAT IS AND IS NOT CLAIMED ABOUT THE SESSION. `getOwnerScope()` — the function that reads
//      `session.activeOrganizationId` (`readActiveOrgId`, `lib/auth/owner.ts`, NOT exported) — IS
//      called on these paths: `currentActor()` reads the whole owner scope before it asks the
//      address. So the session's org IS READ and then IGNORED wherever the address names an org
//      (`lib/authz/guard.ts`, `urlOrgId !== null` → `getActiveScope(userId, urlOrgId)`). That is
//      what invariant 1's equality measures; a stronger "never read" property does not hold and is
//      not asserted.
//
// THE SERVER-CALLER HALF MEASURES ITS OWN CONTEXT. The `query` base (`lib/rpc/base.ts`) binds
// `context.actor` around every procedure, so a reader's `authorize()` answers with the actor the
// entry point resolved. Before that binding, `serverOrpc()` computed `context.actor` and nothing
// read it — `jobs.page`'s reader re-resolved from the address — so a server caller whose context
// came from the SESSION (`getActiveScope(userId, activeOrgId)`) passed this suite (#6113 review,
// mutation 3). With the binding, that mutation is red.
//
// `serverOrpc()` IS CALLED AS SHIPPED. `react`'s `cache()` outside a server render is a pass-through
// (a fresh client per call), so no stand-in for `lib/rpc/server.ts` was needed.
//
// THE FIXTURE MAP IS THE EXTENSION POINT. A procedure in the router with no entry in `FIXTURES`
// fails the suite by name: lanes #6114–#6131 add procedures to the router, and each one must prove
// its tenancy here before it lands. An entry with no procedure behind it fails too.
//
// ONE FILE PER FEATURE (#8859). The fixtures are written in `rpc-tenancy/fixtures/<feature>.ts`, one
// router namespace each, and `rpc-tenancy/registry.ts` merges them into `FIXTURES` — so two lanes
// adding reads to different features never edit the same lines, which this file's one map made every
// pair of identity PRs do. A feature whose marker rows nobody else reads seeds them in its own `seed`
// hook (run after the shared world below, in registry order) and removes them in its `cleanup`. The
// shared world — `Seeded`, the vocabulary and the helpers — is `rpc-tenancy/kit.ts`.
//
// MARKER ROWS ARE AUTHORED BY W, NOT U. The `jobs` RLS policy has an owner arm (`user_id = owner`),
// so a row U authored would be visible on every one of U's pages and would mask the org arm this
// suite is about. W is a member of both orgs and never the caller.

import { randomUUID } from "node:crypto";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { eq, inArray, like } from "drizzle-orm";
import { headers } from "next/headers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/(private)/[org]/~/rpc/[[...rest]]/route";
import { getOwnerScope } from "@/lib/auth/owner";
import { ORG_PATH_HEADER } from "@/lib/authz/org-path";
import { ensureMemberGrant } from "@/lib/authz/grants";
import { seedAuthz } from "@/lib/authz/seed";
import { getServiceDb } from "@/lib/db";
import {
	agentOauthGrants,
	alertChannels,
	alertDeliveries,
	alertRules,
	alerts,
	applyApprovals,
	authzActivityLog,
	classificationAssignment,
	classificationDimension,
	classificationValue,
	cloudIdentities,
	cloudRegions,
	designProposals,
	grants,
	invoice,
	jobs,
	member,
	oauthClient,
	oauthConsent,
	organization,
	organizationBilling,
	orgAgentPolicy,
	orgExceptionPolicy,
	projectCluster,
	projectEnvironments,
	projectFabrics,
	projects,
	runners,
	role,
	ssoProvider,
	supportCases,
	team,
	user,
} from "@/lib/db/schema";
import { BUILTIN_ROLE_IDS } from "@/lib/authz/registry";
import { editionState } from "@/lib/enterprise";
import { procedurePaths } from "@/lib/rpc/procedure-paths";
import { router } from "@/lib/rpc/router";
import { serverOrpc } from "@/lib/rpc/server";
import { describeIfDb, purgeAuthzActivityLog, purgeRetainedRows, seedJob } from "./db";
import {
	type Fixture,
	type Org,
	type Outcome,
	type RpcTenancyRequest,
	type Seeded,
	type SeedWorld,
	comparable,
	codeOf,
	inputFor,
	invoke,
	isCase,
	isNotFound,
	outcomeOf,
	PROJECT_SLUG,
	regionOf,
	settle,
	summary,
	USAGE_PROJECT_X,
	walk,
	X_PERIOD,
	Y_PERIOD,
} from "./rpc-tenancy/kit";
import { cleanupFeatures, FIXTURES, registryProblems, seedFeatures } from "./rpc-tenancy/registry";

/**
 * Registers the tenancy suite for one edition. `h` is the hoisted request state the calling file's
 * mocks read; `edition` decides what U's answer for an address on Y must contain.
 */
export async function runRpcTenancySuite(opts: {
	edition: "enterprise" | "community";
	h: RpcTenancyRequest;
}): Promise<void> {
	const { edition, h } = opts;
	const ORG_X = randomUUID();
	const ORG_Y = randomUUID();
	const SLUG_X = `it-6113-${ORG_X.slice(0, 8)}`;
	const SLUG_Y = `it-6113-${ORG_Y.slice(0, 8)}`;
	const U = randomUUID(); // member of X and Y — the caller
	const V = randomUUID(); // member of X only — the non-member of Y
	const W = randomUUID(); // member of X and Y — authors the marker rows, never calls
	const USERS = [U, V, W];
	const seeded: Seeded = {
		orgX: ORG_X,
		orgY: ORG_Y,
		jobX: "",
		jobY: "",
		projectX: "",
		projectY: "",
		caseX: "",
		caseY: "",
		deliveryX: "",
		deliveryY: "",
		ruleX: "",
		ruleY: "",
		channelX: "",
		channelY: "",
		alertX: "",
		alertY: "",
		envX: "",
		envY: "",
		identityX: "",
		identityY: "",
		projectJobX: "",
		projectJobY: "",
		scanJobX: "",
		scanJobY: "",
		proposalX: "",
		proposalY: "",
		clusterX: "",
		clusterY: "",
		runnerX: "",
		runnerY: "",
		teamX: "",
		teamY: "",
		roleX: "",
		roleY: "",
		ssoX: "",
		ssoY: "",
		dimensionX: "",
		dimensionY: "",
		valueX: "",
		valueY: "",
		activityX: randomUUID(),
		activityY: randomUUID(),
		approvalX: "",
		approvalPlanX: "",
		approvalPlanY: "",
		approvalY: "",
		grantX: "",
		grantY: "",
	};

	/** What the features' seed and cleanup hooks are handed (./rpc-tenancy/registry.ts). */
	const world = (): SeedWorld => ({
		db: getServiceDb(),
		seeded,
		orgs: { x: ORG_X, y: ORG_Y },
		users: { u: U, v: V, w: W },
	});

	/** One call through the ROUTE HANDLER, as the browser makes it, under the given request. */
	async function viaRoute(path: string, req: RpcTenancyRequest, input: unknown): Promise<Outcome> {
		let status: number | undefined;
		const client = createORPCClient(
			new RPCLink({
				url: `http://console.test/${req.path.split("/")[1]}/~/rpc`,
				method: () => "GET",
				fetch: async (request) => {
					h.path = new URL(request.url).pathname;
					h.user = req.user;
					h.sessionOrg = req.sessionOrg;
					const res = request.method === "GET" ? await GET(request) : await POST(request);
					status = res.status;
					return res;
				},
			}),
		);
		return settle(() => invoke(walk(client, path), input, `route client ${path}`), () => status);
	}

	/** One call through the IN-PROCESS SERVER CALLER (`serverOrpc()`), under the given request. */
	async function viaServer(path: string, req: RpcTenancyRequest, input: unknown): Promise<Outcome> {
		h.path = req.path;
		h.user = req.user;
		h.sessionOrg = req.sessionOrg;
		return settle(
			() => invoke(walk(serverOrpc(), `${path}.call`), input, `serverOrpc() ${path}.call`),
			() => undefined,
		);
	}

	const ENTRY_POINTS = [
		["the route handler", viaRoute],
		["the server caller", viaServer],
	] as const;

	/** The address of procedure `path` under org `slug` (what a page under `/{slug}/~/jobs` publishes). */
	const rpcPath = (slug: string, path: string) => `/${slug}/~/rpc/${path.replaceAll(".", "/")}`;

	// Enumerated ONCE, before any test is declared: `it.each` needs the list at collection time, and
	// the walker resolves lazy routers asynchronously (it throws rather than skip one).
	const PATHS = await procedurePaths(router);

	describeIfDb(`#6113 the read router's tenancy — ${edition} edition`, () => {
		beforeAll(async () => {
			// The edition is the premise of every assertion below. Enterprise REQUIRES ee/dist: a
			// module that failed to register must fail this suite, never skip it into community.
			const state = editionState();
			if (edition === "enterprise") {
				expect(
					state,
					"ee/dist/index.js must be built (`pnpm -F @alethia/ee build`) — the enterprise edition did not register",
				).toEqual({ kind: "enterprise" });
			} else {
				expect(state).toEqual({ kind: "community", reason: "configured" });
			}

			// The wrapper's mocks are the ones this body expects (see the header).
			h.path = "/probe/~/rpc";
			h.user = "probe-user";
			h.sessionOrg = "probe-org";
			expect((await headers()).get(ORG_PATH_HEADER)).toBe("/probe/~/rpc");
			expect(await getOwnerScope()).toEqual({ userId: "probe-user", sessionId: "s", activeOrgId: "probe-org" });

			const db = getServiceDb();
			await seedAuthz();
			await db.insert(user).values(USERS.map((id) => ({ id, email: `it-6113-${id}@example.test` })));
			await db.insert(organization).values([
				{ id: ORG_X, name: SLUG_X, slug: SLUG_X },
				{ id: ORG_Y, name: SLUG_Y, slug: SLUG_Y },
			]);
			await db.insert(member).values([
				{ organizationId: ORG_X, userId: U, role: "viewer" },
				{ organizationId: ORG_Y, userId: U, role: "viewer" },
				{ organizationId: ORG_X, userId: V, role: "viewer" },
				{ organizationId: ORG_X, userId: W, role: "admin" },
				{ organizationId: ORG_Y, userId: W, role: "admin" },
			]);
			// What signup writes for every user (`lib/auth/index.ts`): owner of their own personal scope.
			// Community serves every org address from that scope, so without it the PDP refuses there.
			for (const id of USERS) await ensureMemberGrant(id, id, "owner");
			await ensureMemberGrant(ORG_X, U, "viewer");
			await ensureMemberGrant(ORG_Y, U, "viewer");
			await ensureMemberGrant(ORG_X, V, "viewer");
			await ensureMemberGrant(ORG_X, W, "admin");
			await ensureMemberGrant(ORG_Y, W, "admin");

			// Each carries an org-level verification waiver, which `evidence.waivers` lists (#7488).
			const waiver = { controls: ["KEYLESS-001"], reason: "tenancy marker", by: "w@example.test" };
			seeded.jobX = await seedJob(W, ORG_X, { verify_override: waiver });
			seeded.jobY = await seedJob(W, ORG_Y, { verify_override: waiver });

			// #6118: both orgs on a live Team plan, so `overview.alerts` (which answers no rows to a
			// plan without alerting) has rows to mark, and one delivery in each org's ledger.
			await db.insert(organizationBilling).values([
				{ organizationId: ORG_X, plan: "pro", status: "active" },
				{ organizationId: ORG_Y, plan: "pro", status: "active" },
			]);
			const deliveries = await db
				.insert(alertDeliveries)
				.values([
					{ org_id: ORG_X, event_key: "job.failed", context: { title: "it-6118 X" }, status: "sent" },
					{ org_id: ORG_Y, event_key: "job.failed", context: { title: "it-6118 Y" }, status: "sent" },
				])
				.returning({ id: alertDeliveries.id, org: alertDeliveries.org_id });
			seeded.deliveryX = deliveries.find((d) => d.org === ORG_X)?.id ?? "";
			seeded.deliveryY = deliveries.find((d) => d.org === ORG_Y)?.id ?? "";
			expect(seeded.deliveryX && seeded.deliveryY).toBeTruthy();

			// #6125: one policy and one channel per org (W authors), the Alerts hub's list markers. Each
			// rule also has one open alert (the bell's `alerts.feed` marker) and one delivery it sent
			// (the `alerts.ruleStats` marker: a rule that sent nothing is absent from the stats).
			const seedAlerting = async (orgId: string): Promise<{ rule: string; channel: string; alert: string }> => {
				const [rule] = await db
					.insert(alertRules)
					.values({ org_id: orgId, name: `it-6125 ${orgId.slice(0, 8)}`, event_patterns: ["system.deploy.failed"], created_by: W })
					.returning({ id: alertRules.id });
				const [channel] = await db
					.insert(alertChannels)
					.values({ org_id: orgId, type: "email", name: `it-6125 ${orgId.slice(0, 8)}`, created_by: W })
					.returning({ id: alertChannels.id });
				const [alert] = await db
					.insert(alerts)
					.values({
						org_id: orgId,
						rule_id: rule.id,
						rule_key: rule.id,
						signal: "system.deploy.failed",
						subject_key: `it-6125:${orgId}`,
						severity: "warning",
						title: `it-6125 ${orgId.slice(0, 8)}`,
						context: { title: `it-6125 ${orgId.slice(0, 8)}` },
					})
					.returning({ id: alerts.id });
				await db.insert(alertDeliveries).values({
					org_id: orgId,
					rule_id: rule.id,
					alert_id: alert.id,
					event_key: "system.deploy.failed",
					context: { title: `it-6125 ${orgId.slice(0, 8)}` },
					status: "sent",
				});
				return { rule: rule.id, channel: channel.id, alert: alert.id };
			};
			({ rule: seeded.ruleX, channel: seeded.channelX, alert: seeded.alertX } = await seedAlerting(ORG_X));
			({ rule: seeded.ruleY, channel: seeded.channelY, alert: seeded.alertY } = await seedAlerting(ORG_Y));

			// #6123: one self runner per org, registered by W — U reaches each only through the org arm.
			const seededRunners = await db
				.insert(runners)
				.values([
					{ user_id: W, org_id: ORG_X, name: `it-6123-x-${ORG_X.slice(0, 6)}`, operator: "self", provisioning: "registered", token_hash: `it-6123-${randomUUID()}` },
					{ user_id: W, org_id: ORG_Y, name: `it-6123-y-${ORG_Y.slice(0, 6)}`, operator: "self", provisioning: "registered", token_hash: `it-6123-${randomUUID()}` },
				])
				.returning({ id: runners.id, org: runners.org_id });
			seeded.runnerX = seededRunners.find((r) => r.org === ORG_X)?.id ?? "";
			seeded.runnerY = seededRunners.find((r) => r.org === ORG_Y)?.id ?? "";
			expect(seeded.runnerX && seeded.runnerY).toBeTruthy();

			// One project per org under the same slug, each with its default environment (W authors).
			const seedProject = async (orgId: string): Promise<{ project: string; env: string; cluster: string }> => {
				const [p] = await db
					.insert(projects)
					.values({
						user_id: W,
						org_id: orgId,
						project_name: `it-6114-${orgId.slice(0, 8)}`,
						slug: PROJECT_SLUG,
						region: "eu-west-1",
						iac_version: "1.0.0",
					})
					.returning({ id: projects.id });
				// Placed on a Fabric, as every environment the app creates is (the BYO-IaC read resolves it).
				const [f] = await db
					.insert(projectFabrics)
					.values({ project_id: p.id, user_id: W, org_id: orgId, name: "prod", status: "DRAFT" })
					.returning({ id: projectFabrics.id });
				const [e] = await db
					.insert(projectEnvironments)
					.values({
						project_id: p.id,
						user_id: W,
						name: "prod",
						status: "DRAFT",
						is_default: true,
						fabric_id: f.id,
					})
					.returning({ id: projectEnvironments.id });
				// #6122: a cluster under management — its environment has a live deployment (the stamp a
				// DEPLOY success writes), while a plan holds it in DRAFT.
				await db
					.update(projectEnvironments)
					.set({ last_deployed_at: new Date("2026-01-01T00:00:00Z") })
					.where(eq(projectEnvironments.id, e.id));
				const [c] = await db
					.insert(projectCluster)
					.values({ project_id: p.id, environment_id: e.id, status: "ACTIVE", cluster_name: `it-6122-${orgId.slice(0, 8)}` })
					.returning({ id: projectCluster.id });
				return { project: p.id, env: e.id, cluster: c.id };
			};
			({ project: seeded.projectX, env: seeded.envX, cluster: seeded.clusterX } = await seedProject(ORG_X));
			({ project: seeded.projectY, env: seeded.envY, cluster: seeded.clusterY } = await seedProject(ORG_Y));

			// One ORG-scoped cloud identity per org (W authors; visible to the org, #6119), each with one
			// inventory region whose name marks which org's identity answered.
			const seedIdentity = async (orgId: string, org: Org): Promise<string> => {
				const [ci] = await db
					.insert(cloudIdentities)
					.values({
						user_id: W,
						org_id: orgId,
						scope: "org",
						provider: "aws",
						name: `it-6119-${org}`,
						// A configured account (a role ARN was submitted), so the connectors board lists it
						// (#6124) — a bare placeholder is filtered out as never-configured.
						credentials: { role_arn: `arn:aws:iam::123456789012:role/it-6124-${org}` },
						// Verified (#7110): `runners.deployableAccounts` lists only accounts a deploy can use.
						is_verified: true,
						status: "connected",
					})
					.returning({ id: cloudIdentities.id });
				await db.insert(cloudRegions).values({ cloud_identity_id: ci.id, provider: "aws", native_id: regionOf(org) });
				return ci.id;
			};
			seeded.identityX = await seedIdentity(ORG_X, "x");
			seeded.identityY = await seedIdentity(ORG_Y, "y");

			// Support cases are the one marker U authors. A viewer sees only cases they opened (the
			// requester arm) — so a W-authored case would be invisible to U at BOTH addresses and prove
			// nothing. The policy is org-scoped FIRST (`org_id = current_org AND (…)`,
			// programmables.sql), so U's case in X must still not appear at Y: that is the org arm.
			const seedCase = async (orgId: string): Promise<string> => {
				const row: typeof supportCases.$inferInsert = {
					user_id: U,
					org_id: orgId,
					type: "technical",
					category: "other",
					severity: "normal",
					status: "open",
					subject: `it-6114 ${orgId.slice(0, 8)}`,
					context: {},
					contact: { notifyEmail: "it-6114@example.test", channel: "email" },
					last_author_type: "customer",
				};
				const [c] = await db.insert(supportCases).values(row).returning({ id: supportCases.id });
				return c.id;
			};
			seeded.caseX = await seedCase(ORG_X);
			seeded.caseY = await seedCase(ORG_Y);

			// A job on each org's project: the addressed `jobs.project` read needs one (#6121).
			seeded.projectJobX = await seedJob(W, ORG_X, { project_id: seeded.projectX });
			seeded.projectJobY = await seedJob(W, ORG_Y, { project_id: seeded.projectY });
			// #6131: a repository scan per org, as `/~/new` queues one — project-less, no digest yet. The
			// caller started them: a colleague's scan is readable only when the org's GitHub App reads its
			// repository (lib/proposals/scan-access.ts; tests/integration/mcp-create-project.test.ts), and
			// this file is about the org the read is addressed to, not that rule.
			seeded.scanJobX = await seedJob(U, ORG_X, { job_type: "ANALYZE_REPO" });
			seeded.scanJobY = await seedJob(U, ORG_Y, { job_type: "ANALYZE_REPO" });
			// #6874: a proposal open on each org's project, W's, still scanning — the board's proposal
			// read addresses it by the project. It goes with the project (ON DELETE CASCADE).
			const seedProposal = async (orgId: string, projectId: string): Promise<string> => {
				const [p] = await db
					.insert(designProposals)
					.values({ org_id: orgId, project_id: projectId, origin: "scan", status: "scanning", created_by: W })
					.returning({ id: designProposals.id });
				return p.id;
			};
			seeded.proposalX = await seedProposal(ORG_X, seeded.projectX);
			seeded.proposalY = await seedProposal(ORG_Y, seeded.projectY);
			// #6129's markers: a team and a custom role in each org, and an org-wide viewer grant to
			// each team — so the teams, roles, grants and grant-option reads each carry a row that
			// names its org. A team grant counts toward no role's member count.
			const seedPeople = async (orgId: string, org: Org): Promise<{ team: string; role: string }> => {
				const [t] = await db
					.insert(team)
					.values({ name: `it-6129-team-${org}`, organizationId: orgId })
					.returning({ id: team.id });
				const [r] = await db
					.insert(role)
					.values({ organization_id: orgId, name: `it-6129-role-${org}`, is_builtin: false })
					.returning({ id: role.id });
				await db.insert(grants).values({
					org_id: orgId,
					principal_type: "team",
					principal_id: t.id,
					effect: "allow",
					role_id: BUILTIN_ROLE_IDS.viewer,
					resource_type: "org",
				});
				return { team: t.id, role: r.id };
			};
			({ team: seeded.teamX, role: seeded.roleX } = await seedPeople(ORG_X, "x"));
			({ team: seeded.teamY, role: seeded.roleY } = await seedPeople(ORG_Y, "y"));
			// #6129 part 2's markers: an SSO provider, a classification dimension with one value pinned
			// to the org's project, and one recorded Activity-log entry — each W's, in each org.
			const seedSettings = async (orgId: string, org: Org): Promise<{ sso: string; dimension: string; value: string }> => {
				const [sp] = await db
					.insert(ssoProvider)
					.values({
						issuer: `https://it-6129-${org}.example.test`,
						domain: `it-6129-${org}-${orgId.slice(0, 8)}.example.test`,
						providerId: `it-6129-${org}-${orgId.slice(0, 8)}`,
						oidcConfig: JSON.stringify({ clientId: `it-6129-${org}` }),
						userId: W,
						organizationId: orgId,
					})
					.returning({ id: ssoProvider.id });
				const [d] = await db
					.insert(classificationDimension)
					.values({ org_id: orgId, created_by: W, key: `it-6129-${org}`, label: `It 6129 ${org}` })
					.returning({ id: classificationDimension.id });
				const [v] = await db
					.insert(classificationValue)
					.values({ org_id: orgId, dimension_id: d.id, value: `v-${org}`, label: `V ${org}` })
					.returning({ id: classificationValue.id });
				await db.insert(classificationAssignment).values({
					org_id: orgId,
					dimension_id: d.id,
					value_id: v.id,
					resource_kind: "project",
					resource_id: org === "x" ? seeded.projectX : seeded.projectY,
					assigned_by: W,
				});
				await db.insert(authzActivityLog).values({
					org_id: orgId,
					actor_id: W,
					action: "edit",
					resource_type: "project",
					resource_id: org === "x" ? seeded.activityX : seeded.activityY,
					decision: true,
				});
				return { sso: sp.id, dimension: d.id, value: v.id };
			};
			({ sso: seeded.ssoX, dimension: seeded.dimensionX, value: seeded.valueX } = await seedSettings(ORG_X, "x"));
			({ sso: seeded.ssoY, dimension: seeded.dimensionY, value: seeded.valueY } = await seedSettings(ORG_Y, "y"));
			// AGT-L2's markers. An approval per org on its project's default environment — decided, so its
			// read needs no plan binding — and a distinct request TTL in each org's agent policy. And one
			// connected agent of U per org: a grant is its own person's, so U must hold it to see it.
			const seedAgents = async (orgId: string, org: Org): Promise<{ approval: string; plan: string; grant: string }> => {
				const env = org === "x" ? seeded.envX : seeded.envY;
				const project = org === "x" ? seeded.projectX : seeded.projectY;
				const plan = await seedJob(W, orgId, {
					project_id: project,
					environment_id: env,
					status: "SUCCESS",
					plan_sha256: "a2".repeat(32),
				});
				const [a] = await db
					.insert(applyApprovals)
					.values({
						org_id: orgId,
						project_id: project,
						environment_id: env,
						operation: "deploy",
						plan_job_id: plan,
						plan_sha256: "a2".repeat(32),
						requester_user_id: W,
						requester_credential: "cli_session",
						status: "rejected",
						approver_user_id: W,
						decided_at: new Date(),
						expires_at: new Date(Date.now() + 60 * 60_000),
					})
					.returning({ id: applyApprovals.id });
				await db.insert(orgAgentPolicy).values({ org_id: orgId, approval_ttl_minutes: org === "x" ? 15 : 240 });
				// The exception limit (#10095 S4): X allows 48 hours, Y 720 — each org's marker.
				await db.insert(orgExceptionPolicy).values({ org_id: orgId, max_hours: org === "x" ? 48 : 720 });
				const clientId = `https://it-agt-l2-${org}-${orgId.slice(0, 8)}.example.test/client.json`;
				await db.insert(oauthClient).values({ clientId, name: `it-agt-l2-${org}`, redirectUris: ["https://example.test/cb"] });
				const [c] = await db
					.insert(oauthConsent)
					.values({ clientId, userId: U, scopes: ["openid", "read"] })
					.returning({ id: oauthConsent.id });
				const [g] = await db
					.insert(agentOauthGrants)
					.values({ consent_id: c.id, org_id: orgId, user_id: U, client_id: clientId, scopes: ["read"] })
					.returning({ id: agentOauthGrants.id });
				return { approval: a.id, plan, grant: g.id };
			};
			({ approval: seeded.approvalX, plan: seeded.approvalPlanX, grant: seeded.grantX } = await seedAgents(ORG_X, "x"));
			({ approval: seeded.approvalY, plan: seeded.approvalPlanY, grant: seeded.grantY } = await seedAgents(ORG_Y, "y"));
			// #6127's markers, on the billing records #6118 seeded above (both on a live Team plan): an AI
			// cap and a distinct paid period per org; then one invoice per org, billed to
			// that org's own Stripe customer (the invoice list shows no other), and one more project in X.
			// U's `manage_billing` in X is granted per read (`billingAdminInX`), never suite-wide.
			await db
				.update(organizationBilling)
				.set({ aiOrgWeeklyCapCredits: 1111, stripeCustomerId: `cus_it6127_x_${ORG_X.slice(0, 8)}`, currentPeriodStart: X_PERIOD.start, currentPeriodEnd: X_PERIOD.end })
				.where(eq(organizationBilling.organizationId, ORG_X));
			await db
				.update(organizationBilling)
				.set({ aiOrgWeeklyCapCredits: 2222, stripeCustomerId: `cus_it6127_y_${ORG_Y.slice(0, 8)}`, currentPeriodStart: Y_PERIOD.start, currentPeriodEnd: Y_PERIOD.end })
				.where(eq(organizationBilling.organizationId, ORG_Y));
			await db.insert(invoice).values([
				{ organizationId: ORG_X, stripeInvoiceId: `in_it6127_x_${ORG_X.slice(0, 8)}`, stripeCustomerId: `cus_it6127_x_${ORG_X.slice(0, 8)}`, number: "IT-6127-X", facturaStatus: "issued", pdfKey: "test/IT-6127-X.pdf", status: "paid", amountTotal: 100, currency: "usd", paidAt: X_PERIOD.start },
				{ organizationId: ORG_Y, stripeInvoiceId: `in_it6127_y_${ORG_Y.slice(0, 8)}`, stripeCustomerId: `cus_it6127_y_${ORG_Y.slice(0, 8)}`, number: "IT-6127-Y", facturaStatus: "issued", pdfKey: "test/IT-6127-Y.pdf", status: "paid", amountTotal: 200, currency: "usd", paidAt: Y_PERIOD.start },
			]);
			await db.insert(projects).values({
				id: USAGE_PROJECT_X,
				user_id: W,
				org_id: ORG_X,
				project_name: `it-6127-${USAGE_PROJECT_X.slice(0, 8)}`,
				region: "eu-west-1",
				iac_version: "1.0.0",
			});
			// Each feature's own markers (./rpc-tenancy/fixtures/<feature>.ts `seed`), in registry order,
			// over the shared world seeded above.
			await seedFeatures(world());

			// The stamp is the premise of the markers; read it back rather than trust the insert.
			const stamped = await db
				.select({ id: jobs.id, org: jobs.org_id })
				.from(jobs)
				.where(inArray(jobs.id, [seeded.jobX, seeded.jobY]));
			expect(new Map(stamped.map((r) => [r.id, r.org]))).toEqual(
				new Map([
					[seeded.jobX, ORG_X],
					[seeded.jobY, ORG_Y],
				]),
			);

			// THE CLOCK IS FROZEN for the assertions (only `Date`; timers stay real). Each one deep-equals
			// two reads made a moment apart, and a read that reports "up to now" — the managed runners'
			// provisioned hours bill an open session up to the read (#6123) — would differ between them by
			// the milliseconds in between, whatever another suite left running. Rounding would only move
			// that to a boundary; one instant for the whole suite removes it.
			vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
		});

		afterAll(async () => {
			vi.useRealTimers();
			// Each feature's own rows first (reverse registry order): a feature's row may hold a
			// reference the shared rows below would otherwise be refused deletion over.
			await cleanupFeatures(world());
			const db = getServiceDb();
			await db.delete(jobs).where(inArray(jobs.org_id, [ORG_X, ORG_Y]));
			await db.delete(alertDeliveries).where(inArray(alertDeliveries.org_id, [ORG_X, ORG_Y]));
			await db.delete(alerts).where(inArray(alerts.org_id, [ORG_X, ORG_Y]));
			await db.delete(alertRules).where(inArray(alertRules.org_id, [ORG_X, ORG_Y]));
			await db.delete(alertChannels).where(inArray(alertChannels.org_id, [ORG_X, ORG_Y]));
			await db.delete(runners).where(inArray(runners.org_id, [ORG_X, ORG_Y]));
			await db.delete(organizationBilling).where(inArray(organizationBilling.organizationId, [ORG_X, ORG_Y]));
			await db.delete(supportCases).where(inArray(supportCases.org_id, [ORG_X, ORG_Y]));
			const seededProjects = [seeded.projectX, seeded.projectY].filter((id) => id !== "");
			if (seededProjects.length > 0) {
				await db.delete(projectEnvironments).where(inArray(projectEnvironments.project_id, seededProjects));
				await db.delete(projectFabrics).where(inArray(projectFabrics.project_id, seededProjects));
				await db.delete(projects).where(inArray(projects.id, seededProjects));
			}
			// Inventory rows cascade with their identity.
			await db.delete(cloudIdentities).where(inArray(cloudIdentities.org_id, [ORG_X, ORG_Y]));
			await db.delete(projects).where(eq(projects.id, USAGE_PROJECT_X));
			await purgeRetainedRows([ORG_X, ORG_Y]);
			await purgeAuthzActivityLog(inArray(authzActivityLog.org_id, [ORG_X, ORG_Y, ...USERS]));
			await db.delete(grants).where(inArray(grants.org_id, [ORG_X, ORG_Y, ...USERS]));
			// Claim groups (ssoGroupMapping's) cascade with their SSO provider, below.
			await db.delete(team).where(inArray(team.organizationId, [ORG_X, ORG_Y]));
			// Values and assignments cascade with their dimension.
			await db.delete(classificationDimension).where(inArray(classificationDimension.org_id, [ORG_X, ORG_Y]));
			await db.delete(ssoProvider).where(inArray(ssoProvider.organizationId, [ORG_X, ORG_Y]));
			await db.delete(role).where(inArray(role.organization_id, [ORG_X, ORG_Y]));
			await db.delete(orgAgentPolicy).where(inArray(orgAgentPolicy.org_id, [ORG_X, ORG_Y]));
			await db.delete(orgExceptionPolicy).where(inArray(orgExceptionPolicy.org_id, [ORG_X, ORG_Y]));
			await db.delete(agentOauthGrants).where(inArray(agentOauthGrants.org_id, [ORG_X, ORG_Y]));
			await db.delete(oauthConsent).where(eq(oauthConsent.userId, U));
			await db.delete(oauthClient).where(like(oauthClient.clientId, "https://it-agt-l2-%"));
			await db.delete(member).where(inArray(member.organizationId, [ORG_X, ORG_Y]));
			await db.delete(organization).where(inArray(organization.id, [ORG_X, ORG_Y]));
			await db.delete(user).where(inArray(user.id, USERS));
			await db.delete(jobs).where(eq(jobs.user_id, W));
		});

		describe("the fixture map covers the router exactly", () => {
			it("every procedure in the router has a tenancy fixture", () => {
				const missing = PATHS.filter((path) => !(path in FIXTURES))
					.map((path) => `${path}: a new read procedure must prove its tenancy here (a fixture in tests/integration/rpc-tenancy/fixtures/<feature>.ts)`);
				expect(missing).toEqual([]);
			});

			it("every fixture names a procedure that is in the router", () => {
				const paths = new Set(PATHS);
				expect(Object.keys(FIXTURES).filter((path) => !paths.has(path))).toEqual([]);
			});

			it("every feature file under rpc-tenancy/fixtures is in the registry, under its namespace", () => {
				expect(registryProblems()).toEqual([]);
			});
		});

		/**
		 * A `by-id` read's claim at an address on `address`: whatever the session, the outcome for each
		 * org's row is the same, and only the addressed org's own row is revealed (enterprise) — none in
		 * community, where every org address is the caller's personal scope.
		 */
		async function expectByIdBounded(
			call: (path: string, req: RpcTenancyRequest, input: unknown) => Promise<Outcome>,
			path: string,
			fixture: Extract<Fixture, { kind: "by-id" }>,
			address: Org,
		): Promise<void> {
			const slug = address === "x" ? SLUG_X : SLUG_Y;
			const here = address === "x" ? ORG_X : ORG_Y;
			const elsewhere = address === "x" ? ORG_Y : ORG_X;
			const other: Org = address === "x" ? "y" : "x";
			const revealed: Record<Org, boolean> = { x: false, y: false };
			for (const org of [address, other]) {
				const input = fixture.input(seeded, org);
				const [mismatched, matched] = await asFixtureCaller(fixture, async (): Promise<[Outcome, Outcome]> => [
					await call(path, { path: rpcPath(slug, path), user: U, sessionOrg: elsewhere }, input),
					await call(path, { path: rpcPath(slug, path), user: U, sessionOrg: here }, input),
				]);
				expect(summary(mismatched), `${path} for ${org}'s row: the session changed the outcome`).toEqual(summary(matched));
				revealed[org] = mismatched.ok && fixture.reveals(mismatched.value, seeded, org);
			}
			expect(revealed).toEqual(
				edition === "enterprise" ? { [address]: true, [other]: false } : { x: false, y: false },
			);
		}

		/**
		 * Runs a fixture's calls as its caller: U, or — for a billing-admin read (`billingAdminInX`) — U
		 * as owner of X for THESE calls only, put back to viewer afterwards, so the grant cannot leak
		 * into any other fixture's answer (#6209 review).
		 */
		async function asFixtureCaller<T>(fixture: Fixture, fn: () => Promise<T>): Promise<T> {
			const orgs =
				(fixture.kind === "gated" || fixture.kind === "by-id") && fixture.ownerOfBoth
					? [ORG_X, ORG_Y]
					: fixture.kind === "gated" && fixture.billingAdminInX
						? [ORG_X]
						: [];
			if (orgs.length === 0) return fn();
			for (const org of orgs) await ensureMemberGrant(org, U, "owner");
			try {
				return await fn();
			} finally {
				for (const org of orgs) await ensureMemberGrant(org, U, "viewer");
			}
		}

		describe.each(ENTRY_POINTS)("through %s", (_label, call) => {
			it.each(PATHS)("%s — the address beats the session (session X, address Y ≡ session Y, address Y)", async (path) => {
				const fixture = FIXTURES[path];
				if (!fixture) throw new Error(`${path} has no fixture`);
				if (fixture.kind === "by-id") return expectByIdBounded(call, path, fixture, "y");
				const [mismatched, matched] = await asFixtureCaller(fixture, async (): Promise<[Outcome, Outcome]> => [
					await call(path, { path: rpcPath(SLUG_Y, path), user: U, sessionOrg: ORG_X }, fixture.input),
					await call(path, { path: rpcPath(SLUG_Y, path), user: U, sessionOrg: ORG_Y }, fixture.input),
				]);
				const gated = fixture;
				if (gated.kind === "gated") {
					expect(outcomeOf(mismatched), `${path} (${gated.reason})`).toEqual(outcomeOf(matched));
					if (gated.enterprise && edition === "enterprise") {
						expect(codeOf(mismatched), `${path} at Y`).toBe(gated.enterprise.y);
					}
					if (gated.markers && edition === "enterprise" && mismatched.ok) {
						expect(gated.markers(mismatched.value, seeded)).toEqual({ x: false, y: gated.enterprise?.y === "ok" });
					}
					return;
				}
				expect(mismatched.ok, `session X / address Y failed: ${String(mismatched.ok ? "" : mismatched.error)}`).toBe(true);
				expect(matched.ok).toBe(true);
				if (!mismatched.ok || !matched.ok) return;
				if (mismatched.status !== undefined) expect(mismatched.status).toBe(200);
				expect(comparable(fixture, mismatched.value)).toEqual(comparable(fixture, matched.value));

				if (fixture.kind === "not-org-scoped") {
					// Its honest claim: the org in the address does not change the answer either.
					const elsewhere = await call(path, { path: rpcPath(SLUG_X, path), user: U, sessionOrg: ORG_Y }, fixture.input);
					expect(elsewhere.ok).toBe(true);
					if (elsewhere.ok) expect(elsewhere.value, `${path} (${fixture.reason}) differs between X and Y`).toEqual(mismatched.value);
					return;
				}
				if (fixture.kind === "gated") throw new Error(`${path}: a gated fixture is asserted above`);
				const markers = fixture.markers(mismatched.value, seeded);
				if (edition === "enterprise") {
					// The multi-tenant answer: Y's rows, and nothing of X's.
					expect(markers).toEqual({ x: false, y: true });
				} else {
					// What COMMUNITY means: single-tenant. `currentActor()`'s arm 2 (lib/authz/guard.ts)
					// resolves every org address the caller is a member of to the PERSONAL scope, so U's
					// org-arm rows are U's own — and the markers, authored by W, are in neither.
					expect(markers).toEqual({ x: false, y: false });
				}
			});

			it.each(PATHS)("%s — the address beats the session the other way round (session Y, address X)", async (path) => {
				const fixture = FIXTURES[path];
				if (!fixture) throw new Error(`${path} has no fixture`);
				if (fixture.kind === "by-id") return expectByIdBounded(call, path, fixture, "x");
				const [mismatched, matched] = await asFixtureCaller(fixture, async (): Promise<[Outcome, Outcome]> => [
					await call(path, { path: rpcPath(SLUG_X, path), user: U, sessionOrg: ORG_Y }, fixture.input),
					await call(path, { path: rpcPath(SLUG_X, path), user: U, sessionOrg: ORG_X }, fixture.input),
				]);
				const gated = fixture;
				if (gated.kind === "gated") {
					expect(outcomeOf(mismatched), `${path} (${gated.reason})`).toEqual(outcomeOf(matched));
					if (gated.enterprise && edition === "enterprise") {
						expect(codeOf(mismatched), `${path} at X`).toBe(gated.enterprise.x);
					}
					if (gated.markers && edition === "enterprise" && mismatched.ok) {
						expect(gated.markers(mismatched.value, seeded)).toEqual({ x: true, y: false });
					}
					return;
				}
				expect(mismatched.ok && matched.ok).toBe(true);
				if (!mismatched.ok || !matched.ok) return;
				expect(comparable(fixture, mismatched.value)).toEqual(comparable(fixture, matched.value));
				if (fixture.kind === "not-org-scoped") return; // equality above is its whole claim here
				if (fixture.kind === "gated") throw new Error(`${path}: a gated fixture is asserted above`);
				expect(fixture.markers(mismatched.value, seeded)).toEqual(
					edition === "enterprise" ? { x: true, y: false } : { x: false, y: false },
				);
			});

			it.each(PATHS)("%s — a non-member addressing Y gets a 404, never Y's rows nor X's", async (path) => {
				const outcome = await call(
					path,
					{ path: rpcPath(SLUG_Y, path), user: V, sessionOrg: ORG_X },
					inputFor(FIXTURES[path], seeded, "y"),
				);
				expect(outcome.ok, "a non-member was SERVED").toBe(false);
				if (outcome.ok) return;
				if (call === viaRoute) expect(outcome.status).toBe(404);
				else expect(isNotFound(outcome.error), `not a 404: ${String(outcome.error)}`).toBe(true);
			});
		});

		// #6130 — a support case can carry sensitive customer text, so its by-id read is held to the
		// tiered policy INSIDE an org as well as across orgs: the requester and the org's
		// owners/admins (`manage_support`) read it; a teammate who is neither gets the same NOT_FOUND
		// a case that never existed gets. U opened `caseX`; V is a viewer of X; W is X's admin.
		describe.each(ENTRY_POINTS)("#6130 support.case by id, inside the org — through %s", (_label, call) => {
			const read = (user: string, id: string) =>
				call("support.case", { path: rpcPath(SLUG_X, "support.case"), user, sessionOrg: ORG_X }, { id });

			it("a teammate who did not open the case and cannot manage support gets NOT_FOUND", async () => {
				const outcome = await read(V, seeded.caseX);
				expect(summary(outcome)).toEqual({ ok: false, code: "NOT_FOUND" });
			});

			it("the requester and an admin (manage_support) read it — in the multi-tenant edition", async () => {
				const requester = await read(U, seeded.caseX);
				const admin = await read(W, seeded.caseX);
				if (edition === "enterprise") {
					expect(requester.ok && isCase(requester.value, seeded.caseX)).toBe(true);
					expect(admin.ok && isCase(admin.value, seeded.caseX)).toBe(true);
				} else {
					// Community serves every org address from the caller's personal scope, where no
					// org case is visible to anybody.
					expect(summary(requester)).toEqual({ ok: false, code: "NOT_FOUND" });
					expect(summary(admin)).toEqual({ ok: false, code: "NOT_FOUND" });
				}
			});

			it("an id that is not a case id at all reads the same as a case you cannot see", async () => {
				const outcome = await read(U, randomUUID());
				expect(summary(outcome)).toEqual({ ok: false, code: "NOT_FOUND" });
			});
		});
	});
}
