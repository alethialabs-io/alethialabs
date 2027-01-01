"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE VERSION SHOWN IS THE VERSION RUNNING (#10669). The cluster record's Kubernetes fact, and the
// support notice above the record, from `clusterVersionView` (lib/clusters/version-readback.ts) —
// the same view `list_resources kind=cluster` and `alethia cluster get` flatten.
//
//   · read: the version the cloud reports, when it was read, the designed version only labelled as
//     designed, drift in words, the node pools on another version, and the end of support with
//     where the date comes from (a dated table names the date it was copied).
//   · not_read: its own state. "Not read yet", when it was last read, and the designed version on
//     its own line — never in the running slot.
//
// Server-loaded: the view arrives with the record's read, so nothing here fetches. Dates of support
// are calendar days, rendered in UTC so the server and the browser print the same text. A read time
// sits INSIDE a sentence, so it is a SentenceTime: the UTC date until hydration, then "2 h ago" —
// never the fixed-width slot RelativeStamp holds open, which left a blank gap mid-sentence.

import { useRelativeTime } from "@/components/time/relative-time";
import type { ClusterVersionView, SupportView } from "@/lib/clusters/version-readback";
import { formatDate } from "@repo/format";
import { Notice } from "@repo/ui/notice";
import { StatusBadge } from "@repo/ui/status-badge";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

/**
 * A relative time inside a sentence ("Read from the cloud 2 h ago"). As wide as its own text, so the
 * words around it close up; hydration-safe through `useRelativeTime` (the UTC date until hydrated).
 */
export function SentenceTime({ at }: { at: string }) {
	const rel = useRelativeTime();
	return <time dateTime={at}>{rel(at)}</time>;
}

/** A support end or a table's date (YYYY-MM-DD), as a calendar day that reads the same everywhere. */
function day(ymd: string): string {
	return formatDate(`${ymd}T00:00:00Z`, "date", "UTC");
}

/**
 * The schedule's address as a link target, only when it is an https URL. It arrives in the stored
 * read-back, which a self-hosted runner writes, so anything else (a `javascript:` URL) is not linked.
 */
function httpsUrl(url: string): string | null {
	try {
		return new URL(url).protocol === "https:" ? url : null;
	} catch {
		return null;
	}
}

/** The support line's badge: how close the end is, from 60 days out. Nothing before that. */
function SupportBadge({ support }: { support: SupportView }) {
	const t = useTranslations("environments.clusters.record.version");
	if (support.warning === "none") return null;
	const label = support.warning === "ended" ? t("unsupported") : t("daysLeft", { days: support.daysLeft });
	return (
		<StatusBadge
			status={support.warning}
			tier={support.warning === "ended" ? "failed" : "caution"}
			label={label}
			className="ml-2 align-middle"
		/>
	);
}

/** The drift sentence: how the running version relates to the designed one, in words. */
function DriftLine({ view }: { view: Extract<ClusterVersionView, { state: "read" }> }) {
	const t = useTranslations("environments.clusters.record.version");
	const designed = view.designed;
	switch (view.drift.status) {
		case "none":
			return <>{designed ? t("designedSame", { designed }) : t("designedNone")}</>;
		case "ahead":
			return <>{designed ? t("driftAhead", { designed }) : t("driftAheadNoDesign")}</>;
		case "behind":
			return <>{designed ? t("driftBehind", { designed }) : t("driftBehindNoDesign")}</>;
		case "unpinned":
			return <>{t("driftUnpinned")}</>;
		default:
			return <>{designed ? t("driftUnknown", { designed }) : t("designedNone")}</>;
	}
}

/**
 * The value and the lines under it for the Details column's Kubernetes fact. Returns the two parts
 * so the record's `Fact` keeps its one layout.
 */
export function ClusterVersionFact({ view }: { view: ClusterVersionView }) {
	const t = useTranslations("environments.clusters.record.version");
	if (view.state === "not_read") {
		return (
			<div data-slot="cluster-version" data-state="not_read">
				{/* Said once: "Never read from the cloud" when no read ever landed; otherwise "Not read
				    yet" over when the last one did. */}
				{view.lastReadAt ? (
					<>
						<span className="text-text-tertiary">{t("notRead")}</span>
						<span className="block text-ui-xs text-text-tertiary">
							{t.rich("lastRead", { when: () => <SentenceTime at={view.lastReadAt ?? ""} /> })}
						</span>
					</>
				) : (
					<span className="text-text-tertiary">{t("neverRead")}</span>
				)}
				{view.designed && <span className="block text-ui-xs text-text-tertiary">{t("designedOnly", { designed: view.designed })}</span>}
			</div>
		);
	}
	const { support } = view;
	return (
		<div data-slot="cluster-version" data-state="read">
			<span className="font-mono">{view.running}</span>
			{view.platformVersion && <span className="font-mono text-text-tertiary"> · {view.platformVersion}</span>}
			<span className="block text-ui-xs text-text-tertiary">
				{t.rich("readAt", { when: () => <SentenceTime at={view.readAt} /> })}
			</span>
			<span className="block text-ui-xs text-text-tertiary" data-slot="cluster-version-drift">
				<DriftLine view={view} />
			</span>
			{view.nodePools.map((p) => (
				<span key={p.name} className="block text-ui-xs text-text-secondary">
					{t.rich("nodePoolDiffers", {
						pool: () => <span className="font-mono">{p.name}</span>,
						version: () => <span className="font-mono">{p.version}</span>,
					})}
				</span>
			))}
			{view.nodePoolsUnread && (
				<span className="block text-ui-xs text-text-tertiary">{t("nodePoolsUnread", { reason: view.nodePoolsUnread })}</span>
			)}
			<span className="mt-1 block text-ui-xs text-text-secondary" data-slot="cluster-version-support">
				{support ? (
					<>
						{/* Past tense once the date has gone by: "ended 23 Mar 2026", never "ends". */}
						{support.warning === "ended"
							? t(`supportEnded.${support.plan}`, { date: day(support.end) })
							: t(`supportEnds.${support.plan}`, { date: day(support.end) })}
						<SupportBadge support={support} />
						<span className="block text-text-tertiary">
							{support.source === "dated_table" && support.asOf
								? t.rich("supportFromTable", {
										asOf: day(support.asOf),
										source: (chunks: ReactNode) => {
											const href = httpsUrl(support.sourceUrl);
											return href ? (
												<a href={href} target="_blank" rel="noreferrer" className="underline underline-offset-2">
													{chunks}
												</a>
											) : (
												<>{chunks}</>
											);
										},
									})
								: t("supportFromApi")}
						</span>
					</>
				) : (
					<span className="text-text-tertiary">{t("supportUnknown")}</span>
				)}
			</span>
		</div>
	);
}

/**
 * The record-level notice for a support end inside 60 days, or one that has passed. Nothing when
 * the version was not read, when no end is known, or when the end is further out.
 */
export function ClusterSupportNotice({ view }: { view: ClusterVersionView }) {
	const t = useTranslations("environments.clusters.record.version");
	if (view.state !== "read" || !view.support || view.support.warning === "none") return null;
	const { support } = view;
	const values = { version: view.running, date: day(support.end), days: support.daysLeft };
	return (
		<Notice tone={support.warning === "ended" ? "problem" : "condition"}>
			<span data-slot="cluster-support-notice" data-warning={support.warning}>
				{support.warning === "ended" ? t("noticeEnded", values) : t("noticeSoon", values)} {t("noticeNext")}
			</span>
		</Notice>
	);
}

/** The cluster's running version for one-line identity text, or null when it was not read. */
export function runningVersion(view: ClusterVersionView): string | null {
	return view.state === "read" ? view.running : null;
}
