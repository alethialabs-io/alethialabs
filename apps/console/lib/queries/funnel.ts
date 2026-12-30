// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Postgres-derived sign-up funnel (REL-L12, #6913).
//
// WHY THIS EXISTS. Product analytics is consent-gated in the browser and `captureServer` is a
// deliberate no-op (lib/analytics/server.ts), so a funnel built from analytics events counts only
// the people who accepted analytics — an unknown fraction of them. Launch-day conversion read that
// way is a number about consent, not about conversion. This funnel is computed from the service's
// own tables instead, so it counts everyone, and nothing leaves the service: no third party is
// involved and `captureServer` stays a no-op.
//
// COUNTS ONLY. The query aggregates in SQL and selects nothing but a stage, a cloud, a day and a
// count. No user, organization, project or job identifier is selected, so none can reach the
// report; `funnelReportSchema` is strict, so a field added to the shape later fails the parse
// rather than riding through, and tests/lib/queries/funnel.test.ts asserts the whole result
// carries no identifier.
//
// WHAT A STAGE COUNTS. Each stage counts the moment a subject reached it FOR THE FIRST TIME, in the
// UTC day it happened. For the per-cloud stages the subject is the (organization, cloud) pair, so an
// organization that connects AWS on Monday and GCP on Friday counts once in each cloud's column. The
// organization is `coalesce(org_id, user_id)`: community rows carry org_id = user_id via trigger,
// and the fallback covers a row written before that trigger existed. A later stage is therefore not
// a subset of an earlier one on the same day — it is the day each step happened, which is what a
// launch-day read needs ("how many people got to a first deploy today").
//
//   signed_up             a `user` row was created
//   organization_created  an `organization` row was created
//   first_scan_or_design  the first of an organization's repository scans (an ANALYZE_REPO job,
//                         dated when it was requested), design proposals or projects (a project is
//                         the design the canvas holds), whichever came first; no cloud
//   first_plan            the first PLAN job of an (org, cloud) that finished SUCCESS, dated by
//                         completed_at; the cloud is the job's denormalized provider
//   cloud_connected       the first cloud identity of an (org, cloud) that ever verified
//                         (status connected / degraded / disconnected — `disconnected` means it WAS
//                         connected). Dated by the identity's created_at: there is no verified-at
//                         column, and adding one is a migration this unit does not own.
//   project_created       the first project of an (org, cloud); the cloud is the project's cloud
//                         identity's provider, NULL when the project has none (yet)
//   first_deploy          the first DEPLOY job of an (org, cloud) that finished SUCCESS, dated by
//                         completed_at; the cloud is the job's denormalized provider
//   subscribed            the first paid invoice of an organization, dated by paid_at. The invoice
//                         table does not separate the plan subscription from a paid AI tier, so
//                         this is "first money", not "first Pro seat"; an off-Stripe Enterprise org
//                         onboarded through the operator plane has no invoice and is not counted.
//
// OUTSIDE ORGANIZATIONS ONLY, BY DEFAULT (go-to-market beta, 2027). With five outside testers, a
// funnel that also counts every staff, QA and e2e run says nothing about them. So, unless the caller
// passes `includeInternal`, the SQL itself leaves out — before anything is counted — every:
//
//   internal user          an address on PLATFORM_ADMIN_EMAILS or SUPPORT_STAFF_EMAILS (the staff
//                          allowlists), on the company's own domain, or a test address by the rule
//                          release emails already use (a reserved or documentation domain, or a
//                          `+e2e`-style tag: lib/release-emails/eligibility.ts); and any member of
//                          a test organization
//   internal subject       a test organization (a `test_organization` row, the staff switch of
//                          #7985), an organization an internal user owns, and an internal user's
//                          own community scope (org_id = user_id)
//
// The rule reads emails inside Postgres; none is selected, so the report still carries none.
//
// MEDIANS. For the people who signed up inside the window (outside ones, by default), the median
// minutes from sign-up to their own first successful PLAN and to their own first successful DEPLOY
// (`jobs.user_id`: the person who asked for it, through the console, the CLI or an agent's token),
// with how many of them got there. A person with no such job yet is not in the median, and `reached`
// says how many are.

import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { getServiceDb } from "@/lib/db";
import { cloudProvider } from "@/lib/db/schema/enums";
import { RESERVED_DOMAINS, RESERVED_TLDS, TEST_TAG } from "@/lib/release-emails/eligibility";
import { platformAdminAllowlist } from "@/lib/test-org/platform-admin";

type ServiceDb = ReturnType<typeof getServiceDb>;

/** The funnel's stages, in funnel order. */
export const FUNNEL_STAGES = [
	"signed_up",
	"organization_created",
	"first_scan_or_design",
	"first_plan",
	"cloud_connected",
	"project_created",
	"first_deploy",
	"subscribed",
] as const;

/** One funnel stage. */
export type FunnelStage = (typeof FUNNEL_STAGES)[number];

/** The widest window the report answers, in days. */
export const FUNNEL_MAX_DAYS = 90;

/** The window the report answers when the caller names none, in days. */
export const FUNNEL_DEFAULT_DAYS = 30;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const stage = z.enum(FUNNEL_STAGES);
/** NULL = the stage has no cloud (sign-up, organization, subscription) or the row named none. */
const cloud = z.enum(cloudProvider.enumValues).nullable();
const count = z.number().int().nonnegative();

/** One aggregate row as Postgres returns it; extra columns are stripped, never passed on. */
const funnelRowSchema = z.object({
	stage,
	cloud,
	day,
	count: z.coerce.number().int().nonnegative(),
});

/**
 * The report's shape — strict at every level, so it can hold nothing but days, stages, clouds and
 * counts. A field added here is a decision a reviewer sees; a field added anywhere else fails the
 * parse.
 */
export const funnelReportSchema = z
	.object({
		/** First day in the window (inclusive), UTC. */
		from: day,
		/** Last day in the window (inclusive), UTC. */
		to: day,
		/** Every day in the window, oldest first — the caller does not have to fill gaps. */
		days: z.array(day),
		/** Stage × cloud × day counts; only non-zero cells are listed. */
		cells: z.array(z.object({ day, stage, cloud, count }).strict()),
		/** Stage × cloud counts over the whole window. */
		totals: z.array(z.object({ stage, cloud, count }).strict()),
	})
	.strict();

/** Which organizations a report counts: outside ones only (the default), or every one. */
export const FUNNEL_SCOPES = ["outside", "all"] as const;

/** One median duration over the people who signed up in the window. */
const medianSchema = z
	.object({
		/** Median minutes, one decimal; null when nobody has got there yet. */
		minutes: z.number().nonnegative().nullable(),
		/** How many of the window's sign-ups got there (the median's sample size). */
		reached: count,
	})
	.strict();

/** The two medians as Postgres returns them, in one row. */
const mediansRowSchema = z.object({
	plan_minutes: z.coerce.number().nonnegative().nullable(),
	plan_reached: z.coerce.number().int().nonnegative(),
	apply_minutes: z.coerce.number().nonnegative().nullable(),
	apply_reached: z.coerce.number().int().nonnegative(),
});

/** The full report: the funnel's counts plus the scope and the medians. */
export const funnelReportV2Schema = funnelReportSchema
	.extend({
		/** `outside`: internal and test organizations left out; `all`: every organization. */
		scope: z.enum(FUNNEL_SCOPES),
		medians: z
			.object({
				/** Sign-up to the person's first successful plan (beta acceptance A3). */
				firstPlan: medianSchema,
				/** Sign-up to the person's first successful apply. */
				firstApply: medianSchema,
			})
			.strict(),
	})
	.strict();

/** The full report: aggregate counts and medians only. */
export type FunnelReportV2 = z.infer<typeof funnelReportV2Schema>;

/** The funnel report: aggregate counts only. */
export type FunnelReport = z.infer<typeof funnelReportSchema>;

/** One stage × cloud × day count. */
export type FunnelCell = FunnelReport["cells"][number];

/**
 * Binds a Date as a timestamptz parameter. drizzle's raw `sql` template does not serialize a JS
 * Date through the postgres-js driver, so the ISO string goes over the wire with an explicit cast
 * (the same helper as lib/queries/runner-usage.ts).
 */
const ts = (d: Date): SQL => sql`${d.toISOString()}::timestamptz`;

/** Formats a Date as its UTC calendar day, `YYYY-MM-DD`. */
function utcDay(d: Date): string {
	return d.toISOString().slice(0, 10);
}

/** The UTC midnight that starts the day `d` falls in. */
function startOfUtcDay(d: Date): Date {
	return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

const DAY_MS = 86_400_000;

/**
 * The window a report covers: the last `days` UTC days ending with (and including) the day `now`
 * falls in, as a half-open `[start, end)` instant range plus the inclusive day list. `days` is
 * clamped to 1..{@link FUNNEL_MAX_DAYS}; a non-integer is floored.
 */
export function funnelWindow(
	now: Date,
	days: number,
): { start: Date; end: Date; days: string[] } {
	const requested = Number.isFinite(days) ? Math.floor(days) : FUNNEL_DEFAULT_DAYS;
	const n = Math.min(FUNNEL_MAX_DAYS, Math.max(1, requested));
	const end = new Date(startOfUtcDay(now).getTime() + DAY_MS);
	const start = new Date(end.getTime() - n * DAY_MS);
	const list: string[] = [];
	for (let t = start.getTime(); t < end.getTime(); t += DAY_MS) list.push(utcDay(new Date(t)));
	return { start, end, days: list };
}

/** The company's own email domain: an address on it is staff, never an outside user. */
const COMPANY_EMAIL_DOMAIN = "alethialabs.io";

/** Escapes a literal for use inside a Postgres regular expression. */
function reLiteral(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The inputs of the internal-user rule, bound as parameters (never spliced into the SQL). */
export interface InternalRule {
	/** Lowercased staff addresses, comma-joined. */
	staffEmails: string;
	/** Matches a domain that is the company's, a placeholder, or under a reserved TLD. */
	domainPattern: string;
	/** Matches a local part carrying a test tag. */
	localPattern: string;
}

/**
 * The internal-user rule from the environment: both staff allowlists (`PLATFORM_ADMIN_EMAILS`,
 * `SUPPORT_STAFF_EMAILS`), the company domain, and the release-email test-address rule.
 */
export function internalRule(env: Readonly<Record<string, string | undefined>> = process.env): InternalRule {
	const support = (env.SUPPORT_STAFF_EMAILS ?? "")
		.split(",")
		.map((e) => e.trim().toLowerCase())
		.filter(Boolean);
	const staff = [...new Set([...platformAdminAllowlist(env), ...support])];
	const domains = [COMPANY_EMAIL_DOMAIN, ...RESERVED_DOMAINS].map(reLiteral).join("|");
	const tlds = [...RESERVED_TLDS].map(reLiteral).join("|");
	return {
		staffEmails: staff.join(","),
		domainPattern: `(^|\\.)(${domains})$|\\.(${tlds})$`,
		localPattern: TEST_TAG.source,
	};
}

/**
 * The CTEs naming who is internal: `internal_users` (by address, or by membership of a test
 * organization) and `internal_subjects` (test organizations, organizations an internal user owns,
 * and internal users' own community scopes). Each ends in a `,` so the next CTE can follow.
 */
function internalCtes(rule: InternalRule): SQL {
	return sql`
		internal_users as (
			select u.id
			from public."user" u
			where lower(u.email) = any(string_to_array(${rule.staffEmails}, ','))
				or lower(substring(u.email from '@([^@]*)$')) ~ ${rule.domainPattern}
				or substring(u.email from '^(.*)@[^@]*$') ~* ${rule.localPattern}
			union
			select m.user_id
			from public.member m
			join public.test_organization t on t.organization_id = m.organization_id
		),
		internal_subjects as (
			select t.organization_id as id from public.test_organization t
			union
			select m.organization_id
			from public.member m
			join internal_users iu on iu.id = m.user_id
			where m.role = 'owner'
			union
			select iu.id from internal_users iu
		),`;
}

/** `and <subject> is not internal`, or nothing when internal organizations are counted too. */
function outsideSubject(subject: SQL, includeInternal: boolean): SQL {
	if (includeInternal) return sql``;
	return sql`and not exists (select 1 from internal_subjects xs where xs.id = ${subject})`;
}

/** `and <user> is not internal`, or nothing when internal users are counted too. */
function outsideUser(userId: SQL, includeInternal: boolean): SQL {
	if (includeInternal) return sql``;
	return sql`and not exists (select 1 from internal_users xu where xu.id = ${userId})`;
}

/** The statement's prelude: the internal CTEs when they are used, `with` either way. */
function prelude(rule: InternalRule, includeInternal: boolean): SQL {
	return includeInternal ? sql`with` : sql`with ${internalCtes(rule)}`;
}

/**
 * The one aggregate query. Each CTE yields `(stage, cloud, at)` — one row per first-time event,
 * never an identifier — and the outer select buckets them by UTC day inside `[start, end)`. The
 * per-subject `min()` runs over all time, so an organization that connected a cloud last month and
 * another identity of the same cloud today is counted last month, not today. Internal subjects are
 * left out inside each CTE, before the `min()`, unless `includeInternal`.
 */
function funnelSql(start: Date, end: Date, rule: InternalRule, includeInternal: boolean): SQL {
	const all = includeInternal;
	return sql`
		${prelude(rule, all)}
		events as (
			select 'signed_up'::text as stage, null::text as cloud, u.created_at as at
			from public."user" u
			where u.created_at >= ${ts(start)} and u.created_at < ${ts(end)}
				${outsideUser(sql`u.id`, all)}

			union all
			select 'organization_created', null, o.created_at
			from public.organization o
			where o.created_at >= ${ts(start)} and o.created_at < ${ts(end)}
				${outsideSubject(sql`o.id`, all)}

			union all
			select 'first_scan_or_design', null, min(d.at)
			from (
				select coalesce(j.org_id, j.user_id) as subject, j.created_at as at
				from public.jobs j
				where j.job_type = 'ANALYZE_REPO'
				union all
				select dp.org_id, dp.created_at from public.design_proposals dp
				union all
				select coalesce(p.org_id, p.user_id), p.created_at from public.projects p
			) d
			where true ${outsideSubject(sql`d.subject`, all)}
			group by d.subject

			union all
			select 'first_plan', j.provider::text, min(j.completed_at)
			from public.jobs j
			where j.job_type = 'PLAN' and j.status = 'SUCCESS' and j.completed_at is not null
				${outsideSubject(sql`coalesce(j.org_id, j.user_id)`, all)}
			group by coalesce(j.org_id, j.user_id), j.provider

			union all
			select 'cloud_connected', ci.provider::text, min(ci.created_at)
			from public.cloud_identities ci
			where ci.status in ('connected', 'degraded', 'disconnected')
				${outsideSubject(sql`coalesce(ci.org_id, ci.user_id)`, all)}
			group by coalesce(ci.org_id, ci.user_id), ci.provider

			union all
			select 'project_created', ci.provider::text, min(p.created_at)
			from public.projects p
			left join public.cloud_identities ci on ci.id = p.cloud_identity_id
			where true ${outsideSubject(sql`coalesce(p.org_id, p.user_id)`, all)}
			group by coalesce(p.org_id, p.user_id), ci.provider

			union all
			select 'first_deploy', j.provider::text, min(j.completed_at)
			from public.jobs j
			where j.job_type = 'DEPLOY' and j.status = 'SUCCESS' and j.completed_at is not null
				${outsideSubject(sql`coalesce(j.org_id, j.user_id)`, all)}
			group by coalesce(j.org_id, j.user_id), j.provider

			union all
			select 'subscribed', null, min(i.paid_at)
			from public.invoice i
			where i.paid_at is not null
				${outsideSubject(sql`i.organization_id`, all)}
			group by i.organization_id
		)
		select
			e.stage,
			e.cloud,
			to_char(e.at at time zone 'UTC', 'YYYY-MM-DD') as day,
			count(*)::int as count
		from events e
		where e.at >= ${ts(start)} and e.at < ${ts(end)}
		group by 1, 2, 3
		order by 3, 1, 2
	`;
}

/**
 * The medians statement: for each person who signed up in `[start, end)` (outside ones unless
 * `includeInternal`), the minutes to their own first successful PLAN and DEPLOY, and the median of
 * each over the people who got there. One row, counts and medians only.
 */
function mediansSql(start: Date, end: Date, rule: InternalRule, includeInternal: boolean): SQL {
	return sql`
		${prelude(rule, includeInternal)}
		cohort as (
			select
				u.id,
				u.created_at,
				(select min(j.completed_at) from public.jobs j
					where j.user_id = u.id and j.job_type = 'PLAN' and j.status = 'SUCCESS'
						and j.completed_at >= u.created_at) as first_plan_at,
				(select min(j.completed_at) from public.jobs j
					where j.user_id = u.id and j.job_type = 'DEPLOY' and j.status = 'SUCCESS'
						and j.completed_at >= u.created_at) as first_apply_at
			from public."user" u
			where u.created_at >= ${ts(start)} and u.created_at < ${ts(end)}
				${outsideUser(sql`u.id`, includeInternal)}
		)
		select
			round((percentile_cont(0.5) within group (
				order by extract(epoch from (c.first_plan_at - c.created_at)) / 60
			) filter (where c.first_plan_at is not null))::numeric, 1)::float8 as plan_minutes,
			count(c.first_plan_at)::int as plan_reached,
			round((percentile_cont(0.5) within group (
				order by extract(epoch from (c.first_apply_at - c.created_at)) / 60
			) filter (where c.first_apply_at is not null))::numeric, 1)::float8 as apply_minutes,
			count(c.first_apply_at)::int as apply_reached
		from cohort c
	`;
}

/**
 * Builds the report from aggregate rows: validates each row, drops anything outside the window's
 * days, and sums the per-window totals. Pure — the query's half is {@link queryFunnel}. Cells and
 * totals are ordered by day, then funnel stage, then cloud (NULL first), so the output is stable.
 */
export function shapeFunnel(rows: readonly unknown[], days: readonly string[]): FunnelReport {
	const inWindow = new Set(days);
	const stageOrder = new Map<string, number>(FUNNEL_STAGES.map((s, i) => [s, i]));
	type Keyed = { stage: FunnelStage; cloud: string | null };
	/** Funnel order first, then cloud with NULL (no cloud) ahead of every named one. */
	const byStageCloud = (a: Keyed, b: Keyed): number =>
		(stageOrder.get(a.stage) ?? 0) - (stageOrder.get(b.stage) ?? 0) ||
		(a.cloud ?? "").localeCompare(b.cloud ?? "");

	const cellMap = new Map<string, FunnelCell>();
	for (const raw of rows) {
		const r = funnelRowSchema.parse(raw);
		if (!inWindow.has(r.day) || r.count === 0) continue;
		const key = `${r.day}|${r.stage}|${r.cloud ?? ""}`;
		const prev = cellMap.get(key);
		cellMap.set(key, {
			day: r.day,
			stage: r.stage,
			cloud: r.cloud,
			count: (prev?.count ?? 0) + r.count,
		});
	}
	const cells = [...cellMap.values()].sort(
		(a, b) => a.day.localeCompare(b.day) || byStageCloud(a, b),
	);

	const totalMap = new Map<string, FunnelReport["totals"][number]>();
	for (const c of cells) {
		const key = `${c.stage}|${c.cloud ?? ""}`;
		const prev = totalMap.get(key);
		totalMap.set(key, { stage: c.stage, cloud: c.cloud, count: (prev?.count ?? 0) + c.count });
	}
	const totals = [...totalMap.values()].sort(byStageCloud);

	return funnelReportSchema.parse({
		from: days[0] ?? "",
		to: days[days.length - 1] ?? "",
		days: [...days],
		cells,
		totals,
	});
}

/**
 * Builds the medians half of the report from the medians statement's one row (none when the
 * window had no rows at all). Pure — validates, and a median with nobody reaching it is null.
 */
export function shapeMedians(rows: readonly unknown[]): FunnelReportV2["medians"] {
	const r = rows[0] === undefined ? null : mediansRowSchema.parse(rows[0]);
	/** A median with nobody behind it is null, whatever the driver returned for it. */
	const one = (minutes: number | null, reached: number) =>
		medianSchema.parse({ minutes: reached > 0 ? minutes : null, reached });
	return {
		firstPlan: one(r?.plan_minutes ?? null, r?.plan_reached ?? 0),
		firstApply: one(r?.apply_minutes ?? null, r?.apply_reached ?? 0),
	};
}

/** What {@link queryFunnel} is asked. */
export interface FunnelOptions {
	/** The instant the window ends on (its day included); now when omitted. */
	now?: Date;
	/** The window, in UTC days (default {@link FUNNEL_DEFAULT_DAYS}, at most {@link FUNNEL_MAX_DAYS}). */
	days?: number;
	/** Count internal and test organizations too. Off by default: the report is outside users only. */
	includeInternal?: boolean;
	/** The environment the staff allowlists are read from; `process.env` when omitted. */
	env?: Readonly<Record<string, string | undefined>>;
}

/**
 * The funnel over the last `days` UTC days, counting each stage per day and per cloud, plus the
 * sign-up → first plan and sign-up → first apply medians. Outside organizations only unless
 * `includeInternal`. Service path: it reads across every tenant, so it must only ever be reached
 * from a platform-internal caller (the staff app's `/funnel` page, through
 * `/api/internal/platform/funnel`).
 */
export async function queryFunnel(db: ServiceDb, opts: FunnelOptions = {}): Promise<FunnelReportV2> {
	const window = funnelWindow(opts.now ?? new Date(), opts.days ?? FUNNEL_DEFAULT_DAYS);
	const includeInternal = opts.includeInternal ?? false;
	const rule = internalRule(opts.env);
	const rows = await db.execute(funnelSql(window.start, window.end, rule, includeInternal));
	const medianRows = await db.execute(mediansSql(window.start, window.end, rule, includeInternal));
	return funnelReportV2Schema.parse({
		...shapeFunnel(rows, window.days),
		scope: includeInternal ? "all" : "outside",
		medians: shapeMedians(medianRows),
	});
}

/**
 * The report as the staff app's parser of 28 Nov reads it (alethialabs-io/web
 * apps/admin/app/funnel/report.ts): the six stages it knows, no scope, no medians. That parser is
 * strict and fails on a stage it does not list, so the route answers this shape until the caller
 * asks for `?format=v2`.
 */
export function legacyFunnelReport(report: FunnelReportV2): FunnelReport {
	const known = (s: FunnelStage) => s !== "first_scan_or_design" && s !== "first_plan";
	return funnelReportSchema.parse({
		from: report.from,
		to: report.to,
		days: report.days,
		cells: report.cells.filter((c) => known(c.stage)),
		totals: report.totals.filter((t) => known(t.stage)),
	});
}
