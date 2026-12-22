// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Grayscale-first status marks for the Evidence surface. Meaning is carried by the icon +
// label; `bad` is the only tone painted with `destructive` (the brightest ink in the
// grayscale system) so the eye lands on what needs attention. The honest unknown states
// (Not verified / Not evaluable / Not scanned) are first-class — never a default-green.

import {
	ArrowRight,
	CheckCircle2,
	ChevronDown,
	Clock,
	Download,
	FileCheck2,
	FileMinus2,
	Folder,
	Layers,
	Minus,
	RotateCw,
	ScrollText,
	Search,
	ShieldAlert,
	ShieldCheck,
	ShieldQuestion,
	TriangleAlert,
	X,
} from "lucide-react";
import type {
	EvidenceDrift,
	EvidenceSecurity,
	EvidenceVerify,
} from "@/lib/queries/evidence";
import type { Tone } from "./evidence-derive";
import { CLOUD_FILTER_VALUES } from "./evidence-query";

const KNOWN_CLOUDS = new Set<string>(CLOUD_FILTER_VALUES);

/** True when the provider string is a cloud we render a real logo for. */
export function isKnownCloud(provider: string | null): provider is string {
	return provider !== null && KNOWN_CLOUDS.has(provider);
}

/** Named icon keys the derive layer emits, mapped to lucide components here. */
export type IconKey =
	| "shield-check"
	| "shield-alert"
	| "triangle-alert"
	| "shield-question"
	| "file-check"
	| "file-minus"
	| "minus"
	| "clock"
	| "download"
	| "arrow-right"
	| "layers"
	| "folder"
	| "scroll"
	| "rotate"
	| "check-circle"
	| "chevron-down"
	| "search"
	| "x";

const ICONS: Record<IconKey, typeof ShieldCheck> = {
	"shield-check": ShieldCheck,
	"shield-alert": ShieldAlert,
	"triangle-alert": TriangleAlert,
	"shield-question": ShieldQuestion,
	"file-check": FileCheck2,
	"file-minus": FileMinus2,
	minus: Minus,
	clock: Clock,
	download: Download,
	"arrow-right": ArrowRight,
	layers: Layers,
	folder: Folder,
	scroll: ScrollText,
	rotate: RotateCw,
	"check-circle": CheckCircle2,
	"chevron-down": ChevronDown,
	search: Search,
	x: X,
};

/** Renders a named icon at a given pixel size. */
export function EvIcon({
	name,
	className,
	size = 14,
}: {
	name: IconKey;
	className?: string;
	size?: number;
}) {
	const Cmp = ICONS[name];
	return <Cmp width={size} height={size} className={className} />;
}

/**
 * Tone → text color utility (grayscale; `bad` → destructive).
 *
 * `muted` IS NOT `disabled`. It used to be `text-text-disabled`, and that tier is reserved for a
 * control WCAG 1.4.3 exempts because it is inactive — `--text-disabled` is `--gray-400`, 1.95:1 on
 * `--surface` and 1.77:1 on `--surface-sunken` in the light theme, 2.48:1 / 2.64:1 in the dark one,
 * against a 4.5:1 bar. What `muted` actually paints is `verifyMark`/`driftMark`/`securityMark`/
 * `receiptMark`'s "Not verified" / "Not scanned": the ANSWER to the column's question on the page
 * whose whole job is to say what is and is not proven. Nothing about it is disabled, so it takes
 * the dimmest tier that is still readable — `--text-tertiary` clears the bar on every surface token
 * in both themes (worst case 4.73:1, dark `--surface-raised`/`--surface-muted`). #4612.
 *
 * It now shares a tier with `unknown`, and that is the honest outcome rather than a collision to
 * design around: `muted` and `unknown` are both "we do not know", and the four named tiers hold no
 * fifth rung between tertiary and disabled. An alpha would be that fifth rung and is banned —
 * `pnpm check:shared-surface`'s `ink_alpha` rule, #4197. The ICON and the LABEL still separate the
 * two marks, so nothing that was said by colour alone is lost.
 */
export const TONE_TEXT: Record<Tone, string> = {
	good: "text-text-secondary",
	warn: "text-text-secondary",
	bad: "text-destructive",
	unknown: "text-text-tertiary",
	muted: "text-text-tertiary",
};

/** Tone → segmented-bar fill. `bad` is brightest (draws the eye); healthy stays calm. */
export const TONE_BAR: Record<Tone, string> = {
	bad: "bg-destructive",
	warn: "bg-text-secondary",
	good: "bg-text-tertiary",
	unknown: "bg-border-strong",
	muted: "bg-border",
};

/** A rendered status: an icon key, a short label, and a tone. */
export interface Mark {
	iconKey: IconKey;
	label: string;
	tone: Tone;
}

/** The words a mark can carry; each language words them in `evidence.marks`. */
export type MarkWord =
	| "notVerified"
	| "verified"
	| "warnings"
	| "failing"
	| "notEvaluable"
	| "notScanned"
	| "notScannedNoScanner"
	| "scanPending"
	| "noReports"
	| "destroyed"
	| "inSync"
	| "drifted"
	| "critical"
	| "high"
	| "low"
	| "clean"
	| "anchored"
	| "signed"
	| "unsigned";

/** Words a mark: the interface language's `evidence.marks` translator, or English by default. */
export type MarkTranslator = (key: MarkWord, values: { count: number }) => string;

const ENGLISH_MARKS: Record<MarkWord, string> = {
	notVerified: "Not verified",
	verified: "Verified",
	warnings: "Warnings",
	failing: "Failing",
	notEvaluable: "Not evaluable",
	notScanned: "Not scanned",
	notScannedNoScanner: "Not scanned · no Trivy Operator",
	scanPending: "Scan pending",
	noReports: "No reports yet",
	destroyed: "Destroyed",
	inSync: "In sync",
	drifted: "{count} drifted",
	critical: "{count} critical",
	high: "{count} high",
	low: "{count} low",
	clean: "Clean",
	anchored: "Anchored",
	signed: "Signed",
	unsigned: "Unsigned",
};

/** The English mark words, the default for every mark helper. */
export const englishMark: MarkTranslator = (key, { count }) => ENGLISH_MARKS[key].replace("{count}", String(count));

/** Verify verdict → mark. Null verify (never checked) is an honest muted "Not verified". */
export function verifyMark(verify: EvidenceVerify | null, t: MarkTranslator = englishMark): Mark {
	if (!verify)
		return { iconKey: "shield-question", label: t("notVerified", { count: 0 }), tone: "muted" };
	switch (verify.verdict) {
		case "pass":
			return { iconKey: "shield-check", label: t("verified", { count: 0 }), tone: "good" };
		case "warn":
			return { iconKey: "triangle-alert", label: t("warnings", { count: 0 }), tone: "warn" };
		case "fail":
			return { iconKey: "shield-alert", label: t("failing", { count: 0 }), tone: "bad" };
		case "not_evaluable":
			return {
				iconKey: "shield-question",
				label: t("notEvaluable", { count: 0 }),
				tone: "unknown",
			};
	}
}

/**
 * The mark a torn-down environment's drift and security cells show (beta-r3, 2026-12-21): there is
 * nothing left to scan, and a posture recorded before the destroy describes infrastructure that is gone.
 */
export function destroyedMark(t: MarkTranslator = englishMark): Mark {
	return { iconKey: "minus", label: t("destroyed", { count: 0 }), tone: "muted" };
}

/** Drift posture → mark. Null drift (never scanned) is an honest muted "Not scanned". */
export function driftMark(drift: EvidenceDrift | null, t: MarkTranslator = englishMark): Mark {
	if (!drift)
		return { iconKey: "shield-question", label: t("notScanned", { count: 0 }), tone: "muted" };
	if (drift.inSync)
		return { iconKey: "shield-check", label: t("inSync", { count: 0 }), tone: "good" };
	return {
		iconKey: "triangle-alert",
		label: t("drifted", { count: drift.drifted }),
		tone: "bad",
	};
}

/**
 * Security posture → mark. `scanned=false` is "Not scanned", never a misleading all-clear — and,
 * when it is known, it says why (beta run 2026-12-21: a bare "Not scanned" after a successful deploy
 * read as a failure). Scanning is the Trivy Operator add-on, opt-in on every plan: without it the
 * mark says so; with it and nothing read yet, the scan is pending. A scan that found the CRD but no
 * report yet is not "Clean": Trivy scans asynchronously after it is installed.
 */
export function securityMark(
	security: EvidenceSecurity | null,
	scanner?: "installed" | "absent",
	t: MarkTranslator = englishMark,
): Mark {
	if (!security?.scanned) {
		if (scanner === "absent")
			return { iconKey: "shield-question", label: t("notScannedNoScanner", { count: 0 }), tone: "muted" };
		if (scanner === "installed") return { iconKey: "clock", label: t("scanPending", { count: 0 }), tone: "muted" };
		return { iconKey: "shield-question", label: t("notScanned", { count: 0 }), tone: "muted" };
	}
	if (security.reportCount === 0)
		return { iconKey: "clock", label: t("noReports", { count: 0 }), tone: "muted" };
	if (security.critical > 0)
		return {
			iconKey: "shield-alert",
			label: t("critical", { count: security.critical }),
			tone: "bad",
		};
	if (security.high > 0)
		return {
			iconKey: "triangle-alert",
			label: t("high", { count: security.high }),
			tone: "warn",
		};
	if (security.medium + security.low > 0)
		return {
			iconKey: "shield-check",
			label: t("low", { count: security.medium + security.low }),
			tone: "unknown",
		};
	return { iconKey: "shield-check", label: t("clean", { count: 0 }), tone: "good" };
}

/** Receipt state → mark: signed / unsigned / none. */
export function receiptMark(verify: EvidenceVerify | null, t: MarkTranslator = englishMark): Mark {
	const receipt = verify?.receipt;
	if (!receipt) return { iconKey: "minus", label: "—", tone: "muted" };
	if (receipt.algorithm === "ed25519") {
		// A receipt anchored in a transparency log (#885) is the strongest state — offline,
		// third-party-verifiable proof of existence — so it outranks a plain signed receipt.
		if (receipt.rekor) return { iconKey: "shield-check", label: t("anchored", { count: 0 }), tone: "good" };
		return { iconKey: "file-check", label: t("signed", { count: 0 }), tone: "good" };
	}
	return { iconKey: "file-minus", label: t("unsigned", { count: 0 }), tone: "unknown" };
}

/**
 * Stage text weight — production carries the most ink (plain mono text, no chip).
 *
 * LEFT ON `text-text-disabled` for the `default` rung, deliberately, and #4612 does not name it.
 * This is a three-rung EMPHASIS LADDER (production → staging → everything else), not a tier picked
 * for one string: collapsing its bottom rung to tertiary makes `development` and `staging` the same
 * ink and is a design decision nobody has recorded. It is also the one site in this directory that
 * only renders inside the drawer, which the a11y sweep does not open, so nothing measured it. Its
 * ladder wants its own issue and its own ruling — not a sweep of the token.
 */
export function stageTextClass(stage: string): string {
	switch (stage) {
		case "production":
			return "text-text-secondary";
		case "staging":
			return "text-text-tertiary";
		default:
			return "text-text-disabled";
	}
}

/** Drift-kind → tone (deleted is the sharpest divergence). */
export function kindTone(kind: string): Tone {
	if (kind === "deleted") return "bad";
	if (kind === "modified") return "warn";
	return "unknown";
}
