"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHAT WILL CHANGE (approvals final design 2026-12-26 §3), the pane's short form: the counts, the first
// eight resources, and the cost, verification and plan rows. What would run is read from the PLAN JOB
// the approval is bound to (`jobs.planResult`) — never from the requester's account of it. A destroy
// lists what it removes; a project delete and a release, which run no plan, say what they do.

import { formatMonthlyDelta, formatMonthlyRate } from "@repo/format";
import { Skeleton } from "@repo/ui/skeleton";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { z } from "zod";
import { approvalReviewPath } from "@/lib/approvals/paths";
import { SUB_LABEL } from "./layout";
import { readPlanCostTotals } from "@/lib/plan/plan-cost";
import { parseCostBreakdown } from "@/lib/plan/parse-cost";
import { type PlanResource, parsePlanJSON, resolveAction } from "@/lib/plan/parse-plan";
import type { ApprovalDetail, PlanCounts } from "@/lib/queries/approvals";
import { orpc } from "@/lib/rpc/client";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import type { ExecutionMetadata, VerifyStatus } from "@/types/jsonb.types";

/** How many resources the short form lists before pointing at the rest. */
export const COMPACT_RESOURCES = 8;

/** A verify verdict's words. */
const VERDICT = {
	pass: "verdictPass",
	warn: "verdictWarn",
	fail: "verdictFail",
	not_evaluable: "verdictNotChecked",
} as const satisfies Record<VerifyStatus, string>;

/** One fact row: a term and its value. Shared with the access change pane. */
export function Fact({ term, children }: { term: string; children: ReactNode }) {
	return (
		<div className="grid grid-cols-1 gap-1 py-2 sm:grid-cols-[9rem_1fr] sm:gap-4">
			<dt className="text-ui-sm text-text-secondary">{term}</dt>
			<dd className="min-w-0 text-ui-md text-text-primary">{children}</dd>
		</div>
	);
}

/** The plan job's facts, read from its stored output. */
interface PlanFacts {
	resources: PlanResource[];
	monthly: number | null;
	/** The signed monthly change the plan makes; null when the breakdown states none. */
	diff: number | null;
	/** The ISO 4217 code `monthly` is in. */
	currency: string;
	controls: number | null;
	/** The addresses a destroy-mode plan removes, in plan order; null when the job is not a destroy plan. */
	teardown: string[] | null;
}

// A destroy plan's posted `resource_changes` carry each resource's identity and actions only — the
// runner drops `before`/`after`. Lenient like parsePlanJSON: an entry it cannot read is skipped.
const teardownSchema = z
	.object({
		resource_changes: z
			.array(
				z
					.object({
						address: z.string().catch(""),
						mode: z.string().catch("managed"),
						change: z.object({ actions: z.array(z.string()).catch([]) }).catch({ actions: [] }),
					})
					.catch({ address: "", mode: "managed", change: { actions: [] } }),
			)
			.catch([]),
	})
	.catch({ resource_changes: [] });

/** The managed resources a destroy plan removes, by address. */
function teardownOf(planResult: Record<string, unknown>): string[] {
	return teardownSchema
		.parse(planResult)
		.resource_changes.filter((rc) => rc.address !== "" && rc.mode !== "data" && resolveAction(rc.change.actions) === "delete")
		.map((rc) => rc.address);
}

/** The facts of a plan job's execution metadata; empty where the runner reported nothing readable. */
export function planFactsOf(meta: ExecutionMetadata | null | undefined): PlanFacts {
	const cost = meta?.cost_breakdown ? parseCostBreakdown(meta.cost_breakdown) : null;
	return {
		resources: meta?.plan_result ? parsePlanJSON(meta.plan_result).resources.filter((r) => r.action !== "no-op") : [],
		monthly: cost?.totalMonthlyCost ?? null,
		diff: meta?.cost_breakdown ? (readPlanCostTotals(meta.cost_breakdown)?.diffMonthly ?? null) : null,
		currency: cost?.currency ?? "USD",
		controls: meta?.verify_result?.controls?.length ?? null,
		teardown: meta?.destroy_plan && meta.plan_result ? teardownOf(meta.plan_result) : null,
	};
}

/**
 * A plan's monthly cost as the approved mockup prints it ("$318 … +$11"): whole units, one per-month
 * unit, and the signed change beside it when the breakdown states one (re-audit 2: "$104.00/mo a
 * month" printed cents and the unit twice, and dropped the change).
 */
export function costPhrase(monthly: number, diff: number | null, currency: string): { cost: string; delta: string | null } {
	return { cost: wholeMonthly(monthly, currency), delta: diff === null ? null : formatMonthlyDelta(diff, "estimate", currency) };
}

/**
 * A monthly cost in whole units ("$104/mo"), as the mockup prints it. `formatMonthlyRate` keeps the
 * currency's minor units in both its registers ("$104.00/mo"); only the delta register rounds to whole
 * units, and its sign always leads the symbol (the package's house rule), so a positive amount's
 * leading "+" is the one character to drop. Below one unit it keeps the rate's own "<$1/mo".
 */
export function wholeMonthly(monthly: number, currency: string): string {
	if (!Number.isFinite(monthly) || monthly < 1) return formatMonthlyRate(monthly, "estimate", currency);
	return formatMonthlyDelta(monthly, "estimate", currency).replace(/^\+/, "");
}

/** A monthly cost in mono, then what it is, then its signed change in mono when there is one. */
export function CostAfter({ monthly, diff, currency, after }: { monthly: number; diff: number | null; currency: string; after: string }) {
	const { cost, delta } = costPhrase(monthly, diff, currency);
	return (
		<>
			<span className="font-mono">{cost}</span> <span className="text-text-secondary">{after}</span>
			{delta !== null && (
				<>
					<span className="text-text-secondary">,</span> <span className="font-mono">{delta}</span>
				</>
			)}
		</>
	);
}

/** The sign each action is written with in the counts and the resource list. */
export const ACTION_SIGN: Record<PlanResource["action"], string> = { create: "+", update: "~", replace: "±", delete: "−", "no-op": "" };

/** The four counts as chips, a zero dimmed. */
export function CountChips({ counts, compact = false }: { counts: PlanCounts; compact?: boolean }) {
	const t = useTranslations("approvals.plan");
	const cells = [
		{ key: "create", n: counts.create, word: t("create") },
		{ key: "update", n: counts.update, word: t("update") },
		{ key: "replace", n: counts.replace, word: t("replace") },
		{ key: "delete", n: counts.delete, word: t("destroy") },
	] as const;
	return (
		<ul aria-label={t("changes")} className={compact ? "flex flex-wrap gap-x-3 font-mono text-ui-sm" : "inline-flex max-w-full flex-wrap divide-x divide-border rounded-md border bg-background font-mono text-ui-md"}>
			{cells.map((c) => (
				<li key={c.key} className={compact ? undefined : "whitespace-nowrap px-3 py-1.5"}>
					<span className={c.n === 0 ? "text-text-tertiary" : c.key === "delete" || c.key === "replace" ? "font-semibold text-text-primary" : "text-text-primary"}>
						{ACTION_SIGN[c.key]}
						{c.n}
					</span>
					{compact ? null : <span className="ml-1.5 font-sans text-ui-sm text-text-tertiary">{c.word}</span>}
				</li>
			))}
		</ul>
	);
}

/**
 * One resource address on one line (the approved mockup's `.chlist` row): the sign in its own column,
 * the address cut with an ellipsis and whole in its title, the action word after it. Never broken
 * mid-word: an address wrapped at any character read as three addresses at 1280 (fidelity audit APR-1).
 */
export function ResourceAddress({ address, action, label }: { address: string; action: PlanResource["action"]; label: string }) {
	const strong = action === "delete" || action === "replace";
	return (
		<span className="flex min-w-0 flex-1 items-center gap-2">
			<span aria-hidden className={strong ? "w-3 shrink-0 text-center font-mono text-ui-sm font-semibold text-text-primary" : "w-3 shrink-0 text-center font-mono text-ui-sm text-text-secondary"}>
				{ACTION_SIGN[action]}
			</span>
			<span className="min-w-0 flex-1 truncate font-mono text-ui-xs text-text-primary" title={address}>
				{address}
			</span>
			<span className="shrink-0 text-ui-sm text-text-tertiary">{label}</span>
		</span>
	);
}

/** The first resources and a pointer to the rest, in the full review. */
function ResourceList({ items, more, reviewHref }: { items: { address: string; action: PlanResource["action"] }[]; more: number; reviewHref: string }) {
	const t = useTranslations("approvals.plan");
	if (items.length === 0) return null;
	return (
		<ul aria-label={t("resourcesLabel")} className="divide-y divide-border rounded-md border">
			{items.map((r) => (
				<li key={r.address} className="flex items-center px-3 py-1.5">
					<ResourceAddress address={r.address} action={r.action} label={t(`action.${r.action === "no-op" ? "update" : r.action}`)} />
				</li>
			))}
			{more > 0 ? (
				<li className="px-3 py-1.5 text-ui-sm text-text-secondary">
					<Link className="underline underline-offset-2" href={reviewHref}>
						{t("andMore", { count: more })}
					</Link>
				</li>
			) : null}
		</ul>
	);
}

/**
 * What will change, read from the plan job. `decided` is the one-line form a decided request shows
 * under its outcome ("What the plan changed").
 */
export function ApprovalChanges({ approval, orgSlug, decided = false }: { approval: ApprovalDetail; orgSlug: string; decided?: boolean }) {
	const t = useTranslations("approvals.plan");
	if (approval.operation === "delete_project") {
		return (
			<section aria-label={t("deleteTitle")} className="space-y-1">
				<p className={SUB_LABEL}>{t("deleteTitle")}</p>
				<p className="text-ui-md text-text-secondary">{t("deleteBody", { project: approval.project_name })}</p>
			</section>
		);
	}
	if (approval.operation === "release") {
		return (
			<section aria-label={t("releaseTitle")} className="space-y-1">
				<p className={SUB_LABEL}>{t("releaseTitle")}</p>
				<p className="text-ui-md text-text-secondary">{t("releaseBody", { environment: approval.environment_name ?? "" })}</p>
			</section>
		);
	}
	// A deploy or a destroy always names its plan job; a row without one has no plan to read.
	if (approval.plan_job_id === null) return null;
	return <PlanChanges approval={approval} planJobId={approval.plan_job_id} orgSlug={orgSlug} decided={decided} />;
}

/** The counts, the first resources and the facts of a deploy or a destroy. */
function PlanChanges({ approval, planJobId, orgSlug, decided }: { approval: ApprovalDetail; planJobId: string; orgSlug: string; decided: boolean }) {
	const t = useTranslations("approvals.plan");
	const isDestroy = approval.operation === "destroy";
	const plan = useQuery({ ...orpc.jobs.planResult.queryOptions({ input: { id: planJobId } }), retry: retryUnlessRefused });
	const facts = plan.data ? planFactsOf(plan.data.execution_metadata) : null;
	const planHref = `/${orgSlug}/~/jobs/${planJobId}`;
	const counts = approval.plan_counts;
	const nothing = counts !== null && counts.create + counts.update + counts.replace + counts.delete === 0;
	const title = decided ? t("changedTitle") : isDestroy ? t("destroyTitle") : t("willChangeTitle");
	const cost =
		facts?.monthly != null ? (
			<CostAfter monthly={facts.monthly} diff={facts.diff} currency={facts.currency} after={t("afterThisDeploy")} />
		) : (
			<span className="text-text-secondary">{t("noEstimate")}</span>
		);

	if (decided) {
		return (
			<section aria-label={title} className="space-y-2">
				<p className={SUB_LABEL}>{title}</p>
				<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-sm">
					{/* A plan with nothing in it says so, once: "+0 ~0 ±0 −0 $0.00/mo" was four zeros and a
					    price for a deploy that changed nothing (fidelity audit APR-9). */}
					{counts && !nothing ? <CountChips counts={counts} compact /> : <span className="text-text-secondary">{t("noChanges")}</span>}
					{nothing ? null : plan.isPending ? <Skeleton className="h-4 w-32" /> : <span>{cost}</span>}
				</div>
			</section>
		);
	}

	const listed = isDestroy
		? (facts?.teardown ?? []).map((address) => ({ address, action: "delete" as const }))
		: (facts?.resources ?? []).map((r) => ({ address: r.address, action: r.action }));
	const verdict = approval.verify_verdict ?? "not_evaluable";
	return (
		<section aria-label={title} className="space-y-3">
			<p className={SUB_LABEL}>{title}</p>
			{counts ? <CountChips counts={counts} /> : <p className="text-ui-sm text-text-secondary">{plan.isError ? t("changesFailed") : t("noChanges")}</p>}
			{plan.isPending ? (
				<Skeleton className="h-16 w-full" />
			) : isDestroy && facts?.teardown === null ? (
				<p className="text-ui-sm text-text-secondary">{plan.isError ? t("destroyPlanFailed") : t("asListed")}</p>
			) : (
				<ResourceList items={listed.slice(0, COMPACT_RESOURCES)} more={Math.max(0, listed.length - COMPACT_RESOURCES)} reviewHref={`${approvalReviewPath(orgSlug, approval.id)}?tab=changes`} />
			)}
			<dl className="divide-y divide-border">
				{!isDestroy ? <Fact term={t("cost")}>{plan.isPending ? <Skeleton className="h-4 w-32" /> : cost}</Fact> : null}
				<Fact term={t("verification")}>
					{t(VERDICT[verdict])}
					{facts?.controls ? <span className="text-text-secondary">{t("controls", { count: facts.controls })}</span> : null}
					{approval.verify_warnings > 0 ? <span className="text-text-secondary">{t("warnings", { count: approval.verify_warnings })}</span> : null}
				</Fact>
				<Fact term={t("planJob")}>
					<Link className="font-mono underline underline-offset-2" href={planHref}>
						{t("planLink", { id: planJobId.slice(0, 8) })}
					</Link>
				</Fact>
			</dl>
		</section>
	);
}
