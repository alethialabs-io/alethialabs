"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the image scan found (#10095, S11): the expanded body of the Checks window's "No critical or
// high vulnerabilities" row when it failed. Read only once the row is open (`evidence.findings`), so
// the list page never carries twenty findings per environment for nobody. Each finding says the
// vulnerability, its severity, the package and the version that fixes it (or that none exists yet),
// and where it runs: the image and the workload. The scanner's title is its own text, shown as such.

import { Button } from "@repo/ui/button";
import { Skeleton } from "@repo/ui/skeleton";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { orpc } from "@/lib/rpc/client";

/** The findings list for one environment; renders nothing until it has something true to say. */
export function VulnFindings({ environmentId }: { environmentId: string }) {
	const t = useTranslations("evidence.checksWindow.findings");
	const q = useQuery(orpc.evidence.findings.queryOptions({ input: { environmentId } }));

	if (q.isPending) {
		return (
			<div className="space-y-2" aria-busy="true">
				<Skeleton className="h-4 w-2/3" />
				<Skeleton className="h-4 w-1/2" />
			</div>
		);
	}
	if (q.isError) {
		return (
			<p className="text-ui-md text-text-primary">
				{t("loadFailed")}{" "}
				<Button variant="link" size="sm" className="h-auto p-0" onClick={() => q.refetch()}>
					{t("retry")}
				</Button>
			</p>
		);
	}
	const data = q.data;
	if (!data || data.findings.length === 0) {
		// Counts without a list: the scan predates the list, or ran on an older runner.
		return <p className="text-ui-md text-text-secondary">{t("noList")}</p>;
	}
	return (
		<div>
			<p className="text-ui-sm text-text-secondary">{t("found")}</p>
			<ul className="mt-1 space-y-3">
				{data.findings.map((f) => (
					<li key={`${f.id}:${f.package}:${f.image}`} data-finding={f.id}>
						<p className="text-ui-md text-text-primary">
							<span className="font-mono">{f.id}</span>
							<span className="text-text-secondary"> · {t(`severity.${f.severity}`)}</span>
						</p>
						<p className="text-ui-md text-text-primary">
							{f.fixed
								? t("fixedIn", { package: f.package, installed: f.installed, fixed: f.fixed })
								: t("noFix", { package: f.package, installed: f.installed })}
						</p>
						{f.title ? <p className="text-ui-sm text-text-secondary">{f.title}</p> : null}
						<code title={f.image} className="mt-1 block truncate font-mono text-ui-sm text-text-secondary">
							{f.image}
						</code>
						{f.workload ? (
							<code title={f.workload} className="block truncate font-mono text-ui-sm text-text-secondary">
								{t("runsIn", { workload: f.workload })}
							</code>
						) : null}
					</li>
				))}
			</ul>
			{data.total > data.findings.length ? (
				<p className="mt-3 text-ui-sm text-text-secondary">
					{t("capped", { shown: data.findings.length, total: data.total })}
				</p>
			) : null}
		</div>
	);
}
