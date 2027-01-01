// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type React from "react";
import { HydrationBoundary, type Query, dehydrate } from "@tanstack/react-query";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { resolveOrgScope } from "@/app/server/actions/resolve";
import { getPdp } from "@/lib/authz";
import type { Actor } from "@/lib/authz/types";
import { currentActor } from "@/lib/authz/guard";
import { classifyOrgScopeFailure } from "@/lib/auth/org-scope-failure";
import { getOwner } from "@/lib/auth/owner";
import { signInHref } from "@/lib/auth/sign-in-href";
import { ORG_PATH_HEADER } from "@/lib/authz/org-path";
import { getInstanceEdition } from "@/lib/edition/instance-edition";
import { getQueryClient } from "@/lib/query/client";
import { orgHasSelfRunners } from "@/lib/queries/runner-capabilities";
import { serverOrpc } from "@/lib/rpc/server";
import { AppShell } from "@/components/shell/app-shell";
import { offersPlanPurchase, shellEditionOf } from "@/components/shell/shell-edition";
import { UpgradeSheetProvider } from "@/components/org/upgrade-sheet-provider";
import { StaffTestOrgToolbar } from "@/components/test-org/staff-test-org-toolbar";
import { GiftNoticeBar } from "@/components/gifts/banners/gift-notice-bar";
import { EnterpriseNoticeBar } from "@/components/enterprise/enterprise-notice-bar";
import { LicenseNoticeBar } from "@/components/settings/license/license-notice-bar";
import { licenseManagementFor } from "@/lib/license/manage";
import { type LicenseNotice, licenseNoticeFor } from "@/lib/license/notice";
import type { InstanceEdition } from "@/types/edition.types";
import { type EnterpriseNotice, enterpriseNoticeFor } from "@/lib/enterprise-plan/notice";
import { readEnterpriseStanding } from "@/lib/enterprise-plan/standing";
import { deploymentMode, isBillingConfigured } from "@/lib/billing/config";
import { type GiftNotice, readGiftNotice } from "@/lib/gifts/banner";

/**
 * Whether a cached query is one of the shell reads this layout prefetched, and settled. The server
 * QueryClient is one per request (`cache()`), shared with the page below, so without this filter the
 * layout would also hand down whatever the page happened to have in flight at that instant.
 */
function isShellRead(query: Query): boolean {
	const [path] = query.queryKey;
	return (
		query.state.status === "success" &&
		Array.isArray(path) &&
		(path[0] === "workspace" || (path[0] === "notifications" && path[1] === "mark"))
	);
}

/**
 * Sign-in, coming back to the address this request is for. A layout is not given the path, so it
 * is read from the header `proxy.ts` publishes it on. That header carries the path WITHOUT its
 * query, so the query is not kept here; the session-ended dialog (`components/shell/session-ended.tsx`),
 * which runs in the browser, keeps both.
 */
async function signInForThisAddress(): Promise<string> {
	return signInHref((await headers()).get(ORG_PATH_HEADER));
}

/**
 * The gift notice for the page's org (#8004): ending, ended or read-only, or none. Hosted only — a
 * self-managed instance has no gifts. A notice that cannot be read is no notice: the banner is a
 * courtesy, and the page must render without it.
 */
async function giftNoticeFor(actor: Actor, canManageBilling: boolean): Promise<GiftNotice | null> {
	if (deploymentMode() !== "hosted") return null;
	try {
		return await readGiftNotice({
			orgId: actor.orgId,
			userId: actor.userId,
			readOnly: actor.readOnly === "plan_lapsed",
			canManageBilling,
		});
	} catch {
		return null;
	}
}

/** Whether the actor holds the billing permission in the page's org; a probe that cannot answer is no. */
async function canManageBillingHere(actor: Actor): Promise<boolean> {
	try {
		return (await getPdp().can(actor, "manage_billing", { type: "billing" })).allowed;
	} catch {
		return false;
	}
}

/**
 * The Enterprise notice for the page's org (#8255): a pilot, a contract's end or grace, or a view-only
 * member after it. Hosted only, never the personal scope. Like the gift notice, one that cannot be read
 * is no notice.
 */
async function enterpriseNoticeOf(actor: Actor, canManageBilling: boolean): Promise<EnterpriseNotice | null> {
	if (deploymentMode() !== "hosted" || actor.orgId === actor.userId) return null;
	try {
		const standing = await readEnterpriseStanding(actor.orgId);
		return enterpriseNoticeFor(standing, { canManageBilling, readOnly: actor.readOnly === "plan_lapsed" }, new Date());
	} catch {
		return null;
	}
}

/**
 * The license notice for a self-managed instance (#6939): ending, in grace, or expired, shown to
 * holders of `license:manage` only (Q4). Only an enterprise build's license in one of those three
 * states asks who is looking, so every other page load costs nothing. One that cannot be read is no
 * notice.
 */
async function licenseNoticeOf(actor: Actor, edition: InstanceEdition): Promise<LicenseNotice | null> {
	const { state } = edition.license;
	if (edition.deployment !== "self-managed" || edition.edition !== "enterprise") return null;
	if (state !== "expiring" && state !== "grace" && state !== "expired") return null;
	try {
		const { canManage } = await licenseManagementFor(actor);
		return licenseNoticeFor(edition.license, canManage, new Date());
	} catch {
		return null;
	}
}

/**
 * C2 slug-tree layout. Resolves the `{org}` segment to a scope and syncs the
 * session's active organization to it (so the rest of the request is scoped to the
 * URL org), then renders the shared dashboard chrome. Unknown/forbidden org → 404.
 *
 * The 404 it throws is caught by `(private)/not-found.tsx`, NOT by the sibling
 * `[org]/not-found.tsx`: a segment's own boundary mounts inside its layout, so a throw
 * from the layout escapes it (#3891). Do not "fix" a wrong-looking 404 here by moving
 * the boundary back down beside this file — that is the defect, not the remedy, and
 * `scripts/check-route-states.mjs` refuses the tree if the boundary above disappears.
 */
export default async function OrgLayout({
	children,
	params,
}: {
	children: React.ReactNode;
	params: Promise<{ org: string }>;
}) {
	const { org } = await params;
	// No valid session (e.g. a stale/expired cookie the optimistic middleware let
	// through, or a failed session lookup) → sign-in, not a dead-end 404. This is also what an
	// anonymous visitor to any org address gets (`proxy.ts` does not cover these routes), so it is
	// a redirect and not the session-ended dialog: that dialog is for a session that ended under a
	// page already open. Sign-in comes back to this address.
	if (!(await getOwner())) redirect(await signInForThisAddress());
	let orgId: string;
	// The org a chat turn names (ADR 0003 §6.1): the page's `currentActor().orgId`, which in
	// community collapses to the user id. NOT `orgId` above, which is the real organization's id
	// for every non-`~` slug, and which the turn resolver refuses in community.
	let pageOrgId: string;
	let notice: GiftNotice | null = null;
	let enterpriseNotice: EnterpriseNotice | null = null;
	let actor: Actor;
	try {
		({ orgId } = await resolveOrgScope(org));
		actor = await currentActor();
		pageOrgId = actor.orgId;
		const canManageBilling = deploymentMode() === "hosted" ? await canManageBillingHere(actor) : false;
		// One bar at a time (artboard d): an Enterprise notice, when there is one, takes the slot.
		[notice, enterpriseNotice] = await Promise.all([giftNoticeFor(actor, canManageBilling), enterpriseNoticeOf(actor, canManageBilling)]);
	} catch (e) {
		// A lost session → sign-in, coming back here; an org this user is not in → the 404. Anything
		// else is rethrown by the classifier, so it reaches the error boundary and is logged (#5001)
		// instead of being reported as "Organization not found" about the user's own org.
		//
		// Both answers here still THROW, and that is deliberate: redirect() throws NEXT_REDIRECT,
		// which no not-found boundary catches, so adding one above cannot turn this branch into a
		// render. notFound() throws NEXT_NOT_FOUND and lands on `(private)/not-found.tsx` with a real
		// 404 status — the alternative, returning a not-found body from here, answers 200.
		if (classifyOrgScopeFailure(e) === "sign-in") redirect(await signInForThisAddress());
		notFound();
	}
	// What the shell shows or hides by edition (the hosted service's feedback dialog and upgrade
	// offer, a self-managed instance's own links) it decides from the instance edition contract,
	// read here once and handed down. The reader never throws.
	const instanceEdition = await getInstanceEdition();
	const edition = shellEditionOf(instanceEdition, isBillingConfigured());
	// The license's own bar takes the notice slot on a self-managed instance; the hosted notices above
	// are hosted-only, so the two never compete.
	const licenseNotice = await licenseNoticeOf(actor, instanceEdition);
	// Runners is a self-operator surface only — gate the nav item on whether this org runs
	// its own runners (managed warm pools are internal/support-admin). Resolved server-side.
	//
	// The shell's own reads are prefetched HERE, in parallel, and handed to the client hydrated
	// (#6114, ADR 0005 D1): the org, its plan and the user's org list; the project list; the (capped)
	// job feed and the support-case feed behind the bell and the toasts; the setup guide. The chrome
	// therefore paints with data on the server render and on the first client paint — no "Personal" / "All projects"
	// placeholder that flips when a client fetch lands (F002), and no request of its own on load
	// (F003). Each goes through the read router in-process, so it is served from the actor the
	// ADDRESS resolves, exactly as the browser's GET would be. A prefetch that fails is simply not
	// dehydrated, and the client's own query retries it.
	const queryClient = getQueryClient();
	const rpc = serverOrpc();
	const [selfRunners] = await Promise.all([
		orgHasSelfRunners(orgId),
		queryClient.prefetchQuery(rpc.workspace.context.queryOptions()),
		queryClient.prefetchQuery(rpc.workspace.projects.queryOptions()),
		// The shell's job feed is CAPPED and slim (`workspace.recentJobs`: the newest 20, no JSONB
		// columns), so awaiting it costs one indexed LIMIT query whatever the org's history — and it
		// keeps the bell and the toast baseline on first paint. The org's full job list is never
		// prefetched here.
		queryClient.prefetchQuery(rpc.workspace.recentJobs.queryOptions()),
		queryClient.prefetchQuery(rpc.workspace.supportCases.queryOptions()),
		queryClient.prefetchQuery(rpc.workspace.setupGuide.queryOptions()),
		// The person's bell read mark: one primary-key row, so the bell's unread state is right on
		// the server render instead of flipping when a client fetch lands.
		queryClient.prefetchQuery(rpc.notifications.mark.queryOptions()),
	]);
	return (
		<HydrationBoundary state={dehydrate(queryClient, { shouldDehydrateQuery: isShellRead })}>
			<UpgradeSheetProvider sellsPlans={offersPlanPurchase(edition)}>
				<AppShell
					edition={edition}
					selfRunners={selfRunners}
					pageOrgId={pageOrgId}
					notice={
						licenseNotice ? (
							<LicenseNoticeBar notice={licenseNotice} orgSlug={org} />
						) : enterpriseNotice ? (
							<EnterpriseNoticeBar notice={enterpriseNotice} orgSlug={org} />
						) : notice ? (
							<GiftNoticeBar notice={notice} orgSlug={org} />
						) : null
					}
				>
					{children}
					{/* Platform staff on a flagged test organization only (#7985); nothing otherwise. */}
					<StaffTestOrgToolbar orgId={orgId} />
				</AppShell>
			</UpgradeSheetProvider>
		</HydrationBoundary>
	);
}
