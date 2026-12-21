"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The run page's Engine block (IAC-P2f, docs/design/iac-engine-selection.md §4.3): which OpenTofu the
// job asked for, which it ran, where the binary came from and why — and, under it, the resolver's
// findings. A warning (past upstream support, flagged, untested) is a `StatusBadge` on the caution
// tier with its sentence; a notice (the ratchet raised the version) is plain text. None of them
// blocked the run (founder ruling Q2), so none of them reads as a failure.
//
// It sits inside the page's existing "Job details" section, so it has no heading of its own: a caption
// line names it, and the facts are the console's one label-and-value list (`FactList`/`Fact`).
//
// A job from before the resolver shows the same block from what it recorded (requested, ran and, on a
// mismatch, the reason). A job that recorded no engine renders nothing.

import { useTranslations } from "next-intl";
import type { JobsT } from "@/components/jobs/jobs-facets";
import { Fact, FactList } from "@/components/settings/usage/usage-primitives";
import { parseIacEngine } from "@/lib/iac-engine/metadata";
import { StatusBadge } from "@repo/ui/status-badge";

/** The engine sources the runner writes; each has a sentence in the `jobs.engine.source` catalogue. */
const SOURCES = ["baked", "download", "cache", "path"] as const;

/** Narrows a recorded engine source to one the catalogue words. */
function isKnownSource(source: string): source is (typeof SOURCES)[number] {
	return SOURCES.some((known) => known === source);
}

/** The source sentence for a recorded engine source, in the interface language. An unknown source shows as recorded. */
export function engineSourceLabel(t: JobsT, source: string): string {
	return isKnownSource(source) ? t(`engine.source.${source}`) : source;
}

/** The job's OpenTofu engine block, from its `execution_metadata`; nothing when none was recorded. */
export function EngineVersion({ metadata }: { metadata: { iac_engine?: unknown } | null | undefined }) {
	const t = useTranslations("jobs");
	const engine = parseIacEngine(metadata);
	if (!engine) return null;
	const warnings = engine.warnings.filter((w) => w.level === "warning");
	const notices = engine.warnings.filter((w) => w.level === "notice");
	const ranDiffers = engine.ran !== null && engine.ran !== engine.resolved;
	return (
		<div className="mt-3 space-y-2" data-testid="engine-version">
			<p className="text-ui-sm font-medium text-text-primary">{t("engine.title")}</p>
			<div className="overflow-hidden rounded-md border border-border">
				<FactList>
					<Fact label={t("engine.requested")} value={engine.requested} />
					<Fact
						label={t("engine.running")}
						value={engine.resolved}
						sub={ranDiffers ? t("engine.reported", { version: engine.ran ?? "" }) : undefined}
					/>
					{engine.source && <Fact label={t("engine.sourceLabel")} value={engineSourceLabel(t, engine.source)} />}
				</FactList>
			</div>
			{/* The why is a sentence, so it is set as one rather than squeezed into a value column. */}
			{engine.reason !== "" && (
				<p className="text-ui-sm text-text-secondary">
					<span className="text-text-tertiary">{t("engine.why")} </span>
					<span>{engine.reason}</span>
				</p>
			)}
			{warnings.map((w) => (
				<div key={`${w.code}:${w.message}`} className="flex items-start gap-2" data-engine-warning={w.code}>
					<StatusBadge status="warning" tier="caution" label={t("engine.warning")} className="shrink-0" />
					<p className="text-ui-sm text-text-primary">{w.message}</p>
				</div>
			))}
			{notices.map((n) => (
				<p key={`${n.code}:${n.message}`} className="text-ui-sm text-text-secondary" data-engine-notice={n.code}>
					{n.message}
				</p>
			))}
		</div>
	);
}
