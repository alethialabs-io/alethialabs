// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

// The Changes tab (Jobs final design §3.1). The server builds the model (lib/jobs/changes.ts); this
// file only draws it:
//   - a plan: the facts strip (monthly cost, verification), the resources grouped Destroy, Replace,
//     Create, Update, each expandable to its attribute table, and the verification list;
//   - a deploy or destroy: one sentence on how much of the plan was applied, the same resources with
//     their apply state, and the post-apply checks;
//   - a drift check: which resources no longer match the last deploy, by attribute path, the way to
//     put them back, and the dismissed differences folded under one row.
//
// `show=` narrows the groups to one kind and `resource=` opens and highlights one row; both are in
// the link (use-workspace-params.ts). What is open and the filter text are this view's own state.

import { RegionRefusal } from "@/components/errors/region-refusal";
import { PlanUnpriced } from "@/components/jobs/plan-unpriced";
import type {
	ApplyChanges,
	ApplyState,
	AttributeValue,
	ChangeControl,
	ChangeCost,
	ChangeKind,
	ChangeResource,
	ChangeVerification,
	DriftChanges,
	PlanChanges,
} from "@/lib/jobs/changes";
import { CHANGE_KIND_ORDER } from "@/lib/jobs/changes";
import { orpc } from "@/lib/rpc/client";
import { readRefusalOf } from "@/lib/rpc/refusal";
import { formatMonthlyDelta, formatMonthlyRate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { Input } from "@repo/ui/input";
import { RegionError } from "@repo/ui/region-error";
import { SectionHeading } from "@repo/ui/section-heading";
import { Skeleton } from "@repo/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@repo/ui/table";
import { cn } from "@repo/ui/utils";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronRight, Lock, RotateCcw, Search } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useWorkspaceParams, type WorkspaceShow } from "./use-workspace-params";

/** The sign each kind is drawn with, as in a plan's own output. */
const KIND_SIGN: { [K in ChangeKind]: string } = { create: "+", update: "~", replace: "±", delete: "−" };

/** The filter field appears above this many resources. */
const FILTER_FIELD_ABOVE = 5;

/** What the tab needs from the pane. */
export interface ChangesTabProps {
	jobId: string;
	/** The link to another job, in the pane's own mode (beside the list, or as a page). */
	jobHref: (id: string) => string;
	/** True when the org's own runner ran the job: an unpriced plan then names the pricing key. */
	selfHostedRunner: boolean;
	/** Opens the re-plan dialog; absent when the reader may not re-plan this job. */
	onReplan?: () => void;
	/** Rendered after the changes: what a successful deploy produced (cluster, receipt). */
	footer?: ReactNode;
}

/** The Changes tab of one job. */
export function ChangesTab({ jobId, jobHref, selfHostedRunner, onReplan, footer }: ChangesTabProps) {
	const t = useTranslations("jobs.pane.changes");
	const changes = useQuery(orpc.jobs.changes.queryOptions({ input: { id: jobId } }));

	if (changes.isPending) return <ChangesSkeleton />;
	if (changes.isError) {
		const refusal = readRefusalOf(changes.error);
		if (refusal) return <RegionRefusal refusal={refusal} subject={t("refusalSubject")} />;
		return (
			<RegionError title={t("failedTitle")} description={t("failedDescription")} onRetry={() => void changes.refetch()} />
		);
	}
	const data = changes.data;
	if (data === null) return <EmptyState title={t("noneTitle")} description={t("noneDescription")} />;
	return (
		<div className="space-y-5" data-slot="job-changes">
			{data.kind === "plan" && <PlanView changes={data} jobHref={jobHref} selfHostedRunner={selfHostedRunner} />}
			{data.kind === "apply" && <ApplyView changes={data} jobHref={jobHref} selfHostedRunner={selfHostedRunner} />}
			{data.kind === "drift" && <DriftView changes={data} jobHref={jobHref} onReplan={onReplan} />}
			{footer}
		</div>
	);
}

/** The tab's loading frame: a sentence, the facts strip and a few rows. */
function ChangesSkeleton() {
	return (
		<div className="space-y-4" data-slot="job-changes-skeleton" aria-hidden>
			<Skeleton className="h-4 w-2/3" />
			<div className="grid grid-cols-2 gap-3">
				<Skeleton className="h-12" />
				<Skeleton className="h-12" />
			</div>
			{Array.from({ length: 5 }, (_, i) => (
				<Skeleton key={i} className="h-8" />
			))}
		</div>
	);
}

/** A short job id that links to that job. */
function JobLink({ id, href }: { id: string; href: string }) {
	return (
		<Link href={href} className="font-mono text-text-primary underline-offset-4 hover:underline">
			{id.slice(0, 8)}
		</Link>
	);
}

/** A plan's changes. */
function PlanView({
	changes,
	jobHref,
	selfHostedRunner,
}: {
	changes: PlanChanges;
	jobHref: (id: string) => string;
	selfHostedRunner: boolean;
}) {
	const t = useTranslations("jobs.pane.changes");
	return (
		<>
			{changes.destroyPlan ? (
				<p className="text-ui-md text-text-primary">{t("destroyPlanLede", { count: changes.resources.length })}</p>
			) : (
				changes.appliedBy && (
					<p className="text-ui-md text-text-primary">
						{t.rich("appliedByLede", {
							job: () => <JobLink id={changes.appliedBy?.id ?? ""} href={jobHref(changes.appliedBy?.id ?? "")} />,
							status: t(`refStatus.${refStatus(changes.appliedBy.status)}`),
						})}
					</p>
				)
			)}
			{!changes.destroyPlan && (
				<FactsStrip>
					<CostFact cost={changes.cost} unpriced={changes.unpriced} selfHostedRunner={selfHostedRunner} />
					<VerifyFact verification={changes.verification} phase="plan" />
				</FactsStrip>
			)}
			<ResourceGroups resources={changes.resources} beforeKnown={changes.beforeKnown} readFirst={!changes.destroyPlan} />
			{changes.verification && <VerificationList verification={changes.verification} />}
		</>
	);
}

/** A deploy's or destroy's changes: applied against planned. */
function ApplyView({
	changes,
	jobHref,
	selfHostedRunner,
}: {
	changes: ApplyChanges;
	jobHref: (id: string) => string;
	selfHostedRunner: boolean;
}) {
	const t = useTranslations("jobs.pane.changes");
	const total = changes.resources.length;
	const destroy = changes.operation === "destroy";
	// The sentence follows the job's STATUS, never how much data happened to be recorded: a deploy that
	// succeeded is never "0 of 0 … so far" or "not reached" (fidelity audit JOB-3).
	const succeeded = changes.outcome === "succeeded";
	const state = succeeded ? (total > 0 ? "all" : "none") : "partial";
	return (
		<>
			<p className="text-ui-md text-text-primary">
				{applySentence(t, changes, state)}{" "}
				{changes.plan && (
					<span className="text-text-secondary">
						{t.rich("fromPlan", { plan: () => <JobLink id={changes.plan?.id ?? ""} href={jobHref(changes.plan?.id ?? "")} /> })}
					</span>
				)}
			</p>
			<FactsStrip columns={destroy ? 2 : 3}>
				<Fact caption={destroy ? t("destroyedCaption") : t("appliedCaption")}>
					{state === "none" ? (
						<span className="text-text-secondary">{t("noneRecordedShort")}</span>
					) : changes.applied === null ? (
						<span className="text-text-secondary">{t("notRecorded")}</span>
					) : (
						<span className="tabular-nums">{t("nOfM", { n: changes.applied, m: total })}</span>
					)}
				</Fact>
				{!destroy && <CostFact cost={changes.cost} unpriced={changes.unpriced} selfHostedRunner={selfHostedRunner} />}
				{destroy ? (
					<Fact caption={t("verifyCaption")}>
						{t("verifyTeardown")}
					</Fact>
				) : (
					<VerifyFact verification={changes.verification} phase="applied" succeeded={succeeded} />
				)}
			</FactsStrip>
			{total === 0 ? (
				// The lede already says nothing was recorded; the plan line says why only when it adds to that.
				state === "none" && !changes.plan ? null : (
					<p className="text-ui-sm text-text-secondary">{changes.plan ? t("planEmpty") : t("planUnavailable")}</p>
				)
			) : (
				<ResourceGroups resources={changes.resources} beforeKnown={changes.beforeKnown} readFirst={false} />
			)}
			{changes.verification && <VerificationList verification={changes.verification} />}
		</>
	);
}

/** The sentence an apply opens with. */
function applySentence(
	t: ReturnType<typeof useTranslations<"jobs.pane.changes">>,
	changes: ApplyChanges,
	state: "all" | "none" | "partial",
): string {
	const total = changes.resources.length;
	const verb = changes.operation === "destroy" ? "destroyed" : "applied";
	if (state === "all") return t(`allDone.${verb}`, { count: total });
	if (state === "none") return t(`noneRecorded.${verb}`);
	// A runner that records no per-resource progress: say what is known, never a guessed count.
	if (changes.applied === null) return t(`notRecordedLede.${changes.outcome}`, { count: total });
	const reason = changes.outcome === "failed" ? "beforeError" : changes.outcome === "cancelled" ? "beforeCancel" : "soFar";
	return t(`partial.${reason}`, { n: changes.applied, m: total, verb: t(`verb.${verb}`) });
}

/** The status word of a linked job. */
function refStatus(status: string): "succeeded" | "failed" | "cancelled" | "running" {
	if (status === "SUCCESS") return "succeeded";
	if (status === "FAILED") return "failed";
	if (status === "CANCELLED") return "cancelled";
	return "running";
}

/** The facts strip: two or three captioned values side by side. */
function FactsStrip({ children, columns = 2 }: { children: ReactNode; columns?: 2 | 3 }) {
	return (
		<div
			className={cn(
				"grid gap-px overflow-hidden rounded-md border bg-border",
				columns === 3 ? "grid-cols-1 sm:grid-cols-3" : "grid-cols-1 sm:grid-cols-2",
			)}
			data-slot="job-changes-facts"
		>
			{children}
		</div>
	);
}

/** One captioned value in the facts strip. */
function Fact({ caption, children }: { caption: string; children: ReactNode }) {
	return (
		<div className="bg-background px-3 py-2">
			<div className="font-mono text-ui-3xs uppercase tracking-[0.14em] text-text-tertiary">{caption}</div>
			<div className="mt-0.5 text-ui-md text-text-primary">{children}</div>
		</div>
	);
}

/** The monthly cost: now → after, and the change; or why it is not priced. */
function CostFact({
	cost,
	unpriced,
	selfHostedRunner,
}: {
	cost: ChangeCost | null;
	unpriced: PlanChanges["unpriced"];
	selfHostedRunner: boolean;
}) {
	const t = useTranslations("jobs.pane.changes");
	if (!cost || cost.after === null) {
		return (
			<Fact caption={t("costCaption")}>
				{/* The sentence already opens with "not priced." (it is written to follow a label, as the
				    plan's outcome reads it), so the value here is that sentence alone, its first letter
				    raised because it starts the fact. */}
				<span className="inline-block text-text-secondary first-letter:uppercase" data-slot="cost-unpriced">
					<PlanUnpriced reason={unpriced} selfHostedRunner={selfHostedRunner} />
				</span>
			</Fact>
		);
	}
	return (
		<Fact caption={t("costCaption")}>
			<span className="tabular-nums">
				{cost.now !== null && <>{formatMonthlyRate(cost.now, "estimate", cost.currency)} → </>}
				{formatMonthlyRate(cost.after, "estimate", cost.currency)}
			</span>
			{cost.delta !== null && (
				<span className="ml-2 text-ui-sm tabular-nums text-text-secondary">
					{formatMonthlyDelta(cost.delta, "estimate", cost.currency)}
				</span>
			)}
		</Fact>
	);
}

/** The verification fact; a button that scrolls to the control list when there is one. */
function VerifyFact({
	verification,
	phase,
	succeeded = false,
}: {
	verification: ChangeVerification | null;
	phase: "plan" | "applied";
	/** The apply succeeded: no checks then means they were not run, not that the run never got there. */
	succeeded?: boolean;
}) {
	const t = useTranslations("jobs.pane.changes");
	const caption = phase === "applied" ? t("checkedAfterCaption") : t("verifyCaption");
	if (!verification) {
		return (
			<Fact caption={caption}>
				<span className="text-text-secondary">
					{phase === "applied" ? (succeeded ? t("checkedAfterNotChecked") : t("checkedAfterNone")) : t("verifyNone")}
				</span>
			</Fact>
		);
	}
	const { fail, warn, notEvaluable, pass } = verification.counts;
	const parts = [
		fail > 0 ? t("verifyFailed", { count: fail }) : t("verifyPassed"),
		warn > 0 ? t("verifyWarnings", { count: warn }) : null,
		notEvaluable > 0 ? t("verifyNotChecked", { count: notEvaluable }) : null,
	].filter((p): p is string => p !== null);
	const text = phase === "applied" && fail === 0 && warn === 0 && notEvaluable === 0 ? t("verifyAllPassed", { count: pass }) : parts.join(" · ");
	return (
		<Fact caption={caption}>
			<button
				type="button"
				className="inline-flex items-center gap-2 text-left underline-offset-4 hover:underline"
				onClick={() => document.getElementById("job-checks")?.scrollIntoView({ behavior: "smooth", block: "start" })}
			>
				<span className={cn("size-1.5 rounded-full", fail > 0 ? "bg-destructive" : "bg-foreground")} aria-hidden />
				{text}
			</button>
		</Fact>
	);
}

/** The resources, grouped in draw order, with the kind chips, the filter field and Expand all. */
function ResourceGroups({
	resources,
	beforeKnown,
	readFirst,
}: {
	resources: ChangeResource[];
	beforeKnown: boolean;
	readFirst: boolean;
}) {
	const t = useTranslations("jobs.pane.changes");
	const params = useWorkspaceParams();
	const [query, setQuery] = useState("");
	const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(params.resource ? [params.resource] : []));
	const counts = useMemo(() => {
		const c = new Map<ChangeKind, number>();
		for (const r of resources) c.set(r.kind, (c.get(r.kind) ?? 0) + 1);
		return c;
	}, [resources]);
	const kinds = CHANGE_KIND_ORDER.filter((k) => (counts.get(k) ?? 0) > 0);
	// A `show=` for a kind this plan does not have shows everything rather than nothing.
	const show = params.show && counts.has(params.show) ? params.show : null;
	const needle = query.trim().toLowerCase();
	const visible = resources.filter((r) => (!show || r.kind === show) && (!needle || r.address.toLowerCase().includes(needle)));
	const expandable = resources.filter((r) => r.attributes.length > 0);
	const allOpen = expandable.length > 0 && expandable.every((r) => open.has(r.address));

	/** Opens or closes one row; opening writes `resource=`, so the row can be linked. */
	const toggle = (address: string) => {
		const next = new Set(open);
		if (next.has(address)) {
			next.delete(address);
			if (params.resource === address) params.set({ resource: null });
		} else {
			next.add(address);
		}
		setOpen(next);
	};

	if (resources.length === 0) return <p className="text-ui-sm text-text-secondary">{t("noResources")}</p>;
	return (
		<section aria-label={t("resourcesLabel")} className="space-y-3">
			{(kinds.length > 1 || resources.length > FILTER_FIELD_ABOVE || expandable.length > 1) && (
				<div className="flex flex-wrap items-center gap-2">
					{kinds.length > 1 && (
						<div className="flex flex-wrap gap-1.5" role="group" aria-label={t("showLabel")}>
							<Button size="xs" variant={show === null ? "secondary" : "outline"} aria-pressed={show === null} onClick={() => params.set({ show: null })}>
								{t("showAll")} <span className="tabular-nums text-text-tertiary">{resources.length}</span>
							</Button>
							{kinds.map((k) => (
								<Button
									key={k}
									size="xs"
									variant={show === k ? "secondary" : "outline"}
									aria-pressed={show === k}
									onClick={() => params.set({ show: show === k ? null : (k satisfies WorkspaceShow) })}
								>
									<span aria-hidden className="font-mono">{KIND_SIGN[k]}</span>
									{t(`kindCount.${k}`, { count: counts.get(k) ?? 0 })}
								</Button>
							))}
						</div>
					)}
					<span className="flex-1" />
					{resources.length > FILTER_FIELD_ABOVE && (
						<label className="relative">
							<Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-text-tertiary" aria-hidden />
							<Input
								value={query}
								onChange={(e) => setQuery(e.target.value)}
								placeholder={t("filterPlaceholder")}
								aria-label={t("filterPlaceholder")}
								className="h-7 w-48 pl-7 text-ui-sm"
							/>
						</label>
					)}
					{expandable.length > 1 && (
						<Button size="xs" variant="ghost" onClick={() => setOpen(allOpen ? new Set() : new Set(expandable.map((r) => r.address)))}>
							{allOpen ? t("collapseAll") : t("expandAll")}
						</Button>
					)}
				</div>
			)}
			{visible.length === 0 ? (
				<p className="text-ui-sm text-text-secondary">{t("noMatch", { query })}</p>
			) : (
				CHANGE_KIND_ORDER.map((kind) => {
					const items = visible.filter((r) => r.kind === kind);
					if (items.length === 0) return null;
					return (
						<div key={kind} data-slot="job-changes-group" data-kind={kind}>
							<div className="mb-1.5 flex items-baseline gap-2 text-ui-sm font-medium text-text-primary">
								<span aria-hidden className="w-3 font-mono">{KIND_SIGN[kind]}</span>
								{t(`kind.${kind}`)}
								{kind === "delete" && readFirst && <span className="font-normal text-text-tertiary">· {t("readFirst")}</span>}
								<span className="ml-auto font-mono text-ui-2xs text-text-tertiary tabular-nums">{items.length}</span>
							</div>
							<ul className="divide-y rounded-md border">
								{items.map((r) => (
									<ResourceRow
										key={r.address}
										resource={r}
										beforeKnown={beforeKnown}
										open={open.has(r.address)}
										highlighted={params.resource === r.address}
										onToggle={() => toggle(r.address)}
									/>
								))}
							</ul>
						</div>
					);
				})
			)}
		</section>
	);
}

/** One resource row, expandable to its attribute table. */
function ResourceRow({
	resource,
	beforeKnown,
	open,
	highlighted,
	onToggle,
}: {
	resource: ChangeResource;
	beforeKnown: boolean;
	open: boolean;
	highlighted: boolean;
	onToggle: () => void;
}) {
	const t = useTranslations("jobs.pane.changes");
	const ref = useRef<HTMLLIElement>(null);
	const canOpen = resource.attributes.length > 0;
	useEffect(() => {
		if (highlighted) ref.current?.scrollIntoView({ block: "center" });
	}, [highlighted]);
	const head = (
		<>
			<span className="w-3.5 shrink-0 text-text-tertiary" aria-hidden>
				{canOpen && (open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />)}
			</span>
			<span className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text-primary">{resource.address}</span>
			{resource.replacedBy.length > 0 && (
				<span className="hidden shrink-0 text-ui-xs text-text-tertiary sm:inline">
					{t("forcesReplacement", { paths: resource.replacedBy.slice(0, 2).join(", ") })}
				</span>
			)}
			{resource.monthlyCost !== null && resource.monthlyCost > 0 && (
				<span className="shrink-0 font-mono text-ui-xs tabular-nums text-text-secondary">
					{/* A breakdown line is what the resource COSTS a month, not what this change adds: only a
					    create adds all of it ("+$32/mo"). An update or a replace prints its cost unsigned, so
					    the rows no longer read as changes that cannot add up to the total's (re-audit 2). */}
					{resource.kind === "create" ? formatMonthlyDelta(resource.monthlyCost) : formatMonthlyRate(resource.monthlyCost)}
				</span>
			)}
			{resource.apply && <ApplyStateLabel state={resource.apply.state} />}
		</>
	);
	return (
		<li
			ref={ref}
			id={`res-${resource.address}`}
			className={cn(highlighted && "bg-accent/40")}
			data-slot="job-changes-resource"
			data-kind={resource.kind}
		>
			{canOpen ? (
				<button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent/30" aria-expanded={open} onClick={onToggle}>
					{head}
				</button>
			) : (
				<div className="flex items-center gap-2 px-3 py-2">{head}</div>
			)}
			{resource.apply?.error && (
				<p className="px-3 pb-2 pl-8 font-mono text-ui-xs text-text-secondary">{resource.apply.error}</p>
			)}
			{open && canOpen && <AttributeTable resource={resource} beforeKnown={beforeKnown} />}
		</li>
	);
}

/** A resource's attribute table: Before and After, or Value for a created resource. */
function AttributeTable({ resource, beforeKnown }: { resource: ChangeResource; beforeKnown: boolean }) {
	const t = useTranslations("jobs.pane.changes");
	const created = resource.kind === "create";
	const showBefore = beforeKnown && !created;
	const sensitive = resource.attributes.some((a) => a.after.state === "sensitive" || a.before?.state === "sensitive");
	return (
		<div className="border-t bg-muted/20 px-3 pt-1 pb-2 pl-8">
			<Table className="text-ui-sm">
				<TableHeader>
					<TableRow>
						<TableHead className="h-7 text-ui-xs">{t("attribute")}</TableHead>
						{showBefore && <TableHead className="h-7 text-ui-xs">{t("before")}</TableHead>}
						<TableHead className="h-7 text-ui-xs">{created ? t("value") : t("after")}</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{resource.attributes.map((a) => (
						<TableRow key={a.path}>
							<TableCell className="py-1 font-mono text-ui-xs text-text-secondary">{a.path}</TableCell>
							{showBefore && (
								<TableCell className={cn("py-1 font-mono text-ui-xs", a.changed && a.before?.state === "value" && "line-through decoration-text-tertiary")}>
									<Value value={a.before ?? { state: "absent" }} />
								</TableCell>
							)}
							<TableCell className="py-1 font-mono text-ui-xs">
								<Value value={a.after} />
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
			{resource.attributesTruncated && <p className="mt-1 text-ui-xs text-text-tertiary">{t("attributesTruncated")}</p>}
			{!beforeKnown && !created && <p className="mt-1 text-ui-xs text-text-tertiary">{t("afterOnly")}</p>}
			{sensitive && <p className="mt-1 text-ui-xs text-text-tertiary">{t("sensitiveNote")}</p>}
		</div>
	);
}

/** One side of an attribute row. */
function Value({ value }: { value: AttributeValue }) {
	const t = useTranslations("jobs.pane.changes");
	switch (value.state) {
		case "value":
			return <span className="break-all text-text-primary">{value.text}</span>;
		case "unknown":
			return <span className="text-text-tertiary italic">{t("knownAfterApply")}</span>;
		case "sensitive":
			return (
				<span className="inline-flex items-center gap-1 text-text-tertiary">
					<Lock className="size-3" aria-hidden />
					{t("hiddenSensitive")}
				</span>
			);
		case "absent":
			return <span className="text-text-tertiary">—</span>;
	}
}

/** What happened to one planned change in the apply. */
function ApplyStateLabel({ state }: { state: ApplyState }) {
	const t = useTranslations("jobs.pane.changes");
	const strong = state === "applying" || state === "failed" || state === "stopped";
	return (
		<span className={cn("inline-flex shrink-0 items-center gap-1.5 text-ui-xs", strong ? "text-text-primary" : "text-text-secondary")}>
			{state === "applied" && <Check className="size-3.5" aria-hidden />}
			{state === "applying" && <span className="size-1.5 animate-pulse rounded-full bg-foreground" aria-hidden />}
			{state === "failed" && <span className="size-1.5 rounded-full bg-destructive" aria-hidden />}
			{state === "stopped" && <span className="size-1.5 rounded-full bg-text-tertiary" aria-hidden />}
			{t(`applyState.${state}`)}
		</span>
	);
}

/** The verification list: failures, warnings and "could not check" first; the passes folded. */
function VerificationList({ verification }: { verification: ChangeVerification }) {
	const t = useTranslations("jobs.pane.changes");
	const [showPassed, setShowPassed] = useState(false);
	const notable = verification.controls.filter((c) => c.status !== "pass");
	const passed = verification.controls.filter((c) => c.status === "pass");
	return (
		<section id="job-checks" className="scroll-mt-4">
			<SectionHeading
				level={3}
				title={verification.phase === "applied" ? t("checksAfterTitle") : t("checksTitle")}
				description={t("checksAside", { catalog: verification.catalogVersion, count: verification.controls.length })}
			/>
			<ul className="divide-y rounded-md border">
				{notable.map((c) => (
					<ControlRow key={c.id} control={c} />
				))}
				{showPassed && passed.map((c) => <ControlRow key={c.id} control={c} />)}
				{passed.length > 0 && (
					<li>
						<button
							type="button"
							className="flex w-full items-center gap-2 px-3 py-2 text-left text-ui-sm text-text-secondary hover:bg-accent/30"
							aria-expanded={showPassed}
							onClick={() => setShowPassed((v) => !v)}
						>
							{showPassed ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
							{showPassed ? t("hidePassed", { count: passed.length }) : t("showPassed", { count: passed.length })}
						</button>
					</li>
				)}
			</ul>
		</section>
	);
}

/** One control, in plain words. */
function ControlRow({ control }: { control: ChangeControl }) {
	const t = useTranslations("jobs.pane.changes");
	const dot =
		control.status === "fail" ? "bg-destructive" : control.status === "warn" ? "bg-foreground" : control.status === "pass" ? "bg-text-secondary" : "bg-text-tertiary";
	return (
		<li className="flex items-start gap-2.5 px-3 py-2" data-slot="job-control" data-status={control.status}>
			<span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", dot)} aria-hidden />
			<div className="min-w-0 flex-1">
				<div className="text-ui-sm text-text-primary">{control.title}</div>
				<div className="text-ui-xs text-text-secondary">
					{t(`controlStatus.${control.status}`)}
					{control.note && <> · {control.note}</>}
				</div>
			</div>
			<span className="shrink-0 font-mono text-ui-2xs text-text-tertiary">{control.id}</span>
		</li>
	);
}

/** A drift check's changes. */
function DriftView({
	changes,
	jobHref,
	onReplan,
}: {
	changes: DriftChanges;
	jobHref: (id: string) => string;
	onReplan?: () => void;
}) {
	const t = useTranslations("jobs.pane.changes");
	const [dismissedOpen, setDismissedOpen] = useState(false);
	const baseline = changes.baseline;
	const baselineLink = baseline ? () => <JobLink id={baseline.id} href={jobHref(baseline.id)} /> : () => null;
	const owned = changes.dismissed.filter((d) => d.reason === "kubernetes_owned").length;
	return (
		<>
			<p className="text-ui-md text-text-primary">
				{changes.drifted.length === 0
					? baseline
						? t.rich("driftNoneLede", { deploy: baselineLink })
						: t("driftNoneLedeNoBaseline")
					: baseline
						? t.rich("driftLede", { count: changes.drifted.length, deploy: baselineLink })
						: t("driftLedeNoBaseline", { count: changes.drifted.length })}
				{changes.drifted.length > 0 && <span className="text-text-secondary"> {t("driftOutside")}</span>}
			</p>
			{changes.drifted.length > 0 && (
				<>
					<div>
						<div className="mb-1.5 flex items-baseline gap-2 text-ui-sm font-medium text-text-primary">
							{t("drifted")}
							<span className="ml-auto text-ui-xs font-normal text-text-tertiary">{t("driftPathsOnly")}</span>
						</div>
						<ul className="divide-y rounded-md border">
							{changes.drifted.map((d) => (
								<li key={d.address} className="px-3 py-2" data-slot="job-drift-resource">
									<div className="flex items-center gap-2">
										<span className="size-1.5 shrink-0 rounded-full bg-foreground" aria-hidden />
										<span className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text-primary">{d.address}</span>
										<span className="shrink-0 text-ui-xs text-text-secondary">
											{d.kind === "deleted" ? t("driftDeleted") : t("driftChanged")}
										</span>
									</div>
									{d.kind === "deleted" ? (
										<p className="mt-1 pl-3.5 text-ui-xs text-text-tertiary">{t("driftDeletedNote")}</p>
									) : (
										d.attributes.length > 0 && (
											<ul className="mt-1 space-y-0.5 pl-3.5">
												{d.attributes.map((a) => (
													<li key={a} className="flex gap-3 text-ui-xs">
														<span className="font-mono text-text-secondary">{a}</span>
														<span className="text-text-tertiary">{t("driftDiffers")}</span>
													</li>
												))}
											</ul>
										)
									)}
								</li>
							))}
						</ul>
					</div>
					{onReplan && (
						<div className="flex items-center gap-3 rounded-md border px-3.5 py-3">
							<p className="flex-1 text-ui-sm">
								<span className="font-medium text-text-primary">{t("putBackTitle")}</span>{" "}
								<span className="text-text-secondary">{t("putBackBody")}</span>
							</p>
							<Button size="sm" variant="outline" onClick={onReplan}>
								<RotateCcw aria-hidden />
								{t("replan")}
							</Button>
						</div>
					)}
				</>
			)}
			{changes.dismissed.length > 0 && (
				<div className="rounded-md border">
					<button
						type="button"
						className="flex w-full items-center gap-2 px-3 py-2 text-left text-ui-sm text-text-secondary hover:bg-accent/30"
						aria-expanded={dismissedOpen}
						onClick={() => setDismissedOpen((v) => !v)}
					>
						{dismissedOpen ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
						{t("dismissed", { count: changes.dismissed.length })}
						{owned > 0 && <span className="text-text-tertiary">· {t("dismissedOwned", { count: owned })}</span>}
					</button>
					{dismissedOpen && (
						<ul className="divide-y border-t">
							{changes.dismissed.map((d) => (
								<li key={`${d.address}:${d.reason}`} className="flex items-start gap-2.5 px-3 py-2">
									<span
										className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", d.reason === "kubernetes_owned" ? "bg-foreground" : "bg-text-tertiary")}
										aria-hidden
									/>
									<div className="min-w-0">
										<div className="font-mono text-ui-xs text-text-primary">
											{d.address}
											{d.attributes.length > 0 && <span className="text-text-tertiary"> ({d.attributes.join(", ")})</span>}
										</div>
										<div className="text-ui-xs text-text-secondary">{t(`normalized.${d.reason}`)}</div>
									</div>
								</li>
							))}
						</ul>
					)}
				</div>
			)}
			{!changes.unmanagedKnown && <p className="text-ui-xs text-text-tertiary">{t("unmanagedNotChecked")}</p>}
		</>
	);
}
