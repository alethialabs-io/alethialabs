"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import {
	Breadcrumb,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "@repo/ui/breadcrumb";
import { notifyManager, useQueryClient } from "@tanstack/react-query";
import { approvalTitle } from "@/components/approvals/approval-vocabulary";
import { useApprovalWords } from "@/components/approvals/approval-words";
import { JOB_TYPES } from "@/lib/jobs/format";
import { orpc } from "@/lib/rpc/client";
import { buildCrumbs } from "@/components/shell/breadcrumb-trail";
import { useRecentJobsQuery } from "@/lib/query/use-jobs-query";
import { useSupportCasesQuery } from "@/lib/query/use-support-cases-query";
import { caseLabel as formatCaseLabel } from "@/lib/support/case-status";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { Fragment, useCallback, useMemo, useSyncExternalStore } from "react";

/**
 * The crumbs the trail can produce, by their English label (`breadcrumb-trail.ts` is pure and writes
 * English: its labels are also its test anchors). A label not listed here — a project or job name, a
 * case number — is a name, and is shown as it is.
 */
const CRUMB_KEYS = {
	"New project": "newProject",
	"Clusters": "clusters",
	"Jobs": "jobs",
	"Connectors": "connectors",
	"Alerts": "alerts",
	"Runners": "runners",
	"Settings": "settings",
	"General": "general",
	"Members": "members",
	"Teams": "teams",
	"Roles": "roles",
	"Access": "access",
	"Single Sign-On": "sso",
	"Activity": "activity",
	"Billing": "billing",
	"Usage": "usage",
	"Agent": "agent",
	"Agents": "agents",
	"Service tokens": "serviceTokens",
	"Connected agents": "connectedAgents",
	"Support": "support",
	"Cases": "cases",
	"Report abuse": "reportAbuse",
	"Submit a case": "submitCase",
	"Ask": "ask",
	"Overview": "overview",
	"Job": "job",
	"Cluster": "cluster",
	"Case": "case",
	"Request": "request",
	"Approvals": "approvals",
	"Architecture": "architecture",
	"Classification": "classification",
	"Early-access": "earlyAccess",
	"Environments": "environments",
	"Events": "events",
	"Evidence": "evidence",
	"Invoices": "invoices",
	"License": "license",
	"Preview": "preview",
} as const;

type CrumbLabel = keyof typeof CRUMB_KEYS;

/** A UUID: the only id the request reads accept. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The request a full-review pathname names (`/{org}/~/approvals/<id>`, `…/changes/<id>`), else null. */
function reviewOf(pathname: string): { id: string; kind: "approval" | "access" } | null {
	const m = /^\/[^/]+\/~\/approvals\/(changes\/)?([^/]+)$/.exec(pathname);
	if (!m || !UUID.test(m[2])) return null;
	return { id: m[2], kind: m[1] ? "access" : "approval" };
}

/**
 * The title of the request a full review is about; `fallback` until the page's read of it is in the
 * cache, or when it cannot be read. Mounted only on a review route.
 *
 * It only WATCHES the cache: it never creates the query, never fetches. The page dehydrates its read
 * through its own `HydrationBoundary`, which sits below this header and behind the route's
 * `loading.tsx` Suspense boundary, so it can hydrate AFTER the header has. A query created here first
 * (by `useQuery`, enabled or not, even one mounted only once the header had hydrated) made the boundary
 * find the entry already there and, by TanStack's rule for existing queries, hydrate it in an effect
 * instead of during render. The page then rendered its loading state over server HTML that held the
 * request: React #418 on the review routes, on whichever loads the header won that race.
 */
function ReviewCrumbName({ review, fallback }: { review: { id: string; kind: "approval" | "access" }; fallback: string }) {
	const words = useApprovalWords();
	const queryClient = useQueryClient();
	const approvalKey = useMemo(() => orpc.approvals.get.queryKey({ input: { id: review.id } }), [review.id]);
	const changeKey = useMemo(() => orpc.approvals.accessChanges.get.queryKey({ input: { id: review.id } }), [review.id]);
	// The cache notifies synchronously, and the page's `HydrationBoundary` and `useQuery` write to it
	// WHILE they render, so a bare listener made React update this crumb during another component's
	// render ("Cannot update a component while rendering a different component"). `batchCalls` defers
	// the notification through TanStack's own scheduler, as its observers do.
	const subscribe = useCallback(
		(listener: () => void) => queryClient.getQueryCache().subscribe(notifyManager.batchCalls(listener)),
		[queryClient],
	);
	// The server snapshot is "nothing yet", so the server and the hydrating browser both print `fallback`.
	const approval = useSyncExternalStore(subscribe, () => queryClient.getQueryData(approvalKey), () => undefined);
	const change = useSyncExternalStore(subscribe, () => queryClient.getQueryData(changeKey), () => undefined);
	if (review.kind === "approval") return approval?.approval.id === review.id ? approvalTitle(approval.approval, words) : fallback;
	return change?.request.id === review.id ? change.request.feature_label : fallback;
}

/** The cluster a cluster page's pathname names (`/{org}/~/clusters/<id>`), else null. */
function clusterOf(pathname: string): string | null {
	const m = /^\/[^/]+\/~\/clusters\/([^/]+)$/.exec(pathname);
	return m && UUID.test(m[1]) ? m[1] : null;
}

/**
 * The name of the cluster a cluster page is about ("production · payments-api"); `fallback` until the
 * page's read of it is in the cache, or when it cannot be read. It only WATCHES the cache, for the
 * reason {@link ReviewCrumbName} gives.
 */
function ClusterCrumbName({ clusterId, fallback }: { clusterId: string; fallback: string }) {
	const queryClient = useQueryClient();
	const key = useMemo(() => orpc.clusters.detail.queryKey({ input: { clusterId } }), [clusterId]);
	const subscribe = useCallback(
		(listener: () => void) => queryClient.getQueryCache().subscribe(notifyManager.batchCalls(listener)),
		[queryClient],
	);
	const cluster = useSyncExternalStore(subscribe, () => queryClient.getQueryData(key), () => undefined);
	return cluster?.project_cluster.id === clusterId ? `${cluster.environment_stage} · ${cluster.project_name}` : fallback;
}

/** Narrows a crumb label to one the catalogue translates. */
function isCrumbLabel(label: string): label is CrumbLabel {
	return Object.hasOwn(CRUMB_KEYS, label);
}

/**
 * Branding + route-aware breadcrumb bar for the dashboard header.
 *
 * The trail itself is `components/shell/breadcrumb-trail.ts` — a pure function, so the set of URLs
 * this bar links to can be swept against the console's real route set without rendering React
 * (#3805 R6: the `cases` crumb linked to a path that is not a route, and Next prefetched the 404).
 */
export function HeaderBreadcrumbs() {
	const pathname = usePathname();
	const t = useTranslations("shell.crumbs");
	const { data: jobs = [] } = useRecentJobsQuery();

	const jobLabel = useCallback(
		(id: string) => {
			const jobType = jobs.find((j) => j.id === id)?.job_type;
			return jobType ? JOB_TYPES[jobType]?.label : undefined;
		},
		[jobs],
	);

	// The bell's case feed (prefetched by the `[org]` layout, so it is in the server render and the
	// hydrating render alike): a case page's crumb is its number, not its UUID (F044, #6130).
	const { data: cases } = useSupportCasesQuery();
	const caseLabel = useCallback(
		(id: string) => {
			const found = cases?.find((c) => c.id === id);
			return found ? formatCaseLabel(found.case_number) : undefined;
		},
		[cases],
	);

	// A request's full review: its last crumb is the request's title ({@link ReviewCrumbName}), never its
	// id. The trail itself carries the "Request" fallback.
	const review = reviewOf(pathname);
	// A cluster's page: its last crumb is the cluster's name ({@link ClusterCrumbName}), never its id.
	const clusterId = clusterOf(pathname);

	const crumbs = useMemo(
		() => buildCrumbs(pathname, jobLabel, caseLabel),
		[pathname, jobLabel, caseLabel],
	);

	// On /dashboard there are no route crumbs — the bar is just "[·] / Org".
	if (crumbs.length === 0) return null;

	/** A crumb's text in the interface language. */
	const text = (label: string) => (isCrumbLabel(label) ? t(CRUMB_KEYS[label]) : label);

	// `min-w-0` on both the nav and the list: the topbar gives the trail its own grid track, and a
	// track can only be narrower than the trail if every box between the track and the truncating
	// crumb is allowed to shrink below its content. Without these two the `truncate` on each crumb
	// never fires and the trail pushes its own track wider than the space the header has left.
	return (
		<Breadcrumb className="min-w-0">
			<BreadcrumbList className="min-w-0 flex-nowrap">
				{/* Separators sit between crumbs only — no leading chevron. */}
				{crumbs.map((crumb, i) => (
					<Fragment key={crumb.href ?? crumb.label}>
						{i > 0 && <BreadcrumbSeparator />}
						<BreadcrumbItem className="min-w-0">
							{i < crumbs.length - 1 && crumb.href ? (
								<BreadcrumbLink
									render={
										<Link
											href={crumb.href}
											className="truncate max-w-[120px] sm:max-w-[180px]"
										/>
									}
								>
									{text(crumb.label)}
								</BreadcrumbLink>
							) : (
								// The current page's crumb gets more room than the links above it from xl: on a
								// review route it IS the page's title ("Deploy · data-platform / prod-eu"), and at
								// 180px it was cut mid-word where the approved mockup prints it whole (fidelity
								// audit 2026-12-29, APR-7). Below xl the topbar has no width to give it.
								<BreadcrumbPage className="truncate max-w-[120px] sm:max-w-[180px] xl:max-w-[320px]">
									{review && i === crumbs.length - 1 ? (
										<ReviewCrumbName review={review} fallback={text(crumb.label)} />
									) : clusterId && i === crumbs.length - 1 ? (
										<ClusterCrumbName clusterId={clusterId} fallback={text(crumb.label)} />
									) : (
										text(crumb.label)
									)}
								</BreadcrumbPage>
							)}
						</BreadcrumbItem>
					</Fragment>
				))}
			</BreadcrumbList>
		</Breadcrumb>
	);
}
