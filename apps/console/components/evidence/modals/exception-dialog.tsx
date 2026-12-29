"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Exception window (`open=exception&job=<deploy job>`; SPEC §2.4 "view", MODALS.md "Exception").
// An exception is `jobs.verify_override` on ONE deploy: the controls it lets through, the reason, who
// recorded it and when it ends, sealed into that deploy's receipt. Verdict first ("In force until …"),
// then the facts, then the one line on what happens when it ends. Ending early (S3, `mode=end`),
// renewing (S4, `mode=renew`) and recording one from a stopped deploy (S2, `mode=new`) are its steps.
//
// The window reads its own context (`evidence.exceptionContext`): the organization's limit and a
// renewal waiting for the next deploy. While that reads, the body is a skeleton; if it fails, the
// window says so with a retry, and the exception itself is untouched. Renew leads the footer once the
// exception ends within three days; before that, End and Renew are equal secondary actions.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatRecentDate, formatRelative } from "@repo/format";
import { Input } from "@repo/ui/input";
import { StatusBadge } from "@repo/ui/status-badge";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { Skeleton } from "@repo/ui/skeleton";
import { useTranslations } from "next-intl";
import { type ReactNode, useId, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { endExceptionAction, withdrawRenewalAction } from "@/app/server/actions/evidence-exceptions";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import type { ExceptionContext } from "@/lib/rpc/procedures/evidence";
import { planReport } from "../chain/chain-model";
import { inForceOf, isEnding } from "../evidence-derive";
import type { ExceptionMode } from "../evidence-url";
import { ExceptionNew } from "./exception-new";
import { useCopyLink } from "../use-copy-link";
import { ExceptionRenew } from "./exception-renew";
import {
	EvidenceDialog,
	EvidenceDialogBody,
	EvidenceDialogFooter,
	EvidenceDialogHeader,
	Fact,
	FactGroup,
	useCheckName,
} from "./evidence-dialog";
import { FIELD_LABEL, sentenceCase } from "./exception-parts";
import { WindowEmpty, WindowError } from "./window-states";

/** The window's own read, as the modal host hands it over. */
interface ExceptionContextRead {
	data: ExceptionContext | undefined;
	isError: boolean;
	refetch: () => void;
}

/** The end step's form: an optional note, bounded as the mockup's field (the server allows 500). */
const endSchema = z.object({ note: z.string().trim().max(200) });

/** The Exception window for the exception recorded on `jobId` (else the row's first in force). */
export function ExceptionDialog({
	row,
	scope,
	jobId,
	now,
	context,
	mode,
	onMode,
	onClose,
	onOpenReceipt,
}: {
	row: EvidenceListRow;
	scope: string;
	jobId: string | null;
	now: number;
	/** The organization's limit and a waiting renewal (`evidence.exceptionContext`). */
	context: ExceptionContextRead;
	/** `end` confirms ending it, with an optional note; `renew` sets what the next deploy carries; `new` grants one. */
	mode: ExceptionMode;
	onMode: (mode: ExceptionMode) => void;
	onClose: () => void;
	onOpenReceipt: () => void;
}) {
	const t = useTranslations("evidence.exceptionWindow");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const checkName = useCheckName();
	const noteId = useId();
	const w = mode === "new" ? null : (row.exceptions.find((e) => e.jobId === jobId) ?? row.exceptions[0] ?? null);
	// A refusal (not allowed, already ended) is said inside the window, beside the button pressed.
	const [refusal, setRefusal] = useState<string | null>(null);
	const form = useForm<z.infer<typeof endSchema>>({ resolver: zodResolver(endSchema), defaultValues: { note: "" } });
	const end = useActionMutation(endExceptionAction, {
		invalidates: [orpc.evidence.page.key(), orpc.evidence.exceptionContext.key()],
		// The window closes onto the chain, which no longer shows the exception: that is the answer.
		outcome: { on: "screen" },
		onRefusal: (error) => setRefusal(error.message),
		// Ended: it is no longer in force, so there is nothing left to show in this window.
		onSuccess: () => onClose(),
	});
	const withdraw = useActionMutation(withdrawRenewalAction, {
		invalidates: [orpc.evidence.exceptionContext.key()],
		// The renewal leaves this window: that is the answer.
		outcome: { on: "screen" },
		onRefusal: (error) => setRefusal(error.message),
	});
	// Each result is on screen (feedback SPEC row 1): an ended exception leaves the chain, a withdrawn
	// renewal leaves this window, a copied link says so on its own button. None raises a toast.
	const link = useCopyLink();

	// The window's own read: a skeleton while it reads, a retry if it fails. The page behind is untouched.
	if (!context.data) {
		return (
			<EvidenceDialog onClose={onClose}>
				<EvidenceDialogHeader provider={row.provider} title={t("title")} scope={scope} />
				<EvidenceDialogBody>
					{context.isError ? (
						<WindowError
							title={t("contextErrorTitle")}
							description={t("contextErrorDescription")}
							onRetry={context.refetch}
						/>
					) : (
						<div className="space-y-3" aria-busy="true">
							<Skeleton className="h-16 w-full rounded-md" />
							<Skeleton className="h-32 w-full rounded-md" />
						</div>
					)}
				</EvidenceDialogBody>
			</EvidenceDialog>
		);
	}
	const ctx = context.data;

	if (mode === "new") {
		return <ExceptionNew row={row} scope={scope} capHours={ctx.capHours} now={now} onClose={onClose} onQueued={onClose} />;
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
	const expiry = w.expiry;
	// Renewing needs an end to count from, and an exception still in force.
	const renewable = w.active && expiry !== null;
	// A renewal belongs to this window only when it renews THIS exception.
	const renewal = ctx.renewal && ctx.renewal.renewsJobId === w.jobId ? ctx.renewal : null;

	// Granting, renewing and ending are deploy decisions. Without deploy on the project the actions stay
	// visible but disabled, the reason said once, and the link is the one thing to do with it.
	const readOnlyReason = ctx.canDeploy ? null : t("readOnlyReason", { project: row.projectName });

	// What the exception covers, by name, for the title and the sentences.
	const checks = [...new Set(w.controls.map((id) => checkName(id)))].join(", ");
	// "Still fails on this design" is judged on the plan-time report of the apply in force: the design
	// that runs, which the exception covers. A newer plan that passes the checks is said beside it.
	const designReport = live ? live.receipt.receipt.report : planReport(row);
	const covered = (designReport?.controls ?? []).filter((c) => w.controls.includes(c.id));
	const stillFails = covered.length > 0 ? covered.some((c) => c.status === "fail") : null;
	const newer = row.verify && live && row.verify.jobId !== live.jobId ? row.verify : null;
	const newerPassesAt =
		newer && w.controls.every((id) => newer.report.controls.some((c) => c.id === id && c.status === "pass")) ? newer.evaluatedAt : null;
	const designFinding = covered.flatMap((c) => c.findings ?? [])[0]?.message ?? null;

	if (mode === "renew" && renewable && expiry && ctx.canDeploy) {
		return (
			<ExceptionRenew
				provider={row.provider}
				scope={scope}
				waiver={{ ...w, expiry }}
				context={ctx}
				stillFails={stillFails}
				finding={designFinding}
				newerPassesAt={newerPassesAt}
				now={now}
				onBack={() => onMode("view")}
				onClose={onClose}
				onRenewed={() => onMode("view")}
			/>
		);
	}

	if (mode === "end" && ctx.canDeploy) {
		const noteError = form.formState.errors.note?.message;
		return (
			<EvidenceDialog onClose={onClose} role="alertdialog" narrow>
				<EvidenceDialogHeader title={t("endTitle")} scope={scope} />
				<form
					className="flex min-h-0 flex-1 flex-col"
					onSubmit={form.handleSubmit((values) => {
						setRefusal(null);
						end.mutate({ jobId: exceptionJobId, note: values.note || undefined });
					})}
				>
					<EvidenceDialogBody className="space-y-4">
						<p className="text-ui-md leading-relaxed text-text-primary">
							{t("endLead", { env: `${row.projectName} / ${row.environmentName}`, check: checks.toLocaleLowerCase(locale) })}
						</p>
						<p className="text-ui-sm leading-relaxed text-text-secondary">
							{t("endKept", { when: formatRecentDate(w.createdAt, "date", undefined, zone, locale) })}
						</p>
						<div className="space-y-1.5">
							<label htmlFor={noteId} className={FIELD_LABEL}>
								{t("noteLabel")} <span className="font-normal text-text-tertiary">{t("optional")}</span>
							</label>
							<Input
								id={noteId}
								maxLength={200}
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
						<Button type="button" variant="ghost" onClick={() => onMode("view")}>
							{t("cancel")}
						</Button>
						<Button type="submit" pending={end.isPending}>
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

	const left = w.expiry ? formatRelative(w.expiry, new Date(now), locale) : "";
	return (
		<EvidenceDialog onClose={onClose}>
			<EvidenceDialogHeader
				provider={row.provider}
				title={t("titleFor", { check: checks.toLocaleLowerCase(locale) })}
				scope={scope}
			/>
			<EvidenceDialogBody className="space-y-4">
				<div>
					{w.ended ? (
						<StatusBadge status="ended" tier="disabled" label={t("state.ended")} />
					) : ending && w.expiry ? (
						<StatusBadge status="ending" tier="caution" label={t("state.ending", { left })} className="text-text-primary" />
					) : (
						<StatusBadge status="in force" tier="caution" label={t("state.inForce")} className="text-text-primary" />
					)}
				</div>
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
									{t.rich("foundValue", {
										finding: sentenceCase(f.message, locale),
										address: f.address,
										mono: (chunks: ReactNode) => <code className="font-mono text-ui-sm text-text-primary">{chunks}</code>,
									})}
								</span>
							))}
						</Fact>
					) : null}
					<Fact term={t("why")}>
						<q>{w.reason}</q>
					</Fact>
					<Fact term={t("owner")}>
						{t("ownerValue", {
							name: w.byName || w.by || t("someone"),
							when: formatRecentDate(w.createdAt, "datetime", undefined, zone, locale),
						})}
					</Fact>
					<Fact term={t("ends")}>
						{w.ended
							? t("endedEarly", { when: formatRecentDate(w.ended.at, "datetime", undefined, zone, locale) })
							: w.expiry
								? formatRecentDate(w.expiry, "datetime", undefined, zone, locale)
								: t("noEnd")}
					</Fact>
					{renewal ? (
						<Fact term={t("renewal.label")}>
							<span className="block">
								{Date.parse(renewal.expiry) > now
									? t("renewal.waiting", { when: formatRecentDate(renewal.expiry, "datetime", undefined, zone, locale) })
									: t("renewal.expired", { when: formatRecentDate(renewal.expiry, "datetime", undefined, zone, locale) })}
							</span>
							<q className="mt-0.5 block text-text-secondary">{renewal.reason}</q>
							<span className="mt-0.5 block text-ui-sm text-text-tertiary">
								{renewal.byName
									? t("renewal.by", {
											name: renewal.byName,
											when: formatRelative(renewal.createdAt, new Date(now), locale),
										})
									: t("renewal.byUnknown", { when: formatRelative(renewal.createdAt, new Date(now), locale) })}
							</span>
							<DisabledReason reason={readOnlyReason}>
								<Button
									type="button"
									variant="link"
									size="sm"
									className="mt-1 h-auto px-0"
									disabled={Boolean(readOnlyReason)}
									pending={withdraw.isPending}
									onClick={() => {
										setRefusal(null);
										withdraw.mutate({ renewalId: renewal.id });
									}}
								>
									{t("renewal.withdraw")}
								</Button>
							</DisabledReason>
						</Fact>
					) : null}
					{sealedHere ? (
						<Fact term={t("sealed")}>
							{t.rich("sealedValue", {
								job: w.jobId.slice(0, 8),
								mono: (chunks: ReactNode) => <code className="font-mono text-ui-sm text-text-primary">{chunks}</code>,
							})}{" "}
							·{" "}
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
				{w.ended ? null : (
					<p className="text-ui-sm leading-relaxed text-text-secondary">
						{t.rich("whenEnds", { b: (chunks: ReactNode) => <span className="font-medium text-text-primary">{chunks}</span> })}
					</p>
				)}
				{refusal ? (
					<p role="alert" className="text-ui-md text-destructive">
						{refusal}
					</p>
				) : null}
			</EvidenceDialogBody>
			<EvidenceDialogFooter aside={readOnlyReason}>
				{readOnlyReason ? (
					<Button variant="outline" onClick={() => link.copy(window.location.href)}>
						<span role="status" aria-live="polite">
							{link.state === "copied"
								? t("linkCopied")
								: link.state === "failed"
									? t("linkCopyFailed")
									: t("copyLink")}
						</span>
					</Button>
				) : null}
				{w.ended ? null : (
					<DisabledReason reason={readOnlyReason}>
						<Button variant="ghost" disabled={Boolean(readOnlyReason)} onClick={() => onMode("end")}>
							{t("end")}
						</Button>
					</DisabledReason>
				)}
				{renewable ? (
					<DisabledReason reason={readOnlyReason}>
						<Button
							variant={ending && !renewal && !readOnlyReason ? "default" : "outline"}
							disabled={Boolean(readOnlyReason)}
							onClick={() => onMode("renew")}
						>
							{t("renew")}
						</Button>
					</DisabledReason>
				) : null}
				<Button variant={w.ended ? "outline" : "ghost"} onClick={onClose}>
					{t("close")}
				</Button>
			</EvidenceDialogFooter>
		</EvidenceDialog>
	);
}
