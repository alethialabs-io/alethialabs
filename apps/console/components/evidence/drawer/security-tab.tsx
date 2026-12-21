// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The drawer's Security tab (beta run 2026-12-21): the security column's mark said "Not scanned" and
// the drawer had no place to say why. This says the scan's status and its reason — no scanner
// installed, installed and not reported yet, or the findings by severity — with the way to the
// environment's add-ons when the scanner is what is missing.

import { formatRelative } from "@repo/format";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { envHref } from "@/lib/routing";
import type { EvidenceEnvRow } from "../evidence-derive";
import { EVIDENCE_HELP } from "../evidence-help";
import { type MarkTranslator, securityMark } from "../evidence-status";
import { TabEmpty } from "./tab-empty";

/** The four severities, in order, with their counts. */
function severityCounts(
	security: NonNullable<EvidenceEnvRow["security"]>,
): Array<["critical" | "high" | "medium" | "low", number]> {
	return [
		["critical", security.critical],
		["high", security.high],
		["medium", security.medium],
		["low", security.low],
	];
}

/** The Security tab body. */
export function SecurityTab({ org, row }: { org: string; row: EvidenceEnvRow }) {
	const t = useTranslations("evidence.securityTab");
	const tm = useTranslations("evidence.marks");
	const mt: MarkTranslator = (key, values) => tm(key, values);
	const formatLocale = useFormatLocale();
	const security = row.security;
	const addOnsHref = row.projectSlug ? envHref(org, row.projectSlug, row.environmentId) : null;

	if (!security?.scanned) {
		if (row.securityScanner === "absent") {
			return (
				<TabEmpty
					icon="shield-question"
					title={t("absentTitle")}
					description={t("absentDescription")}
					docsHref={EVIDENCE_HELP.security.docsHref}
					action={
						addOnsHref ? (
							<Link
								href={addOnsHref}
								className="font-mono text-ui-xs text-text-secondary underline underline-offset-2 hover:text-text-primary"
							>
								{t("openToAdd")}
							</Link>
						) : undefined
					}
				/>
			);
		}
		return (
			<TabEmpty
				icon="clock"
				title={row.securityScanner === "installed" ? t("pendingTitle") : t("notScannedTitle")}
				description={
					row.securityScanner === "installed"
						? t("pendingDescription")
						: t("notScannedDescription")
				}
				docsHref={EVIDENCE_HELP.security.docsHref}
			/>
		);
	}

	const mark = securityMark(security, row.securityScanner, mt);
	return (
		<div className="flex flex-col gap-3">
			<div className="font-mono text-ui-xs text-text-secondary">
				{t("summary", {
					mark: mark.label,
					count: security.reportCount,
					when: formatRelative(security.scannedAt, undefined, formatLocale),
				})}
			</div>
			{security.reportCount === 0 ? (
				<p className="text-ui-sm text-text-tertiary">
					{t("noReports")}
				</p>
			) : (
				<dl className="grid grid-cols-4 gap-2 rounded-md border px-3 py-2.5 font-mono text-ui-xs">
					{severityCounts(security).map(([severity, n]) => (
						<div key={severity}>
							<dt className="text-text-tertiary">{t(`severity.${severity}`)}</dt>
							<dd className="text-text-primary">{n}</dd>
						</div>
					))}
				</dl>
			)}
		</div>
	);
}
