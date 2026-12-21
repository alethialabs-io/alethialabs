// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The drawer's Drift tab: per-resource divergence (kind pill + tofu address + type),
// or the in-sync/never-scanned states. Purposeful empty state when no drift scan has
// ever recorded a posture for this environment.

import { formatRelative } from "@repo/format";
import { cn } from "@repo/ui/utils";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import type { EvidenceEnvRow } from "../evidence-derive";
import { EVIDENCE_HELP } from "../evidence-help";
import { kindTone, TONE_TEXT } from "../evidence-status";
import { TabEmpty } from "./tab-empty";
import { useTranslations } from "next-intl";

/** The Drift tab body. */
export function DriftTab({ row }: { row: EvidenceEnvRow }) {
	const t = useTranslations("evidence.driftTab");
	const formatLocale = useFormatLocale();
	const drift = row.drift;
	if (!drift) {
		return (
			<TabEmpty
				icon="rotate"
				title={t("emptyTitle")}
				description={t("emptyDescription")}
				docsHref={EVIDENCE_HELP.drift.docsHref}
			/>
		);
	}

	return (
		<div className="flex flex-col gap-3">
			<div className="font-mono text-ui-xs text-text-secondary">
				{drift.inSync
					? t("inSync", { when: formatRelative(drift.scannedAt, undefined, formatLocale) })
					: t("diverged", { count: drift.drifted, when: formatRelative(drift.scannedAt, undefined, formatLocale) })}
			</div>
			{drift.details.length > 0 && (
				<div className="flex flex-col overflow-hidden rounded-md border">
					{drift.details.map((d) => (
						<div
							key={d.address}
							className="flex items-center gap-3 border-b border-border-faint bg-surface px-3 py-2.5 last:border-0"
						>
							<span
								className={cn(
									"shrink-0 rounded-full border border-border-strong px-2 py-0.5 font-mono text-ui-3xs uppercase tracking-wide",
									TONE_TEXT[kindTone(d.kind)],
								)}
							>
								{d.kind}
							</span>
							<div className="min-w-0 flex-1">
								<div className="truncate font-mono text-ui-xs text-text-primary">
									{d.address}
								</div>
								<div className="mt-0.5 font-mono text-ui-2xs text-text-tertiary">
									{d.type}
								</div>
							</div>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
