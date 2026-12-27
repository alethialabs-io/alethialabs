"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Exception window (`open=exception&job=<deploy job>`; SPEC §2.4 "view", MODALS.md "Exception").
// An exception is `jobs.verify_override` on ONE deploy: the controls it lets through, the reason, who
// recorded it and when it ends, sealed into that deploy's receipt. Verdict first ("In force until …"),
// then the facts, then the one line on what happens when it ends. Ending early (S3), renewing (S4) and
// recording one from a stopped deploy (S2) are their own steps in this window once those server
// actions ship; until then this window offers nothing it cannot do.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatDate, formatRelative } from "@repo/format";
import { Button } from "@repo/ui/button";
import { StatusBadge } from "@repo/ui/status-badge";
import { Textarea } from "@repo/ui/textarea";
import { ShieldEllipsis, ShieldOff } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { endExceptionAction } from "@/app/server/actions/evidence-exceptions";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { inForceOf, isEnding } from "../evidence-derive";
import type { ExceptionMode } from "../evidence-url";
import { ExceptionNew } from "./exception-new";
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

/** The end step's form: an optional note, bounded as the server bounds it. */
const endSchema = z.object({ note: z.string().trim().max(500) });

/** The Exception window for the exception recorded on `jobId` (else the row's first in force). */
export function ExceptionDialog({
	row,
	scope,
	jobId,
	now,
	capHours,
	mode,
	onMode,
	onClose,
	onOpenReceipt,
}: {
	row: EvidenceListRow;
	scope: string;
	jobId: string | null;
	now: number;
	/** The longest an exception may run in this organization, in hours. */
	capHours: number;
	/** `end` is the second step: confirm ending it, with an optional note (`mode=end`). */
	mode: ExceptionMode;
	onMode: (mode: ExceptionMode) => void;
	onClose: () => void;
	onOpenReceipt: () => void;
}) {
	const t = useTranslations("evidence.exceptionWindow");
	const locale = useFormatLocale();
	const checkName = useCheckName();
	const noteId = useId();
	const w = mode === "new" ? null : (row.exceptions.find((e) => e.jobId === jobId) ?? row.exceptions[0] ?? null);
	// A refusal (not allowed, already ended) is said inside the window, beside the button pressed.
	const [refusal, setRefusal] = useState<string | null>(null);
	const form = useForm<z.infer<typeof endSchema>>({ resolver: zodResolver(endSchema), defaultValues: { note: "" } });
	const end = useActionMutation(endExceptionAction, {
		invalidates: [orpc.evidence.page.key()],
		// The window closes onto the chain, which no longer shows the exception: that is the answer.
		outcome: { on: "screen" },
		onRefusal: (error) => setRefusal(error.message),
		// Ended: it is no longer in force, so there is nothing left to show in this window.
		onSuccess: () => onClose(),
	});

	if (mode === "new") {
		return <ExceptionNew row={row} scope={scope} capHours={capHours} now={now} onClose={onClose} onQueued={onClose} />;
	}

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
	const exceptionJobId = w.jobId;

	if (mode === "end") {
		const noteError = form.formState.errors.note?.message;
		return (
			<EvidenceDialog onClose={onClose} role="alertdialog">
				<EvidenceDialogHeader
					provider={row.provider}
					title={t("endTitle")}
					scope={scope}
					back={{ label: t("back"), onBack: () => onMode("view") }}
				/>
				<form
					className="flex min-h-0 flex-1 flex-col"
					onSubmit={form.handleSubmit((values) => {
						setRefusal(null);
						end.mutate({ jobId: exceptionJobId, note: values.note || undefined });
					})}
				>
					<EvidenceDialogBody>
						<VerdictBand seal="warn" icon={<ShieldOff />} title={t("endLead")} detail={t("endDetail")} />
						<FactGroup>
							<Fact term={t("check")}>
								{w.controls.map((id) => (
									<span key={id} className="block">
										{checkName(id)} <span className="font-mono text-ui-sm text-text-tertiary">{id}</span>
									</span>
								))}
							</Fact>
						</FactGroup>
						<div className="space-y-1.5">
							<label htmlFor={noteId} className="text-ui-md font-medium text-text-primary">
								{t("noteLabel")}
							</label>
							<Textarea
								id={noteId}
								rows={3}
								placeholder={t("notePlaceholder")}
								aria-invalid={noteError ? true : undefined}
								{...form.register("note")}
							/>
							{noteError ? <p className="text-ui-sm text-destructive">{noteError}</p> : null}
						</div>
						{refusal ? (
							<p role="alert" className="text-ui-md text-destructive">
								{refusal}
							</p>
						) : null}
					</EvidenceDialogBody>
					<EvidenceDialogFooter>
						<Button type="button" variant="outline" onClick={() => onMode("view")}>
							{t("back")}
						</Button>
						<Button type="submit" variant="destructive" pending={end.isPending}>
							{t("endConfirm")}
						</Button>
					</EvidenceDialogFooter>
				</form>
			</EvidenceDialog>
		);
	}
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
				<Button variant="outline" onClick={() => onMode("end")}>
					{t("end")}
				</Button>
			</EvidenceDialogFooter>
		</EvidenceDialog>
	);
}
