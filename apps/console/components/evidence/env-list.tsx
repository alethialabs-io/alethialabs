"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The left pane: the environment list (SPEC §1). Rows that need attention come first, under "Needs
// attention", each with ONE marker (Stopped, Drifted, Ends 2d, Never); everything else follows under
// "In line" with no marker, though its sentence still says what matters for it. The list is a `<nav>`
// of buttons; ↑/↓ and j/k move the selection (`aria-current`), Enter selects. Rows are the server's
// pages (`useKeysetList`), in its order; `ListFooter` pulls the next page.

import { formatRecentDate, formatRelative } from "@repo/format";
import { ProviderIcon } from "@repo/ui/provider-icon";
import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";
import { useTranslations } from "next-intl";
import { type KeyboardEvent, type ReactNode, useRef } from "react";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { planReport, firstFailure } from "./chain/chain-model";
import { type Attention, inForceOf, soonestEnding } from "./evidence-derive";
import { useCheckName } from "./modals/evidence-dialog";

/** The marker each attention state draws (grayscale tiers). */
const MARKER_TIER = { stopped: "failed", altered: "failed", drifted: "failed", ending: "caution", never: "idle" } as const;

/** The left pane. */
export function EnvList({
	rows,
	selectedId,
	now,
	onSelect,
	footer,
}: {
	rows: readonly EvidenceListRow[];
	selectedId: string | null;
	now: number;
	onSelect: (row: EvidenceListRow) => void;
	footer?: ReactNode;
}) {
	const t = useTranslations("evidence.list");
	const navRef = useRef<HTMLElement>(null);
	const attention = rows.filter((r) => r.attention !== null);
	const inLine = rows.filter((r) => r.attention === null);

	/** ↑/↓ and j/k move the selection and focus with it. */
	const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
		const step = e.key === "ArrowDown" || e.key === "j" ? 1 : e.key === "ArrowUp" || e.key === "k" ? -1 : 0;
		if (step === 0 || e.altKey || e.metaKey || e.ctrlKey) return;
		const ordered = [...attention, ...inLine];
		const at = ordered.findIndex((r) => r.id === selectedId);
		const next = ordered[Math.min(ordered.length - 1, Math.max(0, at + step))];
		if (!next) return;
		e.preventDefault();
		onSelect(next);
		navRef.current?.querySelector<HTMLButtonElement>(`[data-env-id="${next.id}"]`)?.focus();
	};

	return (
		<nav ref={navRef} aria-label={t("label")} onKeyDown={onKeyDown} className="min-w-0">
			{attention.length > 0 ? (
				<Group label={t("needsAttention")}>
					{attention.map((r) => (
						<EnvRow key={r.id} row={r} now={now} selected={r.id === selectedId} onSelect={onSelect} />
					))}
				</Group>
			) : null}
			{inLine.length > 0 ? (
				<Group label={attention.length > 0 ? t("inLine") : t("allInLine")}>
					{inLine.map((r) => (
						<EnvRow key={r.id} row={r} now={now} selected={r.id === selectedId} onSelect={onSelect} />
					))}
				</Group>
			) : null}
			{footer}
		</nav>
	);
}

/** A run of rows under a small mono label (not a heading: it labels the rows, as Jobs' does). */
function Group({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="border-b border-border last:border-b-0">
			<p className="border-b border-border px-4 py-2 font-mono text-ui-2xs uppercase tracking-widest text-text-tertiary">
				{label}
			</p>
			<ul>{children}</ul>
		</div>
	);
}

/** One environment row: logo, `project / env`, its sentence, and its marker when it needs attention. */
function EnvRow({
	row,
	now,
	selected,
	onSelect,
}: {
	row: EvidenceListRow;
	now: number;
	selected: boolean;
	onSelect: (row: EvidenceListRow) => void;
}) {
	const t = useTranslations("evidence.list");
	return (
		<li data-list-item className="border-b border-border last:border-b-0">
			<button
				type="button"
				data-env-id={row.id}
				aria-current={selected ? "true" : undefined}
				onClick={() => onSelect(row)}
				className={cn(
					"flex w-full items-start gap-3 border-l-2 px-4 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
					selected ? "border-l-foreground bg-surface-sunken" : "border-l-transparent hover:bg-surface-sunken",
				)}
			>
				<span className="mt-0.5 size-4 shrink-0">
					{row.provider ? <ProviderIcon provider={row.provider} size={16} decorative /> : null}
				</span>
				<span className="min-w-0 flex-1">
					<span className="flex items-center gap-2">
						{/* The project in the body face, the environment in mono, as the mockup sets them. */}
						<span className="truncate text-ui-md text-text-primary">
							{row.projectName}
							{/* The spaces are text nodes of this span (a child's own edges are trimmed when the
							    name is computed), so the row is named "payments / prod". */}{" "}
							<span className="text-text-tertiary">/</span>{" "}
							<span className="font-mono">{row.environmentName}</span>
						</span>
						{row.attention ? (
							<StatusBadge
								className="ml-auto shrink-0"
								status={row.attention}
								tier={MARKER_TIER[row.attention]}
								label={markerLabel(row, row.attention, now, t)}
							/>
						) : null}
					</span>
					<span className="mt-0.5 block text-ui-sm leading-snug text-text-secondary">
						<RowSentence row={row} now={now} />
					</span>
				</span>
			</button>
		</li>
	);
}

/** The marker's word; "Ends 2d" counts whole days to the soonest end. */
function markerLabel(
	row: EvidenceListRow,
	attention: Attention,
	now: number,
	t: ReturnType<typeof useTranslations<"evidence.list">>,
): string {
	if (attention !== "ending") return t(`marker.${attention}`);
	const end = soonestEnding(row.exceptions)?.expiry;
	const days = end ? Math.max(0, Math.ceil((Date.parse(end) - now) / 86_400_000)) : 0;
	return t("marker.ending", { days });
}

/** The one sentence that says what is true for this environment. */
function RowSentence({ row, now }: { row: EvidenceListRow; now: number }) {
	const t = useTranslations("evidence.list.line");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const checkName = useCheckName();
	const v = row.verify;
	if (row.destroyed) return <>{t("destroyed")}</>;
	const live = inForceOf(row);
	// The sentence says the fact the row was raised for, so it never contradicts its marker: a broken
	// signature first (it outranks drift), then drift, which is said before "never verified" too.
	if (row.attention === "altered") {
		// The shown receipt is the apply in force's, else the latest plan's: only the first is "the apply".
		return <>{live ? t("altered", { day: formatRecentDate(live.at, "date", undefined, zone, locale) }) : t("alteredUndated")}</>;
	}
	if (row.drift && !row.drift.inSync && row.attention !== "stopped") {
		return <>{t("drifted", { count: row.drift.drifted, when: formatRelative(row.drift.scannedAt, new Date(now), locale) })}</>;
	}
	if (!v && !live) return <>{t("never")}</>;
	if (row.attention === "stopped" && v) {
		const failed = firstFailure(planReport(row));
		return (
			<>
				{t("stopped", {
					check: failed ? checkName(failed.id, failed.title) : "",
					when: formatRelative(v.evaluatedAt, new Date(now), locale),
				})}
			</>
		);
	}
	const parts: string[] = [];
	if (live) {
		const day = formatRecentDate(live.at, "date", undefined, zone, locale);
		// "Matches" only once a drift check has said so; before that it is only what was applied.
		parts.push(
			live.receipt.algorithm === "none"
				? t("appliedUnsigned", { day })
				: row.drift?.inSync
					? t("matches", { day })
					: t("appliedSigned", { day }),
		);
	} else if (v) {
		parts.push(t("planChecked", { day: formatRecentDate(v.evaluatedAt, "date", undefined, zone, locale) }));
	}
	if (!row.drift) parts.push(t("driftNever"));
	const ending = soonestEnding(row.exceptions);
	if (ending?.expiry) parts.push(t("withException", { day: formatRecentDate(ending.expiry, "date", undefined, zone, locale) }));
	const high = row.security?.scanned ? row.security.critical + row.security.high : 0;
	if (high > 0) parts.push(t("vulns", { count: high }));
	return <>{parts.join(", ")}.</>;
}
