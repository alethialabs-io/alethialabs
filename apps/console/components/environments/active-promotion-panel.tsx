"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The active-promotion panel — shown while a promotion is in flight. A Plan → Approval → Deploy →
// Live pipeline, the per-gate results, the approval slots (with approve/reject), and a
// blocked/failed/cancelled banner. Read-only over the hydrated PromotionDetail; the actions are
// handled by the orchestrator (reject/cancel confirm through an AlertDialog).

import { Button } from "@repo/ui/button";
import { cn } from "@repo/ui/utils";
import { ArrowRight, Check, TriangleAlert } from "lucide-react";
import { useTranslations } from "next-intl";
import type { PromotionDetail } from "@/lib/rpc/procedures/environments";
import type { EnvironmentsT } from "./environments-facets";
import {
	Avatar,
	gateView,
	pipelineSteps,
	promoStatus,
	StatusDot,
} from "./env-ui";

/** The blocked/failed/cancelled banner copy for a promotion. */
export function promotionBanner(t: EnvironmentsT, detail: PromotionDetail): { title: string; body: string } | null {
	if (detail.status === "BLOCKED")
		return {
			title: t("banner.blockedTitle"),
			body: detail.gates.find((g) => g.status === "fail")?.detail ?? t("banner.blocked"),
		};
	if (detail.status === "FAILED")
		return { title: t("banner.failedTitle"), body: t("banner.failed") };
	if (detail.status === "CANCELLED") {
		// A rejection and a cancel both end as CANCELLED; only a rejection leaves a rejected approval
		// slot behind. Saying "a reviewer rejected it" about a promotion somebody cancelled names a
		// decision nobody made (R6 D-29).
		const rejection = detail.approvals.find((slot) => slot.status === "rejected");
		if (rejection)
			return {
				title: t("banner.rejectedTitle"),
				body: rejection.name ? t("banner.rejectedBy", { name: rejection.name }) : t("banner.rejected"),
			};
		return { title: t("banner.cancelledTitle"), body: t("banner.cancelled") };
	}
	return null;
}

export function ActivePromotionPanel({
	detail,
	canApprove,
	canCancel,
	onApprove,
	onReject,
	onCancel,
	onOpenDetail,
	busy,
}: {
	detail: PromotionDetail;
	canApprove: boolean;
	canCancel: boolean;
	onApprove: () => void;
	onReject: () => void;
	onCancel: () => void;
	onOpenDetail: () => void;
	/** A decision on this promotion is in flight: its buttons are disabled (the double-submit guard). */
	busy: boolean;
}) {
	const t = useTranslations("environments");
	const status = promoStatus(t, detail.status);
	const steps = pipelineSteps(t, detail.status);
	const gates = detail.gates.map((g) => gateView(t, g));
	const b = promotionBanner(t, detail);

	return (
		<section className="overflow-hidden rounded-lg border bg-surface shadow-sm">
			{/* header */}
			<div className="flex items-center justify-between gap-3 border-b px-6 py-4">
				<div className="flex items-center gap-2.5">
					<span className="font-mono text-ui-md text-text-primary">
						{detail.sourceName}
					</span>
					<ArrowRight className="size-3.5 text-text-tertiary" />
					<span className="font-mono text-ui-md text-text-primary">
						{detail.targetName}
					</span>
					<StatusDot tier={status.tier} label={status.label} className="ml-1.5 text-ui-xs" />
				</div>
				<div className="flex items-center gap-2">
					{canCancel && (
						<Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
							{t("promotion.cancel")}
						</Button>
					)}
					<Button variant="ghost" size="sm" onClick={onOpenDetail} className="gap-1">
						{t("promotion.openDetail")}
						<ArrowRight className="size-3.5" />
					</Button>
				</div>
			</div>

			{/* pipeline */}
			<div className="flex items-start px-6 pb-1.5 pt-5">
				{steps.map((s, i) => (
					<div
						key={s.label}
						className={cn("flex items-start", i < steps.length - 1 && "flex-1")}
					>
						<div className="flex w-[66px] shrink-0 flex-col items-center gap-1.5">
							<StatusDot tier={s.tier} />
							<span className="font-mono text-ui-2xs uppercase tracking-wider text-text-tertiary">
								{s.label}
							</span>
						</div>
						{/* The rail is centred on the dot, not on the column: `items-start` pins it to
						    the row's top edge, so the offset has to name the dot's own centre. The
						    shared `.vx-status__dot` is 7px and this rail is 2px, so 3px lands it
						    across the middle of the dot. It read `mt-2.5` while the dot was 12px. */}
						{i < steps.length - 1 && (
							<div className="mx-1 mt-[3px] h-0.5 flex-1 bg-border" />
						)}
					</div>
				))}
			</div>

			{/* banner */}
			{b && (
				<div className="px-5 pt-1">
					<div className="flex items-start gap-2.5 rounded-md border border-destructive/40 bg-[var(--signal-critical-surface)] px-3.5 py-3">
						<TriangleAlert className="mt-px size-4 shrink-0 text-destructive" />
						<div>
							<div className="text-ui-md font-medium text-text-primary">{b.title}</div>
							<div className="mt-0.5 font-mono text-ui-sm leading-relaxed text-text-secondary">
								{b.body}
							</div>
						</div>
					</div>
				</div>
			)}

			{/* gates + approvals */}
			<div className="grid grid-cols-1 gap-0 p-2 sm:grid-cols-2">
				<div className="border-border px-4 sm:border-r">
					<div className="mb-1.5 font-mono text-ui-2xs uppercase tracking-[0.16em] text-text-tertiary">
						{t("promotion.gates")}
					</div>
					{gates.length === 0 ? (
						<div className="py-3 font-mono text-ui-sm text-text-tertiary">
							{t("promotion.gatesPending")}
						</div>
					) : (
						gates.map((g) => (
							<div
								key={g.type}
								className="flex items-center gap-2.5 border-t border-border-faint py-2"
							>
								<g.icon className="size-[15px] shrink-0 text-text-secondary" />
								<span className="flex-1 text-ui-md text-text-primary">{g.label}</span>
								<StatusDot tier={g.tier} label={g.word} className="text-ui-xs" />
							</div>
						))
					)}
				</div>

				<div className="px-4">
					<div className="mb-1.5 flex items-baseline justify-between">
						<span className="font-mono text-ui-2xs uppercase tracking-[0.16em] text-text-tertiary">
							{t("promotion.approvals")}
						</span>
						<span className="font-mono text-ui-xs text-text-secondary">
							{detail.approved} / {detail.required}
						</span>
					</div>
					{detail.approvals.length === 0 ? (
						<div className="py-3 font-mono text-ui-sm text-text-tertiary">
							{t("promotion.noApproval")}
						</div>
					) : (
						detail.approvals.map((slot) => (
							<div key={slot.id} className="flex gap-2.5 border-t border-border-faint py-2.5">
								{slot.status === "pending" ? (
									<span className="size-[26px] shrink-0 rounded-full border-[1.5px] border-dashed border-border-strong" />
								) : (
									<Avatar initials={slot.initials ?? "?"} />
								)}
								<div className="min-w-0 flex-1">
									<div className="flex items-center gap-2">
										<span className="text-ui-md font-medium text-text-primary">
											{slot.name ?? t("promotion.awaitingReviewer")}
										</span>
										{slot.status === "approved" && (
											<StatusDot tier="active" label={t("promotion.approved")} className="text-ui-xs" />
										)}
										{slot.status === "rejected" && (
											<StatusDot tier="failed" label={t("promotion.rejected")} className="text-ui-xs" />
										)}
									</div>
									<div className="mt-px text-ui-xs text-text-tertiary">
										{slot.requiredRole
											? t("promotion.anyRole", { role: slot.requiredRole })
											: t("promotion.anyApprover")}
									</div>
									{slot.comment && (
										<div className="mt-1.5 rounded-md bg-surface-muted px-2.5 py-1.5 text-ui-sm leading-relaxed text-text-secondary">
											{slot.comment}
										</div>
									)}
								</div>
							</div>
						))
					)}
					{canApprove && (
						<div className="mt-3 flex gap-2">
							<Button
								size="sm"
								className="flex-1 gap-1.5"
								disabled={busy}
								onClick={onApprove}
							>
								<Check className="size-3.5" />
								{t("promotion.approve")}
							</Button>
							<Button
								size="sm"
								variant="outline"
								className="flex-1"
								disabled={busy}
								onClick={onReject}
							>
								{t("promotion.reject")}
							</Button>
						</div>
					)}
				</div>
			</div>
		</section>
	);
}
