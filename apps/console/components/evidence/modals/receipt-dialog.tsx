"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Receipt window (`open=receipt`; SPEC §2.1, MODALS.md "Receipt"). Verdict first: who signed it
// and whether the signature holds, said honestly from the server's verdict (S6) — Alethia's runner
// key today; "not signed" is its own state with a dashed seal; a signature that does not match is
// said plainly. Then the facts in three small groups, the auditor-only detail behind two
// disclosures, and one action: Download receipt. No CLI text anywhere.

import { formatDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@repo/ui/collapsible";
import { notify } from "@repo/ui/notify";
import { StatusBadge } from "@repo/ui/status-badge";
import { ArrowUpRight, BadgeCheck, ChevronDown, Download, FileQuestion, PenLine, ShieldAlert } from "lucide-react";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { saveAsFile } from "@/components/clusters/kubeconfig-download/flow";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useDisplayZone } from "@/components/time/relative-time";
import { rekorEntryUrl } from "@/lib/evidence/rekor-url";
import type { EvidenceListRow, ReceiptSignature } from "@/lib/queries/evidence-posture";
import type { SignedReceipt } from "@/types/jsonb.types";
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
	VerdictBand,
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
	const at = historical
		? historical.at
		: ((isDeploy ? live?.at : undefined) ?? body.evaluated_at ?? row.verify?.evaluatedAt ?? null);
	const day = formatDate(at, "date", zone, locale);
	const post = body.post_apply;
	const rekor = signed.rekor;
	const exception = body.exception;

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
				title={isDeploy ? t("titleApply", { day }) : t("titlePlan", { day })}
				scope={scope}
				back={back}
				status={
					statement === "unsigned" ? (
						<StatusBadge status="unsigned" tier="idle" label={t("badgeUnsigned")} />
					) : statement === "altered" ? (
						<StatusBadge status="altered" tier="failed" label={t("badgeAltered")} />
					) : (
						<StatusBadge status="signed" tier="active" label={t("badgeSigned")} />
					)
				}
			/>
			<EvidenceDialogBody>
				<VerdictBand
					seal={SEAL[statement]}
					icon={sealIcon(statement)}
					title={t(`statement.${statement}.title`)}
					detail={t(`statement.${statement}.detail`, { day })}
					chip={signed.key_id ? <MonoId value={signed.key_id} keep={14} /> : null}
				/>

				<FactGroup label={t("groupHappened")}>
					<Fact term={t("ran")}>
						{isDeploy ? t("ranDeploy") : t("ranPlan")}{" "}
						<MonoId value={jobId} keep={4} copy={false} />
					</Fact>
					<Fact term={t("when")}>{formatDate(at, "datetime", zone, locale)}</Fact>
					{body.runner ? <Fact term={t("runner")}>{body.runner}</Fact> : null}
				</FactGroup>

				<FactGroup label={t("groupBinds")}>
					<Fact term={t("digest")}>
						<MonoId value={body.plan_sha256} keep={10} />
					</Fact>
					<Fact term={t("checks")}>
						<span>
							{t(`verdict.${body.verdict}`)}
							{post ? ` · ${t("afterApply", { verdict: t(`verdict.${post.verdict}`) })}` : ""}
						</span>{" "}
						{/* The Checks window reads the apply in force; an earlier apply's checks are the receipt's own. */}
						{historical && historical.jobId !== live?.jobId ? null : (
							<button
								type="button"
								onClick={() => onShowChecks("before")}
								className="ml-1 text-ui-md text-text-primary underline decoration-border-strong underline-offset-4 hover:decoration-text-primary"
							>
								{t("showChecks")}
							</button>
						)}
					</Fact>
					{exception ? (
						<Fact term={t("exception")}>
							<span className="block">{exception.controls.map(checkName).join(", ")}</span>
							<q className="mt-1 block text-text-secondary">{exception.reason}</q>
							{exception.expiry ? (
								<span className="mt-1 block text-ui-sm text-text-secondary">
									{t("exceptionEnds", { when: formatDate(exception.expiry, "datetime", zone, locale) })}
								</span>
							) : null}
						</Fact>
					) : null}
				</FactGroup>

				{rekor ? (
					<FactGroup label={t("groupPublic")}>
						<Fact term={t("log")}>
							{t("logEntry", { index: String(rekor.log_index) })}
							{rekor.integrated_time
								? `, ${formatDate(rekor.integrated_time * 1000, "datetime", zone, locale)}`
								: ""}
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
					</FactGroup>
				) : null}

				<Disclosure label={t("groupDetail")}>
					<dl className="divide-y divide-border rounded-md border border-border">
						{signed.signature ? (
							<Fact term={t("signature")}>
								<MonoId value={signed.signature} keep={10} />
							</Fact>
						) : null}
						<Fact term={t("versions")}>
							{t("versionsValue", { tofu: body.tofu_version ?? "—", catalog: body.catalog_version })}
						</Fact>
						<Fact term={t("receiptVersion")}>{body.version}</Fact>
					</dl>
				</Disclosure>

				<Disclosure label={t("howTitle")}>
					<div className="space-y-2 text-ui-md leading-relaxed text-text-secondary">
						<p>{t("how1")}</p>
						<p>{t("how2")}</p>
						<p>{t("how3")}</p>
						{signed.public_key ? (
							<Button variant="outline" size="sm" className="mt-1" onClick={downloadKey}>
								<Download aria-hidden />
								{t("downloadKey")}
							</Button>
						) : null}
					</div>
				</Disclosure>
			</EvidenceDialogBody>
			<EvidenceDialogFooter>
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
