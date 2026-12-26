// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Grayscale-first status icons and tones, shared by the design canvas's scan cards and the Evidence
// onboarding (the Evidence page itself draws its states with `StatusBadge`). Meaning is carried by the icon +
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
import type { Tone } from "./evidence-derive";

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
 * against a 4.5:1 bar. What `muted` paints is an honest "not verified" / "not scanned" — an ANSWER,
 * not an inactive control — so it takes the dimmest tier that is still readable: `--text-tertiary`
 * clears the bar on every surface token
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
