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

import { Fact, FactList } from "@/components/settings/usage/usage-primitives";
import { parseIacEngine } from "@/lib/iac-engine/metadata";
import { StatusBadge } from "@repo/ui/status-badge";

/** How each engine source reads to a person. An unknown source shows as recorded. */
const SOURCE_LABEL: Record<string, string> = {
	baked: "Baked into the runner",
	download: "Downloaded and verified",
	cache: "From the runner's engine cache",
	path: "From the runner's PATH",
};

/** The source sentence for a recorded engine source. */
export function engineSourceLabel(source: string): string {
	return SOURCE_LABEL[source] ?? source;
}

/** The job's OpenTofu engine block, from its `execution_metadata`; nothing when none was recorded. */
export function EngineVersion({ metadata }: { metadata: { iac_engine?: unknown } | null | undefined }) {
	const engine = parseIacEngine(metadata);
	if (!engine) return null;
	const warnings = engine.warnings.filter((w) => w.level === "warning");
	const notices = engine.warnings.filter((w) => w.level === "notice");
	const ranDiffers = engine.ran !== null && engine.ran !== engine.resolved;
	return (
		<div className="mt-3 space-y-2" data-testid="engine-version">
			<p className="text-ui-sm font-medium text-text-primary">OpenTofu engine</p>
			<div className="overflow-hidden rounded-md border border-border">
				<FactList>
					<Fact label="Requested" value={engine.requested} />
					<Fact
						label="Running"
						value={engine.resolved}
						sub={ranDiffers ? `${engine.ran} reported by the binary` : undefined}
					/>
					{engine.source && <Fact label="Source" value={engineSourceLabel(engine.source)} />}
				</FactList>
			</div>
			{/* The why is a sentence, so it is set as one rather than squeezed into a value column. */}
			{engine.reason !== "" && (
				<p className="text-ui-sm text-text-secondary">
					<span className="text-text-tertiary">Why: </span>
					<span>{engine.reason}</span>
				</p>
			)}
			{warnings.map((w) => (
				<div key={`${w.code}:${w.message}`} className="flex items-start gap-2" data-engine-warning={w.code}>
					<StatusBadge status="warning" tier="caution" label="Warning" className="shrink-0" />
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
