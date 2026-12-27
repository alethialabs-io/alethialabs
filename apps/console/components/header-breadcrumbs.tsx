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
import { useHydrated } from "@repo/ui/use-hydrated";
import { useQuery } from "@tanstack/react-query";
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
import { Fragment, useCallback, useMemo } from "react";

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
 * The title of the request a full review is about; `fallback` until it is loaded or when it cannot be
 * read. Mounted only on a review route.
 *
 * The read is not even CREATED until hydration. This header renders above the page, and the page's
 * request read is dehydrated by the page's own `HydrationBoundary`. A `useQuery` here, enabled or not,
 * builds that query in the cache first; the boundary then finds it already there and, by TanStack's
 * rule for existing queries, hydrates it in an effect instead of during render. So the hydrating page
 * rendered its loading state over server HTML that held the request: React #418 on both review routes,
 * and a first paint that was a skeleton (R6 and B1 in the UI audit).
 */
function ReviewCrumbName({ review, fallback }: { review: { id: string; kind: "approval" | "access" }; fallback: string }) {
	const hydrated = useHydrated();
	return hydrated ? <ReviewCrumbTitle review={review} fallback={fallback} /> : fallback;
}

/** {@link ReviewCrumbName} once hydrated: reads the same cache entry the page reads, so no second fetch. */
function ReviewCrumbTitle({ review, fallback }: { review: { id: string; kind: "approval" | "access" }; fallback: string }) {
	const words = useApprovalWords();
	const { data: approval } = useQuery({
		...orpc.approvals.get.queryOptions({ input: { id: review.id } }),
		enabled: review.kind === "approval",
		retry: false,
	});
	const { data: change } = useQuery({
		...orpc.approvals.accessChanges.get.queryOptions({ input: { id: review.id } }),
		enabled: review.kind === "access",
		retry: false,
	});
	if (review.kind === "approval") return approval?.approval.id === review.id ? approvalTitle(approval.approval, words) : fallback;
	return change?.request.id === review.id ? change.request.feature_label : fallback;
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
								<BreadcrumbPage className="truncate max-w-[120px] sm:max-w-[180px]">
									{review && i === crumbs.length - 1 ? (
										<ReviewCrumbName review={review} fallback={text(crumb.label)} />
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
