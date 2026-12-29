"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Drift window (`open=drift`, `mode=redeploy`; SPEC §2.3, MODALS.md "Drift"). Verdict first (how
// many resources no longer match), then when it was found and last checked, then the resources with
// the NAMES of the attributes that changed — never their values (`DriftDetail.attributes` holds paths
// only, because values can hold secrets). Only the actions that exist: Re-check now
// (`detectDriftAction`) and Redeploy to restore, whose explanation is a second step inside the same
// window (`mode=redeploy`) ending in "Plan the redeploy" (`planEnvironmentAction`). Nothing here
// offers to "accept" a change: no model for that exists; the honest way to keep a change is to put it
// in the design, and the redeploy step says so. As the mockup draws it: no status pill and no verdict
// band (the title says it), the cadence on the Last check row, each resource's type in words beside
// its address, and the two honest notes as plain text, not boxed.

import { formatRecentDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { detectDriftAction, planEnvironmentAction } from "@/app/server/actions/canvas-writes";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import { useEvidenceDriftChecks } from "@/lib/query/use-evidence-history";
import { DRIFT_CADENCE_MS, tierForStage } from "@/lib/drift/schedule";
import { resourceTypeLabel } from "@/lib/plan/parse-plan";
import { jobDetailHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import { TickStrip } from "../chain/tick-strip";
import { inForceOf } from "../evidence-derive";
import type { DriftMode } from "../evidence-url";
import {
	EvidenceDialog,
	EvidenceDialogBody,
	EvidenceDialogFooter,
	EvidenceDialogHeader,
	Fact,
	FactGroup,
	WindowNote,
} from "./evidence-dialog";
import { WindowEmpty } from "./window-states";
import { useDisplayZone, useRelativeTime } from "@/components/time/relative-time";

/** The Drift window, on its detail or its redeploy step. */
export function DriftDialog({
	row,
	org,
	scope,
	mode,
	onClose,
	onMode,
}: {
	row: EvidenceListRow;
	org: string;
	scope: string;
	mode: DriftMode;
	onClose: () => void;
	onMode: (mode: DriftMode) => void;
}) {
	const rel = useRelativeTime();
	const t = useTranslations("evidence.driftWindow");
	const locale = useFormatLocale();
	const zone = useDisplayZone();
	const router = useRouter();
	const drift = row.drift;
	const target = { projectId: row.projectId, environmentId: row.environmentId };
	// A refusal (a viewer, a quota) is said inside the window, beside the button pressed.
	const [refusal, setRefusal] = useState<string | null>(null);
	const resourcesId = useId();
	// The checks since the apply in force (S7): first detected, and the ticks.
	const checksRead = useEvidenceDriftChecks(row.environmentId, Boolean(drift) && !row.destroyed);
	const since = inForceOf(row)?.at ?? null;
	const checks = (checksRead.data?.checks ?? []).filter((c) => !since || c.at >= since);
	const firstChanged = checks.find((c) => !c.inSync) ?? null;
	const matchedCount = firstChanged ? checks.indexOf(firstChanged) : checks.length;
	const tier = tierForStage(row.stage);
	const recheck = useActionMutation(detectDriftAction, {
		invalidates: [orpc.evidence.page.key()],
		outcome: { on: "elsewhere", say: () => t("recheckQueued") },
		onRefusal: (error) => setRefusal(error.message),
	});
	const plan = useActionMutation(planEnvironmentAction, {
		invalidates: [orpc.evidence.page.key()],
		onRefusal: (error) => setRefusal(error.message),
		outcome: { on: "screen" },
		// The plan is a job with its own page: go there, where it runs and then asks for the apply.
		onSuccess: (data) => router.push(jobDetailHref(org, data.jobId)),
	});

	if (!drift) {
		return (
			<EvidenceDialog onClose={onClose}>
				<EvidenceDialogHeader provider={row.provider} title={t("titleNever")} scope={scope} />
				<EvidenceDialogBody>
					<WindowEmpty title={t("neverTitle")} description={t("neverDescription")} />
				</EvidenceDialogBody>
				<EvidenceDialogFooter aside={refusal}>
					<Button pending={recheck.isPending} onClick={() => recheck.mutate(target)}>
						<RefreshCw aria-hidden />
						{t("checkNow")}
					</Button>
				</EvidenceDialogFooter>
			</EvidenceDialog>
		);
	}

	const changed = drift.details;

	if (mode === "redeploy") {
		return (
			<EvidenceDialog onClose={onClose}>
				<EvidenceDialogHeader
					provider={row.provider}
					title={t("redeployTitle")}
					scope={scope}
					back={{ label: t("back"), onBack: () => onMode("detail") }}
				/>
				<EvidenceDialogBody>
					<p className="text-ui-md leading-relaxed text-text-primary">{t("redeployLead", { count: drift.drifted })}</p>
					<ol className="space-y-0">
						{(["plan", "checks", "review"] as const).map((stage, i) => (
							<li key={stage} className="relative flex gap-3.5 pb-5 last:pb-0">
								{i < 2 ? <span aria-hidden className="absolute top-7 left-[13px] h-[calc(100%-1.75rem)] w-px bg-border" /> : null}
								<span
									aria-hidden
									className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border-strong text-ui-sm text-text-primary"
								>
									{i + 1}
								</span>
								<div className="pt-0.5">
									<p className="text-ui-md font-medium text-text-primary">{t(`stage.${stage}.title`)}</p>
									<p className="mt-0.5 text-ui-sm leading-relaxed text-text-secondary">{t(`stage.${stage}.detail`)}</p>
								</div>
							</li>
						))}
					</ol>
					<WindowNote>{t("keepChange")}</WindowNote>
				</EvidenceDialogBody>
				<EvidenceDialogFooter aside={refusal}>
					<Button variant="outline" onClick={() => onMode("detail")}>
						{t("back")}
					</Button>
					<Button pending={plan.isPending} onClick={() => plan.mutate(target)}>
						{t("planRedeploy")}
					</Button>
				</EvidenceDialogFooter>
			</EvidenceDialog>
		);
	}

	return (
		<EvidenceDialog onClose={onClose}>
			<EvidenceDialogHeader provider={row.provider} title={drift.inSync ? t("titleInSync") : t("title")} scope={scope} />
			<EvidenceDialogBody>
				{drift.inSync ? <p className="text-ui-md leading-relaxed text-text-primary">{t("verdictInSync")}</p> : null}
				<FactGroup>
					{!drift.inSync && firstChanged ? (
						<Fact term={t("firstDetected")}>{formatRecentDate(firstChanged.at, "datetime", undefined, zone, locale)}</Fact>
					) : null}
					<Fact term={t("lastCheck")}>
						{t(drift.inSync ? "lastCheckMatched" : "lastCheckChanged", {
							when: formatRecentDate(drift.scannedAt, "datetime", undefined, zone, locale),
							ago: rel(drift.scannedAt),
						})}{" "}
						· {t(`cadence.${tier}`, { hours: DRIFT_CADENCE_MS[tier] / 3_600_000 })}
					</Fact>
					{checks.length > 0 ? (
						<Fact term={t("sinceApply")}>
							<span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1">
								<TickStrip checks={checks} summary={false} />
								<span className="text-ui-sm text-text-secondary">
									{matchedCount === checks.length
										? t("ticksMatched", { count: checks.length })
										: t("ticksThen", { matched: matchedCount, changed: checks.length - matchedCount })}
								</span>
							</span>
						</Fact>
					) : null}
				</FactGroup>
				{changed.length > 0 ? (
					<div role="group" aria-labelledby={resourcesId}>
						<p id={resourcesId} className="mb-2 text-ui-sm font-medium text-text-primary">
							{t("resourcesLabel", { count: changed.length })}
						</p>
						<ul className="divide-y divide-border rounded-md border border-border">
							{changed.map((d) => (
								<li key={d.address} className="px-4 py-3">
									<div className="flex min-w-0 items-baseline justify-between gap-4">
										<code title={d.address} className="min-w-0 truncate font-mono text-ui-md text-text-primary">
											{d.address}
										</code>
										<span className="shrink-0 text-ui-sm text-text-secondary">
											{d.kind === "deleted" ? t("deleted") : resourceTypeLabel(d.type)}
										</span>
									</div>
									<p className="mt-0.5 text-ui-sm text-text-secondary">
										{d.kind === "deleted" ? (
											t("deletedBody")
										) : d.attributes && d.attributes.length > 0 ? (
											<>
												{t("changedLead")}{" "}
												{d.attributes.map((a, i) => (
													<span key={a}>
														{i > 0 ? ", " : null}
														<code className="font-mono text-text-primary">{a}</code>
													</span>
												))}
											</>
										) : (
											t("changedUnknown")
										)}
									</p>
								</li>
							))}
						</ul>
						<p className="mt-2 text-ui-sm text-text-secondary">{t("valuesNote")}</p>
					</div>
				) : null}
				<p className="text-ui-sm leading-relaxed text-text-secondary">{t("honesty")}</p>
			</EvidenceDialogBody>
			<EvidenceDialogFooter aside={refusal}>
				<Button variant={drift.inSync ? "default" : "outline"} pending={recheck.isPending} onClick={() => recheck.mutate(target)}>
					<RefreshCw aria-hidden />
					{t("recheck")}
				</Button>
				{drift.inSync ? null : <Button onClick={() => onMode("redeploy")}>{t("redeploy")}</Button>}
			</EvidenceDialogFooter>
		</EvidenceDialog>
	);
}
