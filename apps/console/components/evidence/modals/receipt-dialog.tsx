"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Receipt window (`open=receipt`; SPEC §2.1, MODALS.md "Receipt"). Verdict first: who signed it
// and whether the signature holds, said honestly from the server's verdict (S6) — Alethia's runner
// key today; "not signed" is its own state with a dashed seal; a signature that does not match is
// said plainly. Then the facts as one definition list in the mockup's order (what ran, applied,
// approved, digest, checks, exception, signature, log, versions), "How to check this yourself" behind
// one disclosure (left out when there is no signature to check), and Close + Download receipt, with
// whether this apply is the one in force at the footer's left. No CLI text anywhere.

import { formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@repo/ui/collapsible";
import { notify } from "@repo/ui/notify";
import { cn } from "@repo/ui/utils";
import { ArrowUpRight, BadgeCheck, ChevronDown, Download, FileQuestion, KeyRound, PenLine, ShieldAlert } from "lucide-react";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { saveAsFile } from "@/components/clusters/kubeconfig-download/flow";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import { rekorEntryUrl } from "@/lib/evidence/rekor-url";
import type { EvidenceListRow, ReceiptSignature } from "@/lib/queries/evidence-posture";
import type { SignedReceipt } from "@/types/jsonb.types";
import { useApprovedText, useCountsText } from "../chain/chain-words";
import { inForceOf, shownReceipt } from "../evidence-derive";
import { downloadReceipt } from "../receipt-download";
import {
	EvidenceDialog,
	EvidenceDialogBody,
	EvidenceDialogFooter,
	EvidenceDialogHeader,
	Fact,
	FactGroup,
	MonoId,
	type SealKind,
	useCheckName,
} from "./evidence-dialog";
import { WindowEmpty } from "./window-states";

/** Which honest statement a receipt earns. */
export type ReceiptStatement = "platform" | "org" | "self" | "unsigned" | "altered";

/**
 * The statement a receipt earns from its algorithm and the server's verdict. Unsigned (`algorithm`
 * other than ed25519) is never a failure; a signed receipt whose signature does not match is
 * `altered`; a match is bound to whoever vouches for the key — or to nobody (`self`).
 */
export function receiptStatement(receipt: SignedReceipt, signature: ReceiptSignature | undefined): ReceiptStatement {
	if (receipt.algorithm !== "ed25519") return "unsigned";
	if (!signature || !signature.verified) return signature ? "altered" : "self";
	if (signature.ok && signature.trust === "platform") return "platform";
	if (signature.ok && signature.trust === "org") return "org";
	return "self";
}

/** The seal each statement draws. */
const SEAL: Record<ReceiptStatement, SealKind> = {
	platform: "holds",
	org: "holds",
	self: "warn",
	unsigned: "absent",
	altered: "stopped",
};

/** The seal's glyph for each statement. */
function sealIcon(statement: ReceiptStatement): ReactNode {
	if (statement === "unsigned") return <FileQuestion />;
	if (statement === "altered") return <ShieldAlert />;
	if (statement === "self") return <PenLine />;
	return <BadgeCheck />;
}

/** An identifier inside the statement (`<mono>` in the message). */
function mono(chunks: ReactNode) {
	return <code className="font-mono text-ui-sm text-text-primary">{chunks}</code>;
}

/** The Receipt window for the row's latest receipt. */
export function ReceiptDialog({
	row,
	scope,
	fromHistory,
	onClose,
	onShowChecks,
	onBackToHistory,
	historical,
}: {
	row: EvidenceListRow;
	scope: string;
	fromHistory: boolean;
	onClose: () => void;
	onShowChecks: (phase: "before" | "after") => void;
	onBackToHistory: () => void;
	/** An earlier apply's receipt opened from History (S8), with the server's verdict on it; else the row's. */
	historical?: { jobId: string; at: string; receipt: SignedReceipt; signature?: ReceiptSignature } | null;
}) {
	const t = useTranslations("evidence.receipt");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const checkName = useCheckName();
	const countsText = useCountsText();
	const approvedText = useApprovedText();
	// The apply in force, else the latest verdict's own receipt — the one the server judged the
	// signature of (`shownReceipt`, lib/rpc/procedures/evidence.ts), so the statement matches it.
	const shown = historical ? { jobId: historical.jobId, receipt: historical.receipt } : shownReceipt(row);
	const live = inForceOf(row);
	const back = fromHistory ? { label: t("backToHistory"), onBack: onBackToHistory } : undefined;

	if (!shown) {
		return (
			<EvidenceDialog onClose={onClose}>
				<EvidenceDialogHeader provider={row.provider} title={t("titleNone")} scope={scope} back={back} />
				<EvidenceDialogBody>
					<WindowEmpty title={t("emptyTitle")} description={t("emptyDescription")} />
				</EvidenceDialogBody>
			</EvidenceDialog>
		);
	}

	const signed = shown.receipt;
	const jobId = shown.jobId;
	const body = signed.receipt;
	const statement = receiptStatement(signed, historical ? historical.signature : row.signature);
	const isDeploy = historical ? true : live?.jobId === jobId;
	/** Whether this is the apply in force, whose plan, approval and deployer the row carries. */
	const current = isDeploy && live?.jobId === jobId;
	const at = historical
		? historical.at
		: ((isDeploy ? live?.at : undefined) ?? body.evaluated_at ?? row.verify?.evaluatedAt ?? null);
	const day = formatRecentDate(at, "date", undefined, zone, locale);
	const post = body.post_apply;
	const rekor = signed.rekor;
	const exception = body.exception;
	// The runner is the organization's own when the apply in force says so (S6 reads its operator).
	const selfRunner = current && live?.runnerOperator === "self";

	// A download the browser shows is its own confirmation (feedback SPEC row 1); only a failure is
	// said, and it stays until dismissed (row 7).
	/** Saves the receipt, or says it could not be saved. */
	const download = () => {
		try {
			downloadReceipt(signed, jobId);
		} catch {
			notify.problem(t("saveFailed"), { subject: `receipt:${jobId}`, retry: download });
		}
	};

	/** Saves the public key the receipt carries, for a check that does not need Alethia. */
	const downloadKey = () => {
		if (!signed.public_key) return;
		const name = `${signed.key_id ?? "receipt-key"}.pub`;
		try {
			saveAsFile(name, `${signed.public_key}\n`);
		} catch {
			notify.problem(t("saveFailed"), { subject: `receipt-key:${jobId}`, retry: downloadKey });
		}
	};

	return (
		<EvidenceDialog onClose={onClose}>
			<EvidenceDialogHeader
				provider={row.provider}
				title={isDeploy ? t(current ? "titleApply" : "titleApplyEarlier", { day }) : t("titlePlan", { day })}
				scope={scope}
				back={back}
			/>
			<EvidenceDialogBody>
				{/* The statement, boxed, with the key named inline: the mockup's receipt head. */}
				<section className="flex items-start gap-3.5 rounded-md border border-border p-4" data-verdict={SEAL[statement]}>
					<span
						aria-hidden
						className={cn(
							"flex size-8 shrink-0 items-center justify-center rounded-full border [&_svg]:size-4",
							statement === "unsigned" ? "border-dashed border-border-strong text-text-secondary" : "border-border-strong text-text-primary",
						)}
					>
						{sealIcon(statement)}
					</span>
					<div className="min-w-0 flex-1">
						<p className="text-ui-lg font-medium leading-snug text-text-primary">{t(`statement.${statement}.title`)}</p>
						<p className="mt-1 text-ui-sm leading-relaxed text-text-secondary">
							{signed.key_id && statement !== "unsigned" ? (
								<>{t.rich("statement.key", { key: signed.key_id, mono })} </>
							) : null}
							{statement === "unsigned" && body.runner && selfRunner
								? t.rich("statement.unsignedSelf", { runner: body.runner, mono })
								: t(`statement.${statement}.detail`, { day })}
						</p>
					</div>
				</section>

				<FactGroup>
					<Fact term={t("ran")}>
						{current && live?.plan?.counts ? `${countsText(live.plan.counts)} · ` : ""}
						{isDeploy ? t("ranDeploy") : t("ranPlan")} <MonoId value={jobId} keep={4} copy={false} />
					</Fact>
					<Fact term={isDeploy ? t("applied") : t("when")}>
						{formatRecentDate(at, "datetime", undefined, zone, locale)}
						{current && live?.appliedBy ? ` ${t("by", { name: live.appliedBy })}` : ""}
						{body.runner ? (
							<>
								{" "}
								{t("onRunner")} <code className="font-mono text-ui-sm">{body.runner}</code>
								{selfRunner ? ` ${t("yourRunner")}` : null}
							</>
						) : null}
					</Fact>
					{current ? (
						<Fact term={t("approved")}>
							{live?.approval ? (
								`${approvedText(live.approval)} ${t("boundBelow")}`
							) : (
								<span className="text-text-secondary">{t("notRequired")}</span>
							)}
						</Fact>
					) : null}
					<Fact term={t("digest")}>
						<MonoId value={body.plan_sha256} keep={10} />
					</Fact>
					<Fact term={t("checks")}>
						<span>
							{t(`verdict.${body.verdict}`)}
							{post ? `; ${t("afterApply", { verdict: t(`verdictAfter.${post.verdict}`) })}` : ""}.
						</span>{" "}
						{/* The Checks window reads the apply in force; an earlier apply's checks are the receipt's own. */}
						{historical && historical.jobId !== live?.jobId ? null : (
							<button
								type="button"
								onClick={() => onShowChecks("before")}
								className="text-ui-md text-text-primary underline decoration-border-strong underline-offset-4 hover:decoration-text-primary"
							>
								{t("showChecks")}
							</button>
						)}
					</Fact>
					{exception ? (
						<Fact term={t("exception")}>
							<span className="block">
								{exception.controls.map((id) => checkName(id)).join(", ")}
								{exception.expiry
									? `, ${t("exceptionUntil", { when: formatRecentDate(exception.expiry, "datetime", undefined, zone, locale) })}`
									: ""}
								. {t("exceptionSealed")}
							</span>
							<q className="mt-1 block text-text-secondary">{exception.reason}</q>
						</Fact>
					) : null}
					{signed.signature ? (
						<Fact term={t("signature")}>
							<MonoId value={signed.signature} keep={10} />
						</Fact>
					) : null}
					{rekor ? (
						<Fact term={t("log")}>
							{t("logEntry", { index: String(rekor.log_index) })}
							{rekor.integrated_time ? `, ${formatRecentDate(rekor.integrated_time * 1000, "datetime", undefined, zone, locale)}` : ""}
							.{" "}
							<a
								href={rekorEntryUrl(rekor.log_url, rekor.log_index)}
								target="_blank"
								rel="noopener noreferrer"
								className="inline-flex items-center gap-0.5 underline decoration-border-strong underline-offset-4 hover:decoration-text-primary"
							>
								{t("open")}
								<ArrowUpRight className="size-3" aria-hidden />
								<span className="sr-only">{t("opensNewTab")}</span>
							</a>
						</Fact>
					) : null}
					<Fact term={t("versions")}>
						{t("versionsValue", { tofu: body.tofu_version ?? "—", catalog: body.catalog_version })}
					</Fact>
				</FactGroup>

				{/* An unsigned receipt has nothing to check: the mockup leaves the section out. */}
				{statement === "unsigned" ? null : (
					<Disclosure label={t("howTitle")}>
						<ol className="list-decimal space-y-2 pl-5 text-ui-md leading-relaxed text-text-secondary">
							<li>{t("how1")}</li>
							<li>{t("how2")}</li>
							{rekor ? <li>{t("how3", { day })}</li> : null}
						</ol>
						{signed.public_key ? (
							<Button variant="outline" size="sm" className="mt-3" onClick={downloadKey}>
								<KeyRound aria-hidden />
								{t("downloadKey")}
							</Button>
						) : null}
					</Disclosure>
				)}
			</EvidenceDialogBody>
			<EvidenceDialogFooter aside={isDeploy ? (current ? t("inForce") : t("replaced")) : null}>
				<Button variant="ghost" onClick={onClose}>
					{t("close")}
				</Button>
				<Button onClick={download}>
					<Download aria-hidden />
					{t("download")}
				</Button>
			</EvidenceDialogFooter>
		</EvidenceDialog>
	);
}

/** A collapsed section with a plain label — what only an auditor needs. */
export function Disclosure({ label, children, defaultOpen = false }: { label: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
	return (
		<Collapsible defaultOpen={defaultOpen} className="rounded-md border border-border">
			<CollapsibleTrigger className="group flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-ui-md font-medium text-text-primary focus-visible:outline-2 focus-visible:outline-ring">
				{label}
				<ChevronDown className="size-4 text-text-secondary transition-transform group-data-[panel-open]:rotate-180" aria-hidden />
			</CollapsibleTrigger>
			<CollapsibleContent className="px-4 pb-4">{children}</CollapsibleContent>
		</Collapsible>
	);
}
