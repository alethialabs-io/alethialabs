// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { accountRouter } from "@/lib/rpc/procedures/account";
import { activityRouter } from "@/lib/rpc/procedures/activity";
import { agentsRouter } from "@/lib/rpc/procedures/agents";
import { alertsRouter } from "@/lib/rpc/procedures/alerts";
import { approvalsRouter } from "@/lib/rpc/procedures/approvals";
import { auditStreamRouter } from "@/lib/rpc/procedures/audit-stream";
import { billingRouter } from "@/lib/rpc/procedures/billing";
import { canvasRouter } from "@/lib/rpc/procedures/canvas";
import { classificationRouter } from "@/lib/rpc/procedures/classification";
import { clustersRouter } from "@/lib/rpc/procedures/clusters";
import { connectorsRouter } from "@/lib/rpc/procedures/connectors";
import { deletionRouter } from "@/lib/rpc/procedures/deletion";
import { environmentsRouter } from "@/lib/rpc/procedures/environments";
import { evidenceRouter } from "@/lib/rpc/procedures/evidence";
import { giftsRouter } from "@/lib/rpc/procedures/gifts";
import { jobsRouter } from "@/lib/rpc/procedures/jobs";
import { membersRouter } from "@/lib/rpc/procedures/members";
import { notificationsRouter } from "@/lib/rpc/procedures/notifications";
import { overviewRouter } from "@/lib/rpc/procedures/overview";
import { projectsRouter } from "@/lib/rpc/procedures/projects";
import { proposalsRouter } from "@/lib/rpc/procedures/proposals";
import { runnersRouter } from "@/lib/rpc/procedures/runners";
import { scimRouter } from "@/lib/rpc/procedures/scim";
import { settingsRouter } from "@/lib/rpc/procedures/settings";
import { signInPolicyRouter } from "@/lib/rpc/procedures/sign-in-policy";
import { ssoRouter } from "@/lib/rpc/procedures/sso";
import { ssoEnforcementRouter } from "@/lib/rpc/procedures/sso-enforcement";
import { ssoGroupMappingRouter } from "@/lib/rpc/procedures/sso-group-mapping";
import { supportRouter } from "@/lib/rpc/procedures/support";
import { usageRouter } from "@/lib/rpc/procedures/usage";
import { workspaceRouter } from "@/lib/rpc/procedures/workspace";

/**
 * The console's read router (ADR 0005 D1). One sub-router per domain, each in its own file owned by
 * one board lane, so lanes add procedures without ever editing this file (stress test R10).
 */
export const router = {
	account: accountRouter,
	activity: activityRouter,
	agents: agentsRouter,
	alerts: alertsRouter,
	approvals: approvalsRouter,
	auditStream: auditStreamRouter,
	billing: billingRouter,
	canvas: canvasRouter,
	classification: classificationRouter,
	clusters: clustersRouter,
	connectors: connectorsRouter,
	deletion: deletionRouter,
	environments: environmentsRouter,
	evidence: evidenceRouter,
	gifts: giftsRouter,
	jobs: jobsRouter,
	members: membersRouter,
	notifications: notificationsRouter,
	overview: overviewRouter,
	projects: projectsRouter,
	proposals: proposalsRouter,
	runners: runnersRouter,
	scim: scimRouter,
	settings: settingsRouter,
	signInPolicy: signInPolicyRouter,
	sso: ssoRouter,
	ssoEnforcement: ssoEnforcementRouter,
	ssoGroupMapping: ssoGroupMappingRouter,
	support: supportRouter,
	usage: usageRouter,
	workspace: workspaceRouter,
};

/** The router's type — the only thing the browser imports from the server side. */
export type AppRouter = typeof router;
