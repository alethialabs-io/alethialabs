"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one place that decides which window is open over the page: the address says (`open=` and the
// window's own params, components/evidence/evidence-url.ts), so a link opens a window, Back closes it,
// and Reload keeps it. A window never opens a second window on top of itself: going from one to
// another REPLACES it (Receipt → Checks, Checks → Exception), through `onOpen`.

import { useTranslations } from "next-intl";
import { DEFAULT_EXCEPTION_CAP_HOURS } from "@/lib/evidence/exception-policy";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { cloudLabel } from "../chain/env-chain";
import type { DriftMode, EvidenceView, ModalKey } from "../evidence-url";
import { ChecksDialog } from "./checks-dialog";
import { DriftDialog } from "./drift-dialog";
import { ExceptionDialog } from "./exception-dialog";
import { ReceiptDialog } from "./receipt-dialog";

/** The open window, if any, over the selected environment. */
export function EvidenceModals({
	row,
	org,
	view,
	now,
	onClose,
	onOpen,
	onPatch,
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
}) {
	const t = useTranslations("evidence.chain");
	if (!row || !view.open) return null;
	const scope = t("scope", {
		env: `${row.projectName} / ${row.environmentName}`,
		cloud: cloudLabel(row.provider) || "—",
		region: row.region,
	});

	switch (view.open) {
		case "receipt":
			return (
				<ReceiptDialog
					row={row}
					scope={scope}
					fromHistory={view.fromHistory}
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
					capHours={DEFAULT_EXCEPTION_CAP_HOURS}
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
		default:
			// `history` opens once the earlier-applies read ships; a link to it lands on the page.
			return null;
	}
}
