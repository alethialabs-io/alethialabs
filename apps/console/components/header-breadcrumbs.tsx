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
import { JOB_TYPES } from "@/lib/jobs/format";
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
									{text(crumb.label)}
								</BreadcrumbPage>
							)}
						</BreadcrumbItem>
					</Fragment>
				))}
			</BreadcrumbList>
		</Breadcrumb>
	);
}
