"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Exception window (`open=exception&job=<deploy job>`; SPEC §2.4 "view", MODALS.md "Exception").
// An exception is `jobs.verify_override` on ONE deploy: the controls it lets through, the reason, who
// recorded it and when it ends, sealed into that deploy's receipt. Verdict first ("In force until …"),
// then the facts, then the one line on what happens when it ends. Ending early (S3), renewing (S4) and
// recording one from a stopped deploy (S2) are their own steps in this window once those server
// actions ship; until then this window offers nothing it cannot do.

import { formatDate, formatRelative } from "@repo/format";
import { Button } from "@repo/ui/button";
import { StatusBadge } from "@repo/ui/status-badge";
import { ShieldEllipsis } from "lucide-react";
import { useTranslations } from "next-intl";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { inForceOf, isEnding } from "../evidence-derive";
import {
	EvidenceDialog,
	EvidenceDialogBody,
	EvidenceDialogFooter,
	EvidenceDialogHeader,
	Fact,
	FactGroup,
	VerdictBand,
	useCheckName,
} from "./evidence-dialog";
import { WindowEmpty } from "./window-states";

/** The Exception window for the exception recorded on `jobId` (else the row's first in force). */
export function ExceptionDialog({
	row,
	scope,
	jobId,
	now,
	onClose,
	onOpenReceipt,
}: {
	row: EvidenceListRow;
	scope: string;
	jobId: string | null;
	now: number;
	onClose: () => void;
	onOpenReceipt: () => void;
}) {
	const t = useTranslations("evidence.exceptionWindow");
	const locale = useFormatLocale();
	const checkName = useCheckName();
	const w = row.exceptions.find((e) => e.jobId === jobId) ?? row.exceptions[0] ?? null;

	if (!w) {
		return (
			<EvidenceDialog onClose={onClose}>
				<EvidenceDialogHeader provider={row.provider} title={t("title")} scope={scope} />
				<EvidenceDialogBody>
					<WindowEmpty title={t("emptyTitle")} description={t("emptyDescription")} />
				</EvidenceDialogBody>
			</EvidenceDialog>
		);
	}

	const ending = isEnding(w, now);
	// The deploy that recorded the exception sealed it into its receipt: the apply in force, or the
	// latest verdict when that is the same job.
	const live = inForceOf(row);
	const sealing = live?.jobId === w.jobId ? live.receipt : row.verify?.jobId === w.jobId ? row.verify.receipt : null;
	const sealedHere = Boolean(sealing?.receipt.exception);
	const findings = (sealing?.receipt.report.controls ?? [])
		.filter((c) => w.controls.includes(c.id))
		.flatMap((c) => c.findings ?? []);

	return (
		<EvidenceDialog onClose={onClose}>
			<EvidenceDialogHeader
				provider={row.provider}
				title={t("title")}
				scope={scope}
				status={
					ending ? (
						<StatusBadge status="ending" tier="caution" label={t("badgeEnding")} />
					) : (
						<StatusBadge status="in-force" tier="active" label={t("badgeInForce")} />
					)
				}
			/>
			<EvidenceDialogBody>
				<VerdictBand
					seal={ending ? "warn" : "holds"}
					icon={<ShieldEllipsis />}
					title={
						w.expiry
							? t("inForceUntil", { when: formatDate(w.expiry, "datetime", undefined, locale) })
							: t("inForceOpen")
					}
					detail={w.expiry ? t("endsRelative", { when: formatRelative(w.expiry, new Date(now), locale) }) : null}
				/>
				<FactGroup>
					<Fact term={t("check")}>
						{w.controls.map((id) => (
							<span key={id} className="block">
								{checkName(id)} <span className="font-mono text-ui-sm text-text-tertiary">{id}</span>
							</span>
						))}
					</Fact>
					{findings.length > 0 ? (
						<Fact term={t("found")}>
							{findings.map((f) => (
								<span key={`${f.address}:${f.message}`} className="block">
									{f.message}
									<code title={f.address} className="mt-0.5 block truncate font-mono text-ui-sm text-text-secondary">
										{f.address}
									</code>
								</span>
							))}
						</Fact>
					) : null}
					<Fact term={t("why")}>
						<q>{w.reason}</q>
					</Fact>
					<Fact term={t("recorded")}>{formatDate(w.createdAt, "datetime", undefined, locale)}</Fact>
					{sealedHere ? (
						<Fact term={t("sealed")}>
							{t("sealedValue")}{" "}
							<button
								type="button"
								onClick={onOpenReceipt}
								className="underline decoration-border-strong underline-offset-4 hover:decoration-text-primary"
							>
								{t("openReceipt")}
							</button>
						</Fact>
					) : null}
				</FactGroup>
				<p className="text-ui-md leading-relaxed text-text-secondary">{t("whenEnds")}</p>
			</EvidenceDialogBody>
			<EvidenceDialogFooter>
				<Button variant="outline" onClick={onClose}>
					{t("close")}
				</Button>
			</EvidenceDialogFooter>
		</EvidenceDialog>
	);
}
