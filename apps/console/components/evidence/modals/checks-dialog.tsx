"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Checks window (`open=controls`, `phase=before|after|attempt`, `check=`; SPEC §2.2, MODALS.md
// "Checks"). One row per check, named in plain language; the result is a WORD at the right; a row that
// is not a plain pass opens by default, and `check=` opens the one a link named. Expanded: what it
// found (a sentence and the resource address), what it looked at, why it could not judge, the
// exception that covers it, and — for a failure — one concrete instruction for this cloud, with the
// control id and severity in one quiet line last. After the apply, two rows that are not catalog
// controls: the drift check and the image scan. One line at the end says what no check sees.

import { formatDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { StatusBadge } from "@repo/ui/status-badge";
import { cn } from "@repo/ui/utils";
import { ChevronDown, OctagonX } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { type CheckKey, checkKey, todoCloud } from "@/lib/evidence/check-names";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { projectHref } from "@/lib/routing";
import type { VerifyControlResult, VerifyReport } from "@/types/jsonb.types";
import { planReport } from "../chain/chain-model";
import { inForceOf } from "../evidence-derive";
import type { CheckPhase } from "../evidence-url";
import {
	EvidenceDialog,
	EvidenceDialogBody,
	EvidenceDialogFooter,
	EvidenceDialogHeader,
	VerdictBand,
	WindowNote,
} from "./evidence-dialog";
import { VulnFindings } from "./vuln-findings";
import { WindowEmpty } from "./window-states";
import { useDisplayZone, useRelativeTime } from "@/components/time/relative-time";

/** What a row's result word is. */
export type CheckResult = "passed" | "failed" | "excepted" | "notJudged" | "warning";

/** One row of the window: a catalog control, or one of the two after-apply rows. */
export interface CheckRow {
	id: string;
	key: CheckKey | "matches" | "vulns" | null;
	result: CheckResult;
	control: VerifyControlResult | null;
	/** For the after-apply rows: the sentence that is their whole finding. */
	note: string | null;
}

/** The result word a control earns, given the controls an exception covers. */
export function resultOf(control: VerifyControlResult, excepted: ReadonlySet<string>): CheckResult {
	switch (control.status) {
		case "fail":
			return excepted.has(control.id) ? "excepted" : "failed";
		case "warn":
			return "warning";
		case "not_evaluable":
			return "notJudged";
		default:
			return "passed";
	}
}

/** The controls an exception covers on this row: sealed into the receipt, or in force now. */
export function exceptedControls(row: EvidenceListRow): Set<string> {
	const ids = new Set<string>([
		...(inForceOf(row)?.receipt.receipt.exception?.controls ?? []),
		...(row.verify?.receipt?.receipt.exception?.controls ?? []),
	]);
	for (const w of row.exceptions) for (const c of w.controls) ids.add(c);
	return ids;
}

/**
 * The report a phase shows. `attempt`: the latest plan, the one that stopped. `before`: the report the
 * apply in force was judged with before it ran (else the latest plan's, when nothing was applied).
 * `after`: the apply in force re-checked against the state it produced.
 */
export function reportFor(row: EvidenceListRow, phase: CheckPhase): VerifyReport | null {
	const live = inForceOf(row);
	if (phase === "after") return live?.receipt.receipt.post_apply?.report ?? null;
	if (phase === "before" && live) return live.report;
	return planReport(row);
}

/** The badge tier a result draws (grayscale tiers, never colour). */
const RESULT_TIER = {
	passed: "active",
	failed: "failed",
	excepted: "caution",
	notJudged: "idle",
	warning: "caution",
} as const;

/** The Checks window. */
export function ChecksDialog({
	row,
	org,
	scope,
	phase,
	check,
	onClose,
	onPhase,
	onViewException,
	onDeployWithException,
}: {
	row: EvidenceListRow;
	org: string;
	scope: string;
	phase: CheckPhase;
	check: CheckKey | null;
	onClose: () => void;
	onPhase: (phase: "before" | "after") => void;
	onViewException: (jobId: string) => void;
	/** Opens the Exception window's `new` step for the stopped attempt. */
	onDeployWithException: () => void;
}) {
	const rel = useRelativeTime();
	const t = useTranslations("evidence.checksWindow");
	const tc = useTranslations("evidence.checks");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const report = reportFor(row, phase);
	const excepted = exceptedControls(row);
	const live = inForceOf(row);
	const hasAfter = Boolean(live?.receipt.receipt.post_apply);
	const at =
		phase === "attempt" || !live
			? (row.verify?.evaluatedAt ?? null)
			: phase === "after"
				? (live.receipt.receipt.post_apply?.evaluated_at ?? live.at)
				: (live.receipt.receipt.evaluated_at ?? live.at);
	const day = at ? formatDate(at, "date", zone, locale) : "";

	const rows: CheckRow[] = (report?.controls ?? []).map((c) => ({
		id: c.id,
		key: checkKey(c.id),
		result: resultOf(c, excepted),
		control: c,
		note: null,
	}));
	if (phase === "after" && report) {
		const drift = row.drift;
		rows.push({
			id: "matches",
			key: "matches",
			result: !drift ? "notJudged" : drift.inSync ? "passed" : "failed",
			control: null,
			note: !drift
				? t("matchesNever")
				: drift.inSync
					? t("matchesYes", { when: rel(drift.scannedAt) })
					: t("matchesNo", { count: drift.drifted }),
		});
		const sec = row.security;
		rows.push({
			id: "vulns",
			key: "vulns",
			result: !sec?.scanned ? "notJudged" : sec.critical + sec.high > 0 ? "failed" : "passed",
			control: null,
			note: !sec?.scanned
				? t("vulnsNever")
				: t("vulnsCounts", { critical: sec.critical, high: sec.high }),
		});
	}
	const worst = rows.find((r) => r.result === "failed") ?? rows.find((r) => r.result !== "passed") ?? null;
	const failedCount = rows.filter((r) => r.result === "failed").length;

	const status = worst ? (
		<StatusBadge status={worst.result} tier={RESULT_TIER[worst.result]} label={t(`result.${worst.result}`)} />
	) : rows.length > 0 ? (
		<StatusBadge status="passed" tier="active" label={t("result.passed")} />
	) : null;

	return (
		<EvidenceDialog onClose={onClose}>
			<EvidenceDialogHeader
				provider={row.provider}
				title={phase === "after" ? t("titleAfter", { day }) : t("titleBefore", { day })}
				scope={scope}
				status={status}
			/>
			<EvidenceDialogBody>
				{phase !== "attempt" && hasAfter ? (
					<SegmentedControl
						label={t("phaseLabel")}
						value={phase === "after" ? "after" : "before"}
						onChange={onPhase}
						options={[
							{ value: "before", label: t("phaseBefore") },
							{ value: "after", label: t("phaseAfter") },
						]}
					/>
				) : null}

				{phase === "attempt" ? (
					<VerdictBand
						seal="stopped"
						icon={<OctagonX />}
						title={t("stoppedTitle")}
						detail={t("stoppedDetail", { count: failedCount })}
					/>
				) : null}

				{rows.length === 0 ? (
					<WindowEmpty title={t("emptyTitle")} description={t("emptyDescription")} />
				) : (
					<ul className="divide-y divide-border rounded-md border border-border">
						{rows.map((r) => (
							<CheckRowItem
								key={r.id}
								row={r}
								provider={row.provider}
								environmentId={row.environmentId}
								defaultOpen={r.result !== "passed" || (check !== null && r.key === check)}
								exceptions={row.exceptions}
								onViewException={onViewException}
								label={r.key ? tc(`${r.key}.name`) : (r.control?.title ?? r.id)}
								meaning={r.key ? tc(`${r.key}.meaning`) : null}
							/>
						))}
					</ul>
				)}

				<WindowNote>{t("blindSpot")}</WindowNote>
			</EvidenceDialogBody>
			{phase === "attempt" ? (
				<EvidenceDialogFooter>
					{failedCount > 0 && row.verify?.verdict === "fail" ? (
						<Button variant="outline" onClick={onDeployWithException}>
							{t("deployWithException")}
						</Button>
					) : null}
					<Button render={<Link href={projectHref(org, row.projectSlug ?? row.projectId)} />}>{t("openDesign")}</Button>
				</EvidenceDialogFooter>
			) : null}
		</EvidenceDialog>
	);
}

/** One check: a button row that expands to what it found and what to do. */
function CheckRowItem({
	row,
	provider,
	environmentId,
	defaultOpen,
	exceptions,
	onViewException,
	label,
	meaning,
}: {
	row: CheckRow;
	provider: string | null;
	/** The environment whose image-scan findings the vulnerabilities row reads when it opens. */
	environmentId: string;
	defaultOpen: boolean;
	exceptions: EvidenceListRow["exceptions"];
	onViewException: (jobId: string) => void;
	label: string;
	meaning: string | null;
}) {
	const t = useTranslations("evidence.checksWindow");
	const tc = useTranslations("evidence.checks");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const [open, setOpen] = useState(defaultOpen);
	const panelId = useId();
	const c = row.control;
	const covering = c ? exceptions.find((w) => w.controls.includes(c.id)) : undefined;
	const cloud = todoCloud(provider);
	const todoKey = row.key && row.key !== "matches" && row.key !== "vulns" ? row.key : null;
	// Every check carries a sentence for every cloud (the generic one where the check does not apply).
	const todo = todoKey && (row.result === "failed" || row.result === "excepted") ? tc(`${todoKey}.todo.${cloud}`) : null;

	return (
		<li data-check={row.key ?? row.id}>
			<button
				type="button"
				aria-expanded={open}
				aria-controls={panelId}
				onClick={() => setOpen((o) => !o)}
				className="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-sunken focus-visible:outline-2 focus-visible:outline-ring"
			>
				<span className="min-w-0 flex-1">
					<span className="block text-ui-md font-medium text-text-primary">{label}</span>
					{meaning ? <span className="mt-0.5 block text-ui-sm text-text-secondary">{meaning}</span> : null}
				</span>
				<span className="mt-0.5 shrink-0 text-ui-sm text-text-primary">{t(`result.${row.result}`)}</span>
				<ChevronDown
					className={cn("mt-0.5 size-4 shrink-0 text-text-secondary transition-transform", open && "rotate-180")}
					aria-hidden
				/>
			</button>
			<div id={panelId} hidden={!open} className="space-y-3 px-4 pb-4">
				{row.note ? <p className="text-ui-md text-text-primary">{row.note}</p> : null}
				{/* Mounted only while open: the findings are read when someone looks, not with the window. */}
				{row.key === "vulns" && row.result === "failed" && open ? (
					<>
						<VulnFindings environmentId={environmentId} />
						<div className="rounded-md bg-surface-sunken px-3.5 py-3 text-ui-md leading-relaxed text-text-primary">
							<span className="font-medium">{t("whatToDo")}</span> {t("findings.todo")}
						</div>
					</>
				) : null}
				{c ? (
					<dl className="space-y-2.5">
						{c.findings && c.findings.length > 0 ? (
							<div>
								<dt className="text-ui-sm text-text-secondary">{t("found")}</dt>
								<dd className="mt-1 space-y-2">
									{c.findings.map((f) => (
										<p key={`${f.address}:${f.message}`} className="text-ui-md text-text-primary">
											{f.message}
											<code
												title={f.address}
												className="mt-1 block truncate font-mono text-ui-sm text-text-secondary"
											>
												{f.address}
											</code>
										</p>
									))}
								</dd>
							</div>
						) : null}
						<div>
							<dt className="text-ui-sm text-text-secondary">{t("lookedAt")}</dt>
							<dd className="mt-1 text-ui-md text-text-primary">{c.title}</dd>
						</div>
						{c.coverage ? (
							<div>
								<dt className="text-ui-sm text-text-secondary">
									{row.result === "notJudged" ? t("whyNot") : t("coverage")}
								</dt>
								<dd className="mt-1 text-ui-md text-text-primary">{c.coverage}</dd>
							</div>
						) : null}
						{covering ? (
							<div>
								<dt className="text-ui-sm text-text-secondary">{t("exception")}</dt>
								<dd className="mt-1 text-ui-md text-text-primary">
									{covering.expiry
										? t("exceptionUntil", { when: formatDate(covering.expiry, "datetime", zone, locale) })
										: t("exceptionOpen")}{" "}
									<q className="text-text-secondary">{covering.reason}</q>{" "}
									<button
										type="button"
										onClick={() => onViewException(covering.jobId)}
										className="underline decoration-border-strong underline-offset-4 hover:decoration-text-primary"
									>
										{t("viewException")}
									</button>
								</dd>
							</div>
						) : null}
					</dl>
				) : null}
				{todo ? (
					<div className="rounded-md bg-surface-sunken px-3.5 py-3 text-ui-md leading-relaxed text-text-primary">
						<span className="font-medium">{row.result === "excepted" ? t("toClose") : t("whatToDo")}</span>{" "}
						{todo}
					</div>
				) : null}
				{c ? (
					<p className="text-ui-sm text-text-tertiary">
						{t("controlLine", { id: c.id, severity: t(`severity.${c.severity}`) })}
					</p>
				) : null}
			</div>
		</li>
	);
}
