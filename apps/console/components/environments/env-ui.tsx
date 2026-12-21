"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Shared presentation for the Environments surface — the grayscale status dot, an initials
// avatar, and the mappings that turn a promotion's real data (status, gate results, protection
// rules) into pipeline / gate / chip views.

import { formatRelative } from "@repo/format";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import {
	Clock,
	DollarSign,
	Layers,
	ShieldCheck,
	UserCheck,
	type LucideIcon,
} from "lucide-react";
import { useHydrated } from "@repo/ui/use-hydrated";
import { useFormatLocale } from "@/components/i18n/primitive-words";
import { typedKeys } from "@/lib/typed-object";
import type { GateResult } from "@/types/jsonb.types";
import type { EnvironmentsT } from "./environments-facets";

/** The widest relative time `formatRelative` prints, so the slot is that wide before it is read. */
const RELATIVE_SIZER = "less than a minute ago";

/**
 * "3 minutes ago", read against the browser's clock only after hydration. The page is rendered on
 * the server now (#6120), and the server's clock and the browser's disagree by however long the
 * HTML took to arrive — text that differs between the two is React #418 and throws the server HTML
 * away. Until hydration the slot is blank but already as wide as the widest text it can hold (the
 * invisible-sizer pattern of `ClockSlot` in components/jobs/columns.tsx, which this file does not
 * import: that module's import graph carries the jobs table). `<time>` carries the instant itself
 * for assistive tech meanwhile.
 */
export function RelativeStamp({ at }: { at: string }) {
	const hydrated = useHydrated();
	const formatLocale = useFormatLocale();
	return (
		<time dateTime={at} className="inline-grid whitespace-nowrap">
			<span aria-hidden className="invisible col-start-1 row-start-1">
				{RELATIVE_SIZER}
			</span>
			<span className="col-start-1 row-start-1">{hydrated ? formatRelative(at, undefined, formatLocale) : null}</span>
		</time>
	);
}

/**
 * The status tiers, re-exported from the one place that defines them.
 *
 * This file used to declare its own copy of the union AND rebuild the `.vx-status` markup by
 * hand — a second source of truth for what a status looks like, invisible to
 * `check:shared-surface` because nothing about a hand-written class string says "status". A
 * tier added to `@repo/ui/status-badge` would have reached every console surface except this one.
 */
export type { StatusTier };

/**
 * A status dot (+ optional label) for a caller that already knows the TIER.
 *
 * A thin adapter over {@link StatusBadge}, not a second renderer: the tiers, the markup and the
 * dot come from `@repo/ui/status-badge`. It exists because the promotion surfaces resolve a tier
 * themselves (`promoStatus`, `pipelineSteps`, `gateView` below) from vocabulary `statusTier()`'s
 * lookup does not know, so there is no product status string to hand the badge. A caller that does
 * hold a product status string uses `StatusBadge` directly.
 *
 * The `size` prop is gone. It rendered the same device at 8px, 9px and 12px on three surfaces of
 * one product, which is exactly the disagreement §6 is about — every dot is now the shared 7px.
 */
export function StatusDot({
	tier,
	label,
	className,
}: {
	tier: StatusTier;
	label?: string;
	className?: string;
}) {
	return (
		<StatusBadge
			status={label ?? tier}
			tier={tier}
			label={label}
			showLabel={label !== undefined}
			className={className}
		/>
	);
}

/** A grayscale initials avatar. */
export function Avatar({
	initials,
	size = 26,
}: {
	initials: string;
	size?: number;
}) {
	return (
		<span
			className="grid shrink-0 place-items-center rounded-full border border-border-strong bg-surface-muted font-mono text-text-secondary"
			style={{ width: size, height: size, fontSize: size * 0.38 }}
		>
			{initials}
		</span>
	);
}

// ── Promotion status ─────────────────────────────────────────────────────────

const PROMO_STATUS = {
	PENDING_PLAN: "pending",
	PENDING_APPROVAL: "pending",
	APPROVED: "active",
	DEPLOYING: "live",
	SUCCEEDED: "active",
	FAILED: "failed",
	BLOCKED: "failed",
	CANCELLED: "disabled",
} as const satisfies Record<string, StatusTier>;

export function promoStatus(t: EnvironmentsT, status: string): { label: string; tier: StatusTier } {
	const known = typedKeys(PROMO_STATUS).find((s) => s === status);
	return known ? { label: t(`promotionStatus.${known}`), tier: PROMO_STATUS[known] } : { label: status, tier: "pending" };
}

// ── Pipeline (Plan → Approval → Deploy → Live) ───────────────────────────────

const STEP_TIER: Record<string, StatusTier> = {
	done: "active",
	current: "pending",
	todo: "idle",
	failed: "failed",
	cancelled: "disabled",
};
const STEP_MAP: Record<string, string[]> = {
	PENDING_PLAN: ["current", "todo", "todo", "todo"],
	PENDING_APPROVAL: ["done", "current", "todo", "todo"],
	APPROVED: ["done", "done", "current", "todo"],
	DEPLOYING: ["done", "done", "current", "todo"],
	SUCCEEDED: ["done", "done", "done", "done"],
	FAILED: ["done", "done", "failed", "todo"],
	BLOCKED: ["done", "failed", "todo", "todo"],
	CANCELLED: ["done", "cancelled", "todo", "todo"],
};
const STEP_KEYS = ["plan", "approval", "deploy", "live"] as const;

export interface PipelineStep {
	label: string;
	tier: StatusTier;
}

/** The four-stage pipeline for a promotion status. */
export function pipelineSteps(t: EnvironmentsT, status: string): PipelineStep[] {
	const arr = STEP_MAP[status] ?? STEP_MAP.PENDING_APPROVAL;
	return arr.map((st, i) => ({ label: t(`pipeline.${STEP_KEYS[i]}`), tier: STEP_TIER[st] }));
}

// ── Gates ────────────────────────────────────────────────────────────────────

const GATE_ICON: Record<GateResult["type"], LucideIcon> = {
	predecessor_healthy: Layers,
	verify_pass: ShieldCheck,
	soak_timer: Clock,
	cost_delta: DollarSign,
	manual_approval: UserCheck,
};
const GATE_STATUS: Record<GateResult["status"], StatusTier> = {
	pass: "active",
	fail: "failed",
	pending: "pending",
	skipped: "disabled",
};

export interface GateView {
	type: string;
	label: string;
	icon: LucideIcon;
	tier: StatusTier;
	word: string;
	detail: string;
}

/** Maps a stored gate result to its display view. */
export function gateView(t: EnvironmentsT, g: GateResult): GateView {
	const type = typedKeys(GATE_ICON).find((k) => k === g.type);
	const status = typedKeys(GATE_STATUS).find((k) => k === g.status);
	return {
		type: g.type,
		label: type ? t(`gates.types.${type}`) : g.type,
		icon: type ? GATE_ICON[type] : ShieldCheck,
		tier: status ? GATE_STATUS[status] : "pending",
		word: status ? t(`gates.results.${status}`) : g.status,
		detail: g.detail,
	};
}
