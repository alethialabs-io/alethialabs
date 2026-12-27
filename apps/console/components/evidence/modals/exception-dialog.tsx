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
import { formatDate, formatRelative } from "@repo/format";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge } from "@repo/ui/status-badge";
import { Textarea } from "@repo/ui/textarea";
import { ShieldEllipsis, ShieldOff } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { endExceptionAction, withdrawRenewalAction } from "@/app/server/actions/evidence-exceptions";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { orpc } from "@/lib/rpc/client";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import type { ExceptionContext } from "@/lib/rpc/procedures/evidence";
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
	VerdictBand,
	useCheckName,
} from "./evidence-dialog";
import { WindowEmpty, WindowError } from "./window-states";

/** The window's own read, as the modal host hands it over. */
interface ExceptionContextRead {
	data: ExceptionContext | undefined;
	isError: boolean;
	refetch: () => void;
}

/** The end step's form: an optional note, bounded as the server bounds it. */
const endSchema = z.object({ note: z.string().trim().max(500) });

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

	if (mode === "renew" && renewable && expiry && ctx.canDeploy) {
		return (
			<ExceptionRenew
				provider={row.provider}
				scope={scope}
				waiver={{ ...w, expiry }}
				context={ctx}
				stillFails={
					row.verify
						? row.verify.report.controls.some((c) => w.controls.includes(c.id) && c.status === "fail")
						: null
				}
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
							? t("inForceUntil", { when: formatDate(w.expiry, "datetime", zone, locale) })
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
					<Fact term={t("recorded")}>{formatDate(w.createdAt, "datetime", zone, locale)}</Fact>
					{renewal ? (
						<Fact term={t("renewal.label")}>
							<span className="block">
								{Date.parse(renewal.expiry) > now
									? t("renewal.waiting", { when: formatDate(renewal.expiry, "datetime", zone, locale) })
									: t("renewal.expired", { when: formatDate(renewal.expiry, "datetime", zone, locale) })}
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
				{refusal ? (
					<p role="alert" className="text-ui-md text-destructive">
						{refusal}
					</p>
				) : null}
			</EvidenceDialogBody>
			<EvidenceDialogFooter aside={readOnlyReason}>
				<Button variant="outline" onClick={onClose}>
					{t("close")}
				</Button>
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
				<DisabledReason reason={readOnlyReason}>
					<Button variant="outline" disabled={Boolean(readOnlyReason)} onClick={() => onMode("end")}>
						{t("end")}
					</Button>
				</DisabledReason>
				{renewable ? (
					<DisabledReason reason={readOnlyReason}>
						<Button
							variant={ending && !readOnlyReason ? "default" : "outline"}
							disabled={Boolean(readOnlyReason)}
							onClick={() => onMode("renew")}
						>
							{t("renew")}
						</Button>
					</DisabledReason>
				) : null}
			</EvidenceDialogFooter>
		</EvidenceDialog>
	);
}
