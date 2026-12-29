"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { Button } from "@repo/ui/button";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { z } from "zod";
import type { JobLogEntry } from "@/hooks/use-job-log-stream";
import { REGION_LABELS } from "@/lib/cloud-providers";
import { alternativeRegions } from "@/lib/cloud-providers/region-availability";
import { type FailureGroup, groupAdvice, groupTitle, summarizeFailure } from "@/lib/jobs/failure-summary";
import { moveRegionHref } from "@/lib/projects/region-move";
import { orpc } from "@/lib/rpc/client";

/** How many causes are listed before the rest are counted. */
const CAUSES_SHOWN = 5;
/** How many resource addresses a cause lists before the rest are counted. */
const ADDRESSES_SHOWN = 3;
/**
 * How many log lines, from the end, are read for errors. A failed apply prints its errors last, and
 * the head of a long log is the plan and the creates that worked.
 */
const LOG_TAIL_LINES = 2000;

// The runner's own classification of the failure (packages/core/provisioner, #9543 and the
// permission classifier): `failure_hint` is a sentence it decided, not prose to parse. Read through a
// schema because the column is typed, not validated (job-result.ts).
const failureHintSchema = z.object({ failure_hint: z.string().min(1) });

/** The runner's failure hint on a job, or null when it recorded none. */
function readFailureHint(executionMetadata: unknown): string | null {
	const parsed = failureHintSchema.safeParse(executionMetadata);
	return parsed.success ? parsed.data.failure_hint : null;
}

/**
 * Whether `text` opens with a code identifier — a resource address, a path, a snake_case or camelCase
 * name ("aws_iam_role_policy.ci_deployer", "module.vpc", "iamRole"). Capitalising one corrupts it
 * ("Aws_iam_role_policy…", re-audit 3), so a sentence that starts with one keeps its first letter.
 */
export function startsWithIdentifier(text: string): boolean {
	const first = text.trim().split(/\s/, 1)[0] ?? "";
	return /[_./:[\]]/.test(first.replace(/[.,;:]$/, "")) || /^[a-z0-9]+[A-Z]/.test(first);
}

/**
 * `text` as a sentence: its first letter capitalised (the runner's hints are clauses, the page shows
 * sentences) unless it opens with a code identifier, and a full stop when it has none.
 */
function sentence(text: string): string {
	const trimmed = text.trim();
	const capital = startsWithIdentifier(trimmed) ? trimmed : `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
	return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

/** The text a failure is read from: the end of the log, else the job's error message. */
function failureText(logs: readonly JobLogEntry[], errorMessage: string | null): string {
	const tail = logs.slice(-LOG_TAIL_LINES).map((l) => l.log_chunk).join("\n");
	return /(?<![A-Za-z])Error: /.test(tail) ? tail : (errorMessage ?? "");
}

// The region a job ran in, from its frozen config. Read through a schema: the column is JSONB.
/** A verifier refusal as the runner words it: `verify: <rule> failed: <finding>`. */
const VERIFY_REFUSAL = /^\s*verify:\s*\S+\s+failed:\s*([\s\S]+)$/i;
/** The longest headline printed before it is cut at a word. */
const HEADLINE_MAX = 160;

/** The first sentence of `text`, cut at a word past HEADLINE_MAX, as a sentence. */
function firstSentence(text: string): string {
	const one = text.trim().split("\n")[0] ?? "";
	const end = one.search(/\.(\s|$)/);
	const clause = end < 0 ? one : one.slice(0, end);
	const cut = clause.length > HEADLINE_MAX ? `${clause.slice(0, clause.lastIndexOf(" ", HEADLINE_MAX))}…` : clause;
	return sentence(cut);
}

/**
 * A failed job's verdict headline, in plain words (the approved jobs mockup's `.verdict2 .vt`): the
 * runner's hint when it recorded one, else the advice for the first cause read from the log, else
 * the finding of a verifier refusal, else the first sentence of the error. Null when there is nothing
 * to say. The full error stays in the log, on the line the verdict links to.
 */
export function failureHeadline(logs: readonly JobLogEntry[], errorMessage: string | null, executionMetadata: unknown): string | null {
	const hint = readFailureHint(executionMetadata);
	if (hint) return sentence(hint);
	const summary = summarizeFailure(failureText(logs, errorMessage));
	const advice = summary.primary ? groupAdvice(summary.primary) : null;
	if (advice) return advice;
	if (!errorMessage) return null;
	const refusal = VERIFY_REFUSAL.exec(errorMessage);
	return firstSentence((refusal?.[1] ?? errorMessage).replace(/^\s*error:\s*/i, ""));
}

const snapshotRegionSchema = z.object({ region: z.string().min(1) });

/** The region a job's config snapshot names, or null. */
function snapshotRegion(configSnapshot: unknown): string | null {
	const parsed = snapshotRegionSchema.safeParse(configSnapshot);
	return parsed.success ? parsed.data.region : null;
}

/**
 * For a job that failed on capacity: up to three regions its account CAN use instead, nearest first.
 * Read from the account's synced capabilities (the same answer the create screen's region picker
 * uses), so a region the subscription cannot use is never suggested. Says nothing while unknown.
 */
function CapacityAlternatives({
	cloudIdentityId,
	region,
	moveTarget,
}: {
	cloudIdentityId: string;
	region: string;
	moveTarget: MoveTarget | null;
}) {
	const t = useTranslations("jobs.failureSummary");
	const read = useQuery(orpc.connectors.regionAvailability.queryOptions({ input: { identityId: cloudIdentityId } }));
	const provider = read.data?.provider;
	if (!provider || !read.data) return null;
	const catalog = Object.entries(REGION_LABELS[provider] ?? {}).map(([code, meta]) => ({ code, group: meta.group }));
	const alternatives = alternativeRegions(region, catalog, read.data.unavailable);
	if (alternatives.length === 0) return null;
	return (
		<div className="space-y-1">
			<p data-testid="failure-alternatives" className="text-ui-sm text-text-secondary">
				{t("tryRegions", { regions: alternatives.join(", ") })}
			</p>
			{/* One click puts the region in the environment's draft and opens the review on it; nothing
			    is saved, planned or deployed until the person does it (lib/projects/region-move.ts). */}
			{moveTarget && (
				<div className="flex flex-wrap gap-2" data-testid="failure-move-region">
					{alternatives.map((code) => (
						<Button
							key={code}
							variant="outline"
							size="sm"
							nativeButton={false}
							render={<Link href={moveRegionHref({ ...moveTarget, region: code })} />}
						>
							{t("moveTo", { region: code })}
						</Button>
					))}
				</div>
			)}
		</div>
	);
}

/** Where "Move to <region>" opens the board: the job's project and environment. */
interface MoveTarget {
	org: string;
	projectSlug: string;
	environmentId: string | null;
}

/** One cause: how many errors, what, and which resources. */
function CauseRow({ group }: { group: FailureGroup }) {
	const t = useTranslations("jobs.failureSummary");
	const shown = group.addresses.slice(0, ADDRESSES_SHOWN);
	const more = group.addresses.length - shown.length;
	return (
		<li className="min-w-0 py-1">
			<p className="text-ui-sm text-text-primary">
				<span className="font-mono tabular-nums text-text-secondary">{group.count}×</span> {groupTitle(group)}
			</p>
			{shown.length > 0 && (
				<p className="min-w-0 break-all font-mono text-ui-xs text-text-tertiary">
					{shown.join(", ")}
					{more > 0 && <span className="font-sans">{t("andMore", { count: more })}</span>}
				</p>
			)}
		</li>
	);
}

/**
 * What a failed or cancelled job's errors come to, above its raw error (beta run 2026-12-21): the first
 * cause a person can act on as a sentence, then one line per cause with how many resources it hit,
 * then the raw error behind a disclosure. The log below the header keeps every line.
 *
 * The sentence is the runner's `failure_hint` when it recorded one, else the advice for the first
 * actionable cause read from the log. A failure with no `Error:` block to read shows the raw error as
 * it always did.
 *
 * Shared by the job page and the board's review (a failed plan), so one failure reads the same in
 * both places. `inset` lines it up under the job page's status icon, and `logBelow` points at the log
 * under it; the board has neither, and links the plan's log instead.
 */
export function JobFailureSummary({
	logs,
	errorMessage,
	executionMetadata,
	cloudIdentityId = null,
	configSnapshot = null,
	moveTarget = null,
	inset = true,
	logBelow = true,
	omitHeadline = false,
}: {
	logs: readonly JobLogEntry[];
	errorMessage: string | null;
	executionMetadata: unknown;
	/** The job's cloud account, for the regions it can use instead when a region has no capacity. */
	cloudIdentityId?: string | null;
	/** The job's frozen config, for the region it ran in. */
	configSnapshot?: unknown;
	/** The job's project and environment, for "Move to <region>"; null offers no move. */
	moveTarget?: MoveTarget | null;
	/** Indents the summary under a status icon, as the job page's header has one. */
	inset?: boolean;
	/** Says every line is in the log below: true on the job page, which shows it; the board links it. */
	logBelow?: boolean;
	/** The caller already prints the headline (`failureHeadline`): leave out the advice and a bare error. */
	omitHeadline?: boolean;
}) {
	const t = useTranslations("jobs.failureSummary");
	const [showRaw, setShowRaw] = useState(false);
	const [showAllCauses, setShowAllCauses] = useState(false);
	const summary = useMemo(() => summarizeFailure(failureText(logs, errorMessage)), [logs, errorMessage]);
	const hint = readFailureHint(executionMetadata);
	const advice = hint ? sentence(hint) : summary.primary ? groupAdvice(summary.primary) : null;
	const failedRegion = summary.primary?.cause === "capacity" ? snapshotRegion(configSnapshot) : null;
	const causes = showAllCauses ? summary.groups : summary.groups.slice(0, CAUSES_SHOWN);
	const hiddenCauses = summary.groups.length - causes.length;

	if (summary.groups.length === 0 && (advice === null || omitHeadline)) {
		return errorMessage && !omitHeadline ? (
			<p className={cn("mt-1 max-h-24 overflow-y-auto break-all text-ui-xs text-text-tertiary", inset && "pl-6")}>
				{errorMessage}
			</p>
		) : null;
	}

	return (
		<div data-slot="job-failure-summary" className={cn("mt-1 min-w-0 space-y-1.5", inset && "pl-6")}>
			{advice && !omitHeadline && (
				<p data-testid="failure-advice" className="text-ui-md text-text-primary">
					{advice}
				</p>
			)}
			{failedRegion && cloudIdentityId && <CapacityAlternatives cloudIdentityId={cloudIdentityId} region={failedRegion} moveTarget={moveTarget} />}
			{summary.groups.length > 0 && (
				<ul aria-label={t("byCause")} className="divide-y divide-border/40">
					{causes.map((group) => (
						<CauseRow key={`${group.cause}|${group.code}|${group.action}|${group.operation}`} group={group} />
					))}
				</ul>
			)}
			<div className="flex flex-wrap items-center gap-x-3 text-ui-sm text-text-tertiary">
				{hiddenCauses > 0 && (
					<Button variant="link" size="sm" className="h-auto px-0" onClick={() => setShowAllCauses(true)}>
						{t("showMoreCauses", { count: hiddenCauses })}
					</Button>
				)}
				{errorMessage && (
					<Button
						variant="link"
						size="sm"
						className="h-auto px-0"
						aria-expanded={showRaw}
						onClick={() => setShowRaw((v) => !v)}
					>
						{showRaw ? t("hideRaw") : t("showRaw")}
					</Button>
				)}
				{logBelow && <span>{t("everyLine")}</span>}
			</div>
			{showRaw && errorMessage && (
				<p className="max-h-48 overflow-y-auto break-all font-mono text-ui-xs text-text-tertiary">{errorMessage}</p>
			)}
		</div>
	);
}
