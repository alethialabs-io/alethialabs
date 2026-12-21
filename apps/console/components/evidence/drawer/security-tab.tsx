// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The drawer's Security tab (beta run 2026-12-21): the security column's mark said "Not scanned" and
// the drawer had no place to say why. This says the scan's status and its reason — no scanner
// installed, installed and not reported yet, or the findings by severity — with the way to the
// environment's add-ons when the scanner is what is missing.

import { formatRelative } from "@repo/format";
import Link from "next/link";
import { envHref } from "@/lib/routing";
import type { EvidenceEnvRow } from "../evidence-derive";
import { EVIDENCE_HELP } from "../evidence-help";
import { securityMark } from "../evidence-status";
import { TabEmpty } from "./tab-empty";

/** The four severities, in order, with their counts. */
function severityCounts(security: NonNullable<EvidenceEnvRow["security"]>): Array<[string, number]> {
	return [
		["Critical", security.critical],
		["High", security.high],
		["Medium", security.medium],
		["Low", security.low],
	];
}

/** The Security tab body. */
export function SecurityTab({ org, row }: { org: string; row: EvidenceEnvRow }) {
	const security = row.security;
	const addOnsHref = row.projectSlug ? envHref(org, row.projectSlug, row.environmentId) : null;

	if (!security?.scanned) {
		if (row.securityScanner === "absent") {
			return (
				<TabEmpty
					icon="shield-question"
					title="Not scanned: no Trivy Operator"
					description="Security findings come from the Trivy Operator add-on's vulnerability reports. This environment does not have it, so nothing has been scanned. It is available on every plan: add it from the environment's add-ons and deploy, and its first reports appear here."
					docsHref={EVIDENCE_HELP.security.docsHref}
					action={
						addOnsHref ? (
							<Link
								href={addOnsHref}
								className="font-mono text-ui-xs text-text-secondary underline underline-offset-2 hover:text-text-primary"
							>
								Open the environment to add it
							</Link>
						) : undefined
					}
				/>
			);
		}
		return (
			<TabEmpty
				icon="clock"
				title={row.securityScanner === "installed" ? "Scan pending" : "Not scanned"}
				description={
					row.securityScanner === "installed"
						? "Trivy Operator is installed on this environment. It scans the cluster's workloads in the background; the next deploy or drift check reads its reports."
						: "No security scan has been recorded for this environment."
				}
				docsHref={EVIDENCE_HELP.security.docsHref}
			/>
		);
	}

	const mark = securityMark(security, row.securityScanner);
	return (
		<div className="flex flex-col gap-3">
			<div className="font-mono text-ui-xs text-text-secondary">
				{mark.label} — {security.reportCount} report{security.reportCount === 1 ? "" : "s"} read{" "}
				{formatRelative(security.scannedAt)}.
			</div>
			{security.reportCount === 0 ? (
				<p className="text-ui-sm text-text-tertiary">
					Trivy Operator is installed but has not written a vulnerability report yet. That is not an
					all-clear: it scans in the background, and the next deploy or drift check reads what it found.
				</p>
			) : (
				<dl className="grid grid-cols-4 gap-2 rounded-md border px-3 py-2.5 font-mono text-ui-xs">
					{severityCounts(security).map(([label, n]) => (
						<div key={label}>
							<dt className="text-text-tertiary">{label}</dt>
							<dd className="text-text-primary">{n}</dd>
						</div>
					))}
				</dl>
			)}
		</div>
	);
}
