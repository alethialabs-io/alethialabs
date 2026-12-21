"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The decision sheet's scrolling body (spec §1.4): Request, Reviewed plan (or What gets destroyed),
// and the requester's note. What would run is read from the PLAN JOB the approval is bound to —
// never from the requester's account of it — and the note is untrusted text, shown as data.

import { formatDate, formatMonthlyRate, formatRelative } from "@repo/format";
import { Button } from "@repo/ui/button";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { StatusBadge, type StatusTier } from "@repo/ui/status-badge";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { z } from "zod";
import { parseCostBreakdown } from "@/lib/plan/parse-cost";
import { parsePlanJSON, resolveAction } from "@/lib/plan/parse-plan";
import type { ApprovalDetail } from "@/lib/queries/approvals";
import { orpc } from "@/lib/rpc/client";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import type { ExecutionMetadata, VerifyStatus } from "@/types/jsonb.types";
import { ApprovalCountdown } from "./approval-countdown";
import { OperationTag, ProductionPill, RequesterMark } from "./approval-marks";
import { useLocale, useTranslations } from "next-intl";
import { dateLocaleFor } from "@/i18n/locales";
import { requestedThrough, requesterName } from "./approval-vocabulary";
import { useApprovalWords } from "./approval-words";

/** A verify verdict as a status: its tier and its words. */
const VERDICT = {
	pass: { tier: "active", label: "verdictPass" },
	warn: { tier: "pending", label: "verdictWarn" },
	fail: { tier: "failed", label: "verdictFail" },
	not_evaluable: { tier: "idle", label: "verdictNotChecked" },
} as const satisfies Record<VerifyStatus, { tier: StatusTier; label: string }>;

/** One fact row: a term and its value. Shared with the access change sheet (access-change-sheet.tsx). */
export function Fact({ term, children }: { term: string; children: ReactNode }) {
	return (
		<div className="grid grid-cols-1 gap-1 py-2 sm:grid-cols-[9rem_1fr] sm:gap-4">
			<dt className="text-ui-sm text-text-secondary">{term}</dt>
			<dd className="min-w-0 text-ui-md text-text-primary">{children}</dd>
		</div>
	);
}

/** The Request section: what is asked, where, for whom, through what, and until when. */
export function RequestSection({ approval }: { approval: ApprovalDetail }) {
	const t = useTranslations("approvals.sheet");
	const words = useApprovalWords();
	const dateLocale = dateLocaleFor(useLocale());
	const through = requestedThrough(approval, words);
	return (
		<section aria-label={t("request")}>
			<SectionHeading level={3} title={t("request")} />
			<dl className="mt-2 divide-y divide-border">
				<Fact term={t("operation")}>
					<OperationTag operation={approval.operation} />
				</Fact>
				<Fact term={t("project")}>{approval.project_name}</Fact>
				{approval.environment_name !== null ? (
					<Fact term={t("environment")}>
						<span className="flex flex-wrap items-center gap-2">
							<span className="font-mono">{approval.environment_name}</span>
							{approval.environment_stage === "production" ? <ProductionPill /> : null}
						</span>
						{approval.environment_stage === "production" ? (
							<span className="mt-1 block text-ui-sm text-text-secondary">{t("servesCustomers")}</span>
						) : null}
					</Fact>
				) : null}
				<Fact term={t("requestedFor")}>{approval.requester_name ?? t("unknownPerson")}</Fact>
				<Fact term={t("requestedThroughTerm")}>
					<span className="flex items-center gap-1.5">
						<RequesterMark approval={approval} size={16} />
						{through.name}
					</span>
					{through.kind ? <span className="mt-0.5 block text-ui-sm text-text-secondary">{through.kind}</span> : null}
				</Fact>
				<Fact term={t("requested")}>
					{formatDate(approval.created_at, "datetime", undefined, dateLocale)}{" "}
					<span className="text-text-secondary">· {formatRelative(approval.created_at, undefined, dateLocale)}</span>
				</Fact>
				<Fact term={t("expires")}>
					{formatDate(approval.expires_at, "datetime", undefined, dateLocale)}
					{approval.status === "pending" ? (
						<>
							{" "}
							<span className="text-text-secondary">·</span> <ApprovalCountdown expiresAt={approval.expires_at} />
						</>
					) : null}
				</Fact>
			</dl>
		</section>
	);
}

/** The plan job's counts, cost and verdict, read from its stored output. */
interface PlanFacts {
	counts: { create: number; update: number; replace: number; delete: number } | null;
	monthly: number | null;
	/** The ISO 4217 code `monthly` is in. */
	currency: string;
	verdict: VerifyStatus | null;
	/**
	 * The addresses a destroy-mode plan removes, in plan order, or null when the job is not a destroy
	 * plan (`execution_metadata.destroy_plan`, #7455) or reported no readable changes.
	 */
	teardown: string[] | null;
}

// A destroy plan's posted `resource_changes` carry each resource's identity and actions only — the
// runner drops `before`/`after` (apps/runner/internal/agent/runner.go, destroyPlanChanges). Lenient
// like parsePlanJSON: an entry it cannot read is skipped, a malformed list reads as nothing.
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

/**
 * The managed resources a destroy plan removes, by address. A data source is read, not owned, so a
 * teardown never removes one; an entry the plan does not delete is not part of the teardown.
 */
function teardownOf(planResult: Record<string, unknown>): string[] {
	return teardownSchema
		.parse(planResult)
		.resource_changes.filter((rc) => rc.address !== "" && rc.mode !== "data" && resolveAction(rc.change.actions) === "delete")
		.map((rc) => rc.address);
}

/** The facts of a plan job's execution metadata; nulls where the runner reported nothing readable. */
function planFactsOf(meta: ExecutionMetadata | null | undefined): PlanFacts {
	// parsePlanJSON / parseCostBreakdown are lenient: a malformed output reads as nothing, never throws.
	const cost = meta?.cost_breakdown ? parseCostBreakdown(meta.cost_breakdown) : null;
	return {
		counts: meta?.plan_result ? parsePlanJSON(meta.plan_result).counts : null,
		monthly: cost?.totalMonthlyCost ?? null,
		currency: cost?.currency ?? "USD",
		verdict: meta?.verify_result?.verdict ?? null,
		teardown: meta?.destroy_plan && meta.plan_result ? teardownOf(meta.plan_result) : null,
	};
}

/**
 * What a destroy removes: from a destroy-mode plan, every resource it lists, each marked removed and
 * nothing counted as added or changed. A destroy bound to anything else (an approval from before
 * destroy plans existed) keeps the general statement and points at the plan.
 */
function Teardown({ pending, failed, teardown }: { pending: boolean; failed: boolean; teardown: string[] | null }) {
	const t = useTranslations("approvals.plan");
	if (pending) return <Skeleton className="h-4 w-48" />;
	if (teardown === null) {
		return (
			<>
				{t("everything")}
				<span className="mt-0.5 block text-ui-sm text-text-secondary">
					{failed ? t("destroyPlanFailed") : t("asListed")}
				</span>
			</>
		);
	}
	if (teardown.length === 0) {
		return <span className="text-text-secondary">{t("removesNothing")}</span>;
	}
	return (
		<>
			<span className="font-medium text-text-primary">
				{t("allRemoved", { count: teardown.length })}
			</span>
			<ul aria-label={t("removesLabel")} className="mt-2 max-h-80 divide-y divide-border overflow-y-auto rounded-md border">
				{teardown.map((address) => (
					<li key={address} className="flex items-baseline justify-between gap-3 px-2 py-1.5">
						<span className="min-w-0 break-all font-mono text-ui-sm text-text-primary">{address}</span>
						<span className="shrink-0 text-ui-sm text-text-secondary">{t("removed")}</span>
					</li>
				))}
			</ul>
		</>
	);
}

/** `+14 to add`, dimmed at zero. */
function Count({ n, word, strong = false }: { n: number; word: string; strong?: boolean }) {
	return (
		<span className={n === 0 ? "text-text-tertiary" : strong ? "font-medium text-text-primary" : "text-text-primary"}>
			{n} {word}
		</span>
	);
}

/**
 * The Reviewed plan section — or, for a destroy, What gets destroyed — read from the plan job
 * (`jobs.planResult`), never from the request. The digest is the check a person can do by eye: the
 * requester was shown the same eight characters.
 */
export function PlanSection({ approval, orgSlug }: { approval: ApprovalDetail; orgSlug: string }) {
	if (approval.operation === "delete_project") return <ProjectDeleteSection approval={approval} />;
	if (approval.operation === "release") return <ReleaseSection approval={approval} />;
	// A deploy or a destroy always names its plan job; a row without one has no plan to read.
	if (approval.plan_job_id === null) return null;
	return <ReviewedPlanSection approval={approval} planJobId={approval.plan_job_id} orgSlug={orgSlug} />;
}

/**
 * What a project delete removes (#8877): it runs no plan. The approval binds the project's identity
 * and its (empty) blocker list, and the delete refuses to run if either has changed since — so the
 * digest is the check a person can do by eye.
 */
function ProjectDeleteSection({ approval }: { approval: ApprovalDetail }) {
	const t = useTranslations("approvals.plan");
	return (
		<section aria-label={t("deleteTitle")}>
			<SectionHeading level={3} title={t("deleteTitle")} description={t("deleteDescription")} />
			<p className="text-ui-md text-text-primary">{t("deleteBody", { project: approval.project_name })}</p>
			<p className="font-mono text-ui-sm text-muted-foreground">{t("requestDigest", { digest: approval.digest_prefix })}</p>
		</section>
	);
}

/**
 * What a release hands over (#6927): it runs no plan, so there is no plan to read. The approval binds
 * the environment's last state-writing job and the handover bundle's digest, and the release refuses
 * to run if the state has moved since — so the digest is the check a person can do by eye.
 */
function ReleaseSection({ approval }: { approval: ApprovalDetail }) {
	const t = useTranslations("approvals.plan");
	return (
		<section aria-label={t("releaseTitle")}>
			<SectionHeading level={3} title={t("releaseTitle")} description={t("releaseDescription")} />
			<p className="text-ui-md text-text-primary">{t("releaseBody", { environment: approval.environment_name ?? "" })}</p>
			<p className="font-mono text-ui-sm text-muted-foreground">{t("handoverDigest", { digest: approval.digest_prefix })}</p>
		</section>
	);
}

/** The Reviewed plan section — or, for a destroy, What gets destroyed. */
function ReviewedPlanSection({
	approval,
	planJobId,
	orgSlug,
}: {
	approval: ApprovalDetail;
	planJobId: string;
	orgSlug: string;
}) {
	const isDestroy = approval.operation === "destroy";
	const plan = useQuery({
		...orpc.jobs.planResult.queryOptions({ input: { id: planJobId } }),
		retry: retryUnlessRefused,
	});
	const facts = plan.data ? planFactsOf(plan.data.execution_metadata) : null;
	const planHref = `/${orgSlug}/~/jobs/${planJobId}`;
	const t = useTranslations("approvals.plan");
	const words = useApprovalWords();
	const via = requesterName(approval, words);

	return (
		<section aria-label={isDestroy ? t("destroyTitle") : t("reviewedTitle")}>
			<SectionHeading
				level={3}
				title={isDestroy ? t("destroyTitle") : t("reviewedTitle")}
				description={isDestroy ? t("destroyDescription") : t("reviewedDescription")}
				actions={
					<Button variant="outline" size="sm" nativeButton={false} render={<Link href={planHref} />}>
						<ExternalLink aria-hidden />
						{t("openPlan")}
					</Button>
				}
			/>
			<dl className="mt-2 divide-y divide-border">
				{isDestroy ? (
					<Fact term={t("removes")}>
						<Teardown pending={plan.isPending} failed={plan.isError} teardown={facts?.teardown ?? null} />
					</Fact>
				) : (
					<Fact term={t("changes")}>
						{plan.isPending ? (
							<Skeleton className="h-4 w-48" />
						) : facts?.counts ? (
							<>
								<span className="flex flex-wrap gap-x-3 font-mono text-ui-md">
									<Count n={facts.counts.create} word={t("toAdd")} />
									<Count n={facts.counts.update} word={t("toChange")} />
									{facts.counts.replace ? <Count n={facts.counts.replace} word={t("toReplace")} /> : null}
									<Count n={facts.counts.delete} word={t("toDestroy")} strong />
								</span>
								{facts.counts.delete ? (
									<span className="mt-1 block text-ui-sm text-text-secondary">
										{t("deployRemoves", { count: facts.counts.delete })}
									</span>
								) : null}
							</>
						) : (
							<span className="text-text-secondary">
								{plan.isError ? t("changesFailed") : t("noChanges")}
							</span>
						)}
					</Fact>
				)}
				{!isDestroy ? (
					<Fact term={t("cost")}>
						{plan.isPending ? (
							<Skeleton className="h-4 w-32" />
						) : facts?.monthly != null ? (
							<>
								<span className="font-mono">{formatMonthlyRate(facts.monthly, "exact", facts.currency)}</span>{" "}
								<span className="text-text-secondary">{t("estimated")}</span>
							</>
						) : (
							<span className="text-text-secondary">{t("noEstimate")}</span>
						)}
					</Fact>
				) : null}
				<Fact term={t("verification")}>
					{plan.isPending ? (
						<Skeleton className="h-4 w-24" />
					) : (
						<StatusBadge
							status={facts?.verdict ?? "not_evaluable"}
							tier={VERDICT[facts?.verdict ?? "not_evaluable"].tier}
							label={t(VERDICT[facts?.verdict ?? "not_evaluable"].label)}
						/>
					)}
				</Fact>
				<Fact term={t("planDigest")}>
					<span className="inline-flex rounded border px-2 py-0.5 font-mono text-ui-lg tracking-widest text-text-primary">
						{approval.digest_prefix}
					</span>
					<span className="mt-1.5 block text-ui-sm text-text-secondary">
						{t("digestHint", { via })}
					</span>
				</Fact>
				<Fact term={t("planJob")}>
					<Link className="font-mono underline underline-offset-2" href={planHref}>
						{planJobId.slice(0, 8)}
					</Link>
				</Fact>
			</dl>
		</section>
	);
}

/** The requester's note: untrusted text, said to be so, rendered as data. */
export function NoteSection({ approval }: { approval: ApprovalDetail }) {
	const t = useTranslations("approvals.sheet");
	const words = useApprovalWords();
	if (!approval.note) return null;
	const via = requesterName(approval, words);
	return (
		<section aria-labelledby="approval-note" className="space-y-2">
			<figure className="rounded-md border border-dashed p-3">
				<figcaption className="flex items-center justify-between gap-2">
					<span id="approval-note" className="font-mono text-ui-2xs uppercase tracking-wide text-text-secondary">
						{t("noteFrom")}
					</span>
					<span className="text-ui-sm text-text-tertiary">{t("notChecked")}</span>
				</figcaption>
				<blockquote className="mt-1 whitespace-pre-wrap break-words text-ui-md text-text-primary">{approval.note}</blockquote>
			</figure>
			<p className="text-ui-sm text-text-secondary">
				{t("noteWarning", { via })}
			</p>
		</section>
	);
}
