"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one place that decides which window is open over the page: the address says (`open=` and the
// window's own params, components/evidence/evidence-url.ts), so a link opens a window, Back closes it,
// and Reload keeps it. A window never opens a second window on top of itself: going from one to
// another REPLACES it (Receipt → Checks, Checks → Exception), through `onOpen`.

import { Skeleton } from "@repo/ui/skeleton";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { useEvidenceHistory } from "@/lib/query/use-evidence-history";
import { orpc } from "@/lib/rpc/client";
import { cloudLabel } from "../chain/env-chain";
import type { DriftMode, EvidenceView, ModalKey } from "../evidence-url";
import { ChecksDialog } from "./checks-dialog";
import { DriftDialog } from "./drift-dialog";
import { ExceptionDialog } from "./exception-dialog";
import { EvidenceDialog, EvidenceDialogBody, EvidenceDialogHeader } from "./evidence-dialog";
import { ExportDialog } from "./export-dialog";
import { HistoryDialog } from "./history-dialog";
import { ReceiptDialog } from "./receipt-dialog";
import { WindowEmpty } from "./window-states";

/** The open window, if any, over the selected environment. */
export function EvidenceModals({
	row,
	org,
	view,
	now,
	onClose,
	onOpen,
	onPatch,
	onAsOf,
}: {
	row: EvidenceListRow | null;
	org: string;
	view: EvidenceView;
	now: number;
	onClose: () => void;
	/** Replaces the open window with another (a new history entry, so Back returns). */
	onOpen: (open: ModalKey, extra?: Record<string, string>) => void;
	/** Changes the open window's own params in place (a step, a segment). */
	onPatch: (patch: Record<string, string | null>) => void;
	/** Shows the chain as of a day (closing the window), or back to today (null). */
	onAsOf: (day: string | null) => void;
}) {
	const t = useTranslations("evidence.chain");
	// An earlier apply's receipt, opened from History: read from the same walk History drew (S8).
	const historicalJob = view.open === "receipt" && view.fromHistory ? view.exception : null;
	const history = useEvidenceHistory(row?.environmentId ?? "", Boolean(row && historicalJob));
	// The Exception window's own read: the org's limit and a renewal waiting for the next deploy.
	const exceptionContext = useQuery({
		...orpc.evidence.exceptionContext.queryOptions({ input: { environmentId: row?.environmentId ?? undefined } }),
		enabled: Boolean(row) && view.open === "exception",
	});
	if (!row || !view.open) return null;
	const historical = historicalJob ? (history.rows.find((a) => a.jobId === historicalJob) ?? null) : null;
	const scope = t("scope", {
		env: `${row.projectName} / ${row.environmentName}`,
		cloud: cloudLabel(row.provider) || "—",
		region: row.region,
	});

	switch (view.open) {
		case "receipt":
			// Never the row's receipt in place of the one asked for: wait for it, or say it is not there.
			if (historicalJob && !historical) {
				return (
					<HistoricalReceiptMissing
						row={row}
						scope={scope}
						pending={history.isPending || history.loadingMore}
						onClose={onClose}
						onBack={() => onOpen("history")}
					/>
				);
			}
			return (
				<ReceiptDialog
					row={row}
					scope={scope}
					fromHistory={view.fromHistory}
					historical={historical}
					onClose={onClose}
					onShowChecks={(phase) => onOpen("controls", { phase })}
					onBackToHistory={() => onOpen("history")}
				/>
			);
		case "controls":
			return (
				<ChecksDialog
					row={row}
					org={org}
					scope={scope}
					phase={view.phase}
					check={view.check}
					onClose={onClose}
					onPhase={(phase) => onPatch({ phase: phase === "before" ? null : phase })}
					onViewException={(job) => onOpen("exception", { job })}
					onDeployWithException={() =>
						onOpen("exception", { mode: "new", ...(row.verify ? { job: row.verify.jobId } : {}) })
					}
				/>
			);
		case "drift":
			return (
				<DriftDialog
					row={row}
					org={org}
					scope={scope}
					mode={view.driftMode}
					onClose={onClose}
					onMode={(mode: DriftMode) => onOpen("drift", mode === "redeploy" ? { mode } : {})}
				/>
			);
		case "exception":
			return (
				<ExceptionDialog
					row={row}
					scope={scope}
					jobId={view.exception}
					now={now}
					context={{
						data: exceptionContext.data,
						isError: exceptionContext.isError,
						refetch: () => void exceptionContext.refetch(),
					}}
					mode={view.exceptionMode}
					onMode={(mode) =>
						onOpen("exception", {
							...(view.exception ? { job: view.exception } : {}),
							...(mode === "view" ? {} : { mode }),
						})
					}
					onClose={onClose}
					onOpenReceipt={() => onOpen("receipt")}
				/>
			);
		case "export":
			return (
				<ExportDialog
					row={row}
					org={org}
					scope={view.exportScope}
					asOf={view.at}
					now={now}
					onScope={(scope) => onPatch({ scope: scope === "env" ? null : scope })}
					onClose={onClose}
				/>
			);
		case "history":
			return (
				<HistoryDialog
					row={row}
					scope={scope}
					at={view.at}
					now={now}
					onAsOf={onAsOf}
					onClose={onClose}
					onOpenReceipt={(job) => onOpen("receipt", { from: "history", job })}
				/>
			);
		default:
			return null;
	}
}

/** The window for an earlier receipt not (yet) in the History walk: a skeleton while it reads, else why. */
function HistoricalReceiptMissing({
	row,
	scope,
	pending,
	onClose,
	onBack,
}: {
	row: EvidenceListRow;
	scope: string;
	pending: boolean;
	onClose: () => void;
	onBack: () => void;
}) {
	const t = useTranslations("evidence.receipt");
	return (
		<EvidenceDialog onClose={onClose}>
			<EvidenceDialogHeader
				provider={row.provider}
				title={t("titleNone")}
				scope={scope}
				back={{ label: t("backToHistory"), onBack }}
			/>
			<EvidenceDialogBody>
				{pending ? (
					<div className="space-y-3" aria-busy="true">
						<Skeleton className="h-16 w-full rounded-md" />
						<Skeleton className="h-40 w-full rounded-md" />
					</div>
				) : (
					<WindowEmpty title={t("historicalMissingTitle")} description={t("historicalMissingDescription")} />
				)}
			</EvidenceDialogBody>
		</EvidenceDialog>
	);
}
