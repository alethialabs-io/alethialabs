"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tool→widget registry: the single client-side SSOT mapping a read tool's name to
// how its output renders (body component), how big it lands on the bento grid, and its
// refresh policy. The transcript's ToolView and the grid's widget cards both consume
// this, so the two surfaces can never drift. Every Body re-validates the raw output
// with the same zod schema it was pinned with (cast-free) and renders nothing on a
// mismatch — the caller falls back to its generic treatment.

import { useTranslations } from "next-intl";
import { type ComponentType, useCallback } from "react";
import { z } from "zod";
import { formatMinutes, formatMoney, money, moneyFromMajor } from "@repo/format";
import type { Topic } from "@/lib/realtime/topics";
import type { Artifact, ArtifactTab } from "@/lib/stores/use-artifact-store";
import type { WidgetKind } from "@/types/jsonb.types";
import {
	ClustersTable,
	ConnectorsTable,
	JobsTable,
	ProjectsTable,
	RunnersTable,
} from "./bodies/tables";
import { KeyValueList } from "./bodies/blocks";

const str = z.string().nullish();

const projectsOut = z.object({
	projects: z.array(
		z.object({ id: z.string(), name: str, environment: str, region: str, status: str }),
	),
});
const jobsOut = z.object({
	jobs: z.array(
		z.object({ id: z.string(), type: str, project: str, provider: str, status: str }),
	),
});
const clustersOut = z.object({
	clusters: z.array(
		z.object({ id: z.string(), name: str, region: str, provider: str, status: str }),
	),
});
const connectorsOut = z.object({
	connectors: z.array(
		z.object({
			slug: z.string(),
			name: str,
			category: str,
			status: str,
			connected: z.boolean().nullish(),
		}),
	),
});
const runnersOut = z.object({
	runners: z.array(
		z.object({
			id: z.string(),
			name: str,
			operator: str,
			status: str,
			online: z.boolean().nullish(),
		}),
	),
});
// Anchor fields (always present on the tool's return) are REQUIRED so a foreign
// object never parses as a renderable summary.
const orgUsageOut = z.object({
	plan: z.string().nullable(),
	used_minutes: z.number().nullable(),
	included_minutes: z.number().nullish(),
	overage_minutes: z.number().nullish(),
	// The pair `get_org_usage` emits now (the org's billing currency), and the deprecated USD key
	// snapshots pinned before it hold.
	overage_cost_minor: z.number().nullish(),
	overage_currency: z.string().nullish(),
	overage_cost_usd: z.number().nullish(),
	running_jobs: z.number().nullish(),
	max_concurrent_jobs: z.number().nullish(),
});
const aiUsageOut = z.object({
	tier: z.string().nullable(),
	session_used: z.number().nullable(),
	session_budget: z.number().nullish(),
	weekly_used: z.number().nullish(),
	weekly_budget: z.number().nullish(),
	purchased_balance: z.number().nullish(),
});
const billingOut = z.object({
	plan: z.string().nullable(),
	status: z.string().nullable(),
	seats: z.number().nullish(),
	member_count: z.number().nullish(),
	// BOTH SHAPES PARSE, and both are `nullish` on purpose. `unit_amount` + `currency` is what
	// `get_billing_summary` emits now (#4176 part b); `unit_amount_usd` is what every widget
	// pinned before it emitted, and `thread_widgets.data` holds those snapshots forever. A schema
	// that required the new pair would fail to parse an old row, and `parses()` below is what
	// decides whether a widget renders at all — so the whole card would disappear rather than one
	// line of it. Neither field is an anchor, so neither can make a foreign object parse.
	unit_amount: z.number().nullish(),
	currency: z.string().nullish(),
	unit_amount_usd: z.number().nullish(),
	current_period_end: str,
});
const driftOut = z.object({
	status: z.string(),
	in_sync: z.boolean().nullish(),
	drifted: z.number().nullish(),
	scanned_at: str,
});

/** Props every widget body receives: the raw tool output snapshot + panel opener. */
export interface WidgetBodyProps {
	output: unknown;
	/** Optional artifact-panel click-through (transcript passes it; grid may omit). */
	openArtifact?: (artifact: Artifact, tab: ArtifactTab) => void;
}

/** One registry entry: how a tool's result renders + lands on the grid. */
export interface WidgetDef {
	kind: WidgetKind;
	/** Default footprint on the 5-column grid. */
	defaultSize: { colspan: number; rowspan: number };
	/** Default widget title (the marker/card caption). */
	title: string;
	/** Pin-time validation: does this output parse into something renderable? */
	parses: (output: unknown) => boolean;
	/** How many rows a parsed tabular output holds, for the marker line ("7 rows"); undefined for none. */
	rowCount: (output: unknown) => number | undefined;
	Body: ComponentType<WidgetBodyProps>;
	liveByDefault: boolean;
	/**
	 * The change-stream topic whose hint re-runs a LIVE widget's source tool
	 * (`live-refresh.ts`, ADR 0005 §7 Q3). `null` = nothing on the stream announces this
	 * data, so the widget refreshes only when someone presses its refresh button. There is
	 * no timer: a topic with no producer yet goes live the day its lane adds the trigger.
	 */
	topic: Topic | null;
	/**
	 * The floor between two HINT-driven re-runs of this widget, in ms. A re-run executes the tool and
	 * writes a snapshot row, and a busy org can send a jobs hint about once a second, so a hint inside
	 * the window schedules one trailing re-run at its end instead (the last change is never lost). The
	 * values are the old poll cadences, so a hint can never cost more than the timer it replaced. The
	 * refresh button ignores it.
	 */
	minRefreshMs: number;
}

/**
 * A billed amount from a `*_usd` wire field, or an em dash when the widget has none.
 *
 * Those fields are MAJOR units — dollars — and `formatMoney` takes minor on purpose, so the
 * conversion is spelled out once here rather than guessed at each caller. `moneyFromMajor` asks
 * the charge divisor rather than assuming 100; for USD that is 100 either way, and the point is
 * that the assumption is not re-typed at a fourth site.
 *
 * WHAT THIS IS STILL FOR, after #4176 part (b) gave the billing widget a currency and the ruling of
 * 2026-12-29 gave the usage widget one: billing and usage snapshots pinned BEFORE the pairs existed,
 * which hold only the old `_usd` keys. Reading those as USD is not a guess: it is what the tool
 * recorded them as.
 */
function usd(v: number | null | undefined): string {
	return typeof v === "number" ? formatMoney(moneyFromMajor(v, "USD")) : "—";
}

/**
 * The billing widget's per-seat amount: the currency-carrying pair when the snapshot has one,
 * the deprecated USD-only field when it does not.
 *
 * The preference order is the migration, and it runs in this direction because a snapshot that
 * has `unit_amount` was produced by the tool that also emits `currency` — so the pair is always
 * complete when it is present, and the fallback is only ever reached by a row recorded before
 * either field existed.
 */
function seatAmount(b: { unit_amount?: number | null; currency?: string | null; unit_amount_usd?: number | null }): string {
	if (typeof b.unit_amount === "number" && typeof b.currency === "string") {
		return formatMoney(money(b.unit_amount, b.currency));
	}
	return usd(b.unit_amount_usd);
}

/** Projects list body. */
function ProjectsBody({ output, openArtifact }: WidgetBodyProps) {
	const p = projectsOut.safeParse(output);
	if (!p.success) return null;
	return (
		<ProjectsTable
			rows={p.data.projects}
			onRowClick={
				openArtifact ? (id) => openArtifact({ projectId: id }, "config") : undefined
			}
		/>
	);
}

/** Jobs list body. */
function JobsBody({ output, openArtifact }: WidgetBodyProps) {
	const p = jobsOut.safeParse(output);
	if (!p.success) return null;
	return (
		<JobsTable
			rows={p.data.jobs}
			onRowClick={openArtifact ? (id) => openArtifact({ jobId: id }, "logs") : undefined}
		/>
	);
}

/** Clusters list body. */
function ClustersBody({ output }: WidgetBodyProps) {
	const p = clustersOut.safeParse(output);
	return p.success ? <ClustersTable rows={p.data.clusters} /> : null;
}

/** Connectors list body. */
function ConnectorsBody({ output }: WidgetBodyProps) {
	const p = connectorsOut.safeParse(output);
	return p.success ? <ConnectorsTable rows={p.data.connectors} /> : null;
}

/** Runners list body. */
function RunnersBody({ output }: WidgetBodyProps) {
	const p = runnersOut.safeParse(output);
	return p.success ? <RunnersTable rows={p.data.runners} /> : null;
}

/** Runner-minutes usage body (key/value). */
function OrgUsageBody({ output }: WidgetBodyProps) {
	const p = orgUsageOut.safeParse(output);
	if (!p.success) return null;
	const u = p.data;
	return <OrgUsageRows u={u} />;
}

/** The runner-usage rows, in the interface language. */
function OrgUsageRows({ u }: { u: z.infer<typeof orgUsageOut> }) {
	const t = useTranslations("agent.widgets.kv");
	return (
		<KeyValueList
			rows={[
				{ label: t("plan"), value: u.plan ?? "—" },
				{
					label: t("runnerMinutes"),
					// `read.ts` hands this back as a raw float, so the widget used to print
					// `0.4166666666 / 200` where the org overview printed `0.943 / 200 min` —
					// the same quantity, three renderings. BOTH sides go through the one
					// formatter: a fractional minute is noise, and `0 min` (nothing has run)
					// has to stay distinguishable from `<1 min` (something did).
					value: `${formatMinutes(u.used_minutes ?? 0)} / ${formatMinutes(u.included_minutes ?? 0)}`,
				},
				{
					label: t("overage"),
					value:
						typeof u.overage_cost_minor === "number" && typeof u.overage_currency === "string"
							? formatMoney(money(u.overage_cost_minor, u.overage_currency))
							: usd(u.overage_cost_usd),
				},
				{
					label: t("jobs"),
					value: t("jobsValue", { running: u.running_jobs ?? 0, max: u.max_concurrent_jobs ?? "—" }),
				},
			]}
		/>
	);
}

/** AI-usage body (key/value). */
function AiUsageBody({ output }: WidgetBodyProps) {
	const p = aiUsageOut.safeParse(output);
	if (!p.success) return null;
	const a = p.data;
	return <AiUsageRows a={a} />;
}

/** The AI-usage rows, in the interface language. */
function AiUsageRows({ a }: { a: z.infer<typeof aiUsageOut> }) {
	const t = useTranslations("agent.widgets.kv");
	return (
		<KeyValueList
			rows={[
				{ label: t("tier"), value: a.tier ?? "—" },
				{ label: t("session"), value: `${a.session_used ?? 0} / ${a.session_budget ?? 0}` },
				{ label: t("week"), value: `${a.weekly_used ?? 0} / ${a.weekly_budget ?? 0}` },
				{ label: t("credits"), value: `${a.purchased_balance ?? 0}` },
			]}
		/>
	);
}

/** Billing summary body (key/value). */
function BillingBody({ output }: WidgetBodyProps) {
	const p = billingOut.safeParse(output);
	if (!p.success) return null;
	const b = p.data;
	return <BillingRows b={b} />;
}

/** The billing rows, in the interface language. */
function BillingRows({ b }: { b: z.infer<typeof billingOut> }) {
	const t = useTranslations("agent.widgets.kv");
	return (
		<KeyValueList
			rows={[
				{ label: t("plan"), value: b.plan ?? "—" },
				{ label: t("status"), value: b.status ?? "—" },
				{ label: t("seats"), value: `${b.member_count ?? 0} / ${b.seats ?? 0}` },
				{ label: t("perSeat"), value: seatAmount(b) },
			]}
		/>
	);
}

/** Drift posture body (key/value). */
function DriftBody({ output }: WidgetBodyProps) {
	const p = driftOut.safeParse(output);
	if (!p.success) return null;
	const d = p.data;
	return <DriftRows d={d} />;
}

/** The drift-posture rows, in the interface language. */
function DriftRows({ d }: { d: z.infer<typeof driftOut> }) {
	const t = useTranslations("agent.widgets.kv");
	return (
		<KeyValueList
			rows={[
				{
					label: t("posture"),
					value: d.in_sync === true ? t("inSync") : d.in_sync === false ? t("drifted") : (d.status ?? "—"),
				},
				{ label: t("driftedResources"), value: `${d.drifted ?? 0}` },
				{ label: t("scanned"), value: d.scanned_at ?? "—" },
			]}
		/>
	);
}

/**
 * The registry, keyed by tool name (no `tool-` prefix). Tabular reads land 3×2;
 * summaries land 2×2 key/value cards. `get_org_usage` counts runner minutes and jobs in
 * flight, and drift posture is written by a job, so both ride the `jobs` topic.
 */
export const WIDGET_REGISTRY: Record<string, WidgetDef> = {
	list_projects: {
		kind: "table",
		defaultSize: { colspan: 3, rowspan: 2 },
		title: "Projects",
		parses: (o) => projectsOut.safeParse(o).success,
		rowCount: (o) => {
			const p = projectsOut.safeParse(o);
			return p.success ? p.data.projects.length : undefined;
		},
		Body: ProjectsBody,
		liveByDefault: false,
		topic: "projects",
		minRefreshMs: 60_000,
	},
	list_jobs: {
		kind: "table",
		defaultSize: { colspan: 3, rowspan: 2 },
		title: "Jobs",
		parses: (o) => jobsOut.safeParse(o).success,
		rowCount: (o) => {
			const p = jobsOut.safeParse(o);
			return p.success ? p.data.jobs.length : undefined;
		},
		Body: JobsBody,
		liveByDefault: true,
		topic: "jobs",
		minRefreshMs: 15_000,
	},
	list_clusters: {
		kind: "table",
		defaultSize: { colspan: 3, rowspan: 2 },
		title: "Clusters",
		parses: (o) => clustersOut.safeParse(o).success,
		rowCount: (o) => {
			const p = clustersOut.safeParse(o);
			return p.success ? p.data.clusters.length : undefined;
		},
		Body: ClustersBody,
		liveByDefault: true,
		topic: "clusters",
		minRefreshMs: 60_000,
	},
	list_connectors: {
		kind: "table",
		defaultSize: { colspan: 3, rowspan: 2 },
		title: "Connectors",
		parses: (o) => connectorsOut.safeParse(o).success,
		rowCount: (o) => {
			const p = connectorsOut.safeParse(o);
			return p.success ? p.data.connectors.length : undefined;
		},
		Body: ConnectorsBody,
		liveByDefault: true,
		topic: null,
		minRefreshMs: 60_000,
	},
	list_runners: {
		kind: "table",
		defaultSize: { colspan: 3, rowspan: 2 },
		title: "Runners",
		parses: (o) => runnersOut.safeParse(o).success,
		rowCount: (o) => {
			const p = runnersOut.safeParse(o);
			return p.success ? p.data.runners.length : undefined;
		},
		Body: RunnersBody,
		liveByDefault: true,
		topic: "runners",
		minRefreshMs: 60_000,
	},
	get_org_usage: {
		kind: "keyvalue",
		defaultSize: { colspan: 2, rowspan: 2 },
		title: "Runner usage",
		parses: (o) => orgUsageOut.safeParse(o).success,
		rowCount: () => undefined,
		Body: OrgUsageBody,
		liveByDefault: true,
		topic: "jobs",
		minRefreshMs: 300_000,
	},
	get_ai_usage: {
		kind: "keyvalue",
		defaultSize: { colspan: 2, rowspan: 2 },
		title: "AI usage",
		parses: (o) => aiUsageOut.safeParse(o).success,
		rowCount: () => undefined,
		Body: AiUsageBody,
		liveByDefault: true,
		topic: "usage",
		minRefreshMs: 300_000,
	},
	get_billing_summary: {
		kind: "keyvalue",
		defaultSize: { colspan: 2, rowspan: 2 },
		title: "Billing",
		parses: (o) => billingOut.safeParse(o).success,
		rowCount: () => undefined,
		Body: BillingBody,
		liveByDefault: false,
		topic: "billing",
		minRefreshMs: 60_000,
	},
	get_drift_posture: {
		kind: "keyvalue",
		defaultSize: { colspan: 2, rowspan: 2 },
		title: "Drift posture",
		parses: (o) => driftOut.safeParse(o).success,
		rowCount: () => undefined,
		Body: DriftBody,
		liveByDefault: true,
		topic: "jobs",
		minRefreshMs: 300_000,
	},
};

/** The tools whose default widget title has a translation, under `agent.widgets.title.<tool>`. */
const TITLED_TOOLS = [
	"list_projects",
	"list_jobs",
	"list_clusters",
	"list_connectors",
	"list_runners",
	"get_org_usage",
	"get_ai_usage",
	"get_billing_summary",
	"get_drift_posture",
] as const;

/**
 * A function giving a tool's default widget title in the interface language (the pinned widget
 * keeps it as its name), or `fallback` for a tool with none.
 */
export function useWidgetTitle(): (toolName: string, fallback: string) => string {
	const t = useTranslations("agent.widgets.title");
	return useCallback(
		(toolName: string, fallback: string) => {
			const tool = TITLED_TOOLS.find((name) => name === toolName);
			return tool === undefined ? fallback : t(tool);
		},
		[t],
	);
}

/** The registry entry for a UIMessage tool part type (`tool-list_jobs` → entry). */
export function widgetDefForPartType(partType: string): WidgetDef | undefined {
	if (!partType.startsWith("tool-")) return undefined;
	return WIDGET_REGISTRY[partType.slice("tool-".length)];
}

/** Default footprint for an exploded dashboard block, by block kind. */
export function blockDefaultSize(kind: string): { colspan: number; rowspan: number } {
	if (kind === "stat") return { colspan: 1, rowspan: 1 };
	if (kind === "line") return { colspan: 2, rowspan: 1 };
	return { colspan: 2, rowspan: 2 };
}
