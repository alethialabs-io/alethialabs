// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import { z } from "zod";
import { getProjects } from "@/app/server/actions/projects";
import { type CatalogCategory, catalogFor } from "@/lib/alerts/catalog";
import { getPdp } from "@/lib/authz";
import { type PlanLapse, readPlanLapse } from "@/lib/gifts/lapse";
import { getEntitlements } from "@/lib/authz/entitlements";
import { authorize } from "@/lib/authz/guard";
import { ACTIONS, RESOURCES } from "@/lib/authz/registry";
import type { Actor } from "@/lib/authz/types";
import { isCredEncryptionConfigured } from "@/lib/crypto/secrets";
import { alertSeverity, provisionJobType } from "@/lib/db/schema/enums";
import {
	type AlertChannelsPage,
	type AlertChannelsQuery,
	type AlertDeliveriesPage,
	type AlertDeliveriesQuery,
	type AlertPoliciesPage,
	type AlertPoliciesQuery,
	queryAlertChannelsPage,
	queryAlertDeliveriesPage,
	queryAlertPoliciesPage,
} from "@/lib/queries/alerts-lists";
import { queryRuleStats, type RuleStats } from "@/lib/alerts/rule-stats";
import { type AlertDetail, type DeliveryDetail, queryAlertDetail, queryDeliveryDetail } from "@/lib/queries/alert-detail";
import { getServiceDb } from "@/lib/db";
import { type AlertsFeed, queryAlertsFeed } from "@/lib/queries/alerts-feed";
import {
	type AlertEnvironmentOption,
	type AlertsRouting,
	queryAlertEnvironments,
	queryAlertsRouting,
} from "@/lib/queries/alerts-routing";
import {
	type OpenAlertFacets,
	type OpenAlertRow,
	type OpenAlertsFilter,
	queryOpenAlertsPage,
} from "@/lib/queries/alerts-open";
import {
	KEYSET_DEFAULT_LIMIT,
	type KeysetListPage,
	type KeysetPageRequest,
	keysetPageInput,
} from "@/lib/queries/keyset";
import { query } from "@/lib/rpc/base";

/** Selectable values for the policy "conditions" (match) filters. */
export interface ConditionOptions {
	projects: { value: string; label: string }[];
	/** The org's environments, for a rule scoped to chosen environments. */
	environments: AlertEnvironmentOption[];
	jobTypes: string[];
	resourceTypes: string[];
	actions: string[];
}

/**
 * What the Alerts hub needs that is not a list row: the plan gate, the caller's capability, the
 * event catalog and the option lists of the policy editor. The three lists are their own reads
 * (`alerts.policies` / `alerts.channels` / `alerts.deliveries`); their pristine pages are also the
 * universes the panels select and cross-reference against.
 */
export interface AlertsSettings {
	/** Whether the org's plan unlocks the alerting surface at all (team+). */
	alerting: boolean;
	/** Whether PDP-sourced (authz.*) security events are unlocked (enterprise). */
	advancedAlerting: boolean;
	/**
	 * Whether the caller may create, edit and delete: `manage_alerts`, and not an org whose gifted
	 * plan ended (then the hub is view-only for everyone, the owner included).
	 */
	canManage: boolean;
	/**
	 * Whether the caller may acknowledge, snooze and resolve raised alerts: `respond_alerts` (SPEC D4,
	 * held by operators as well as admins), and not an org whose gifted plan ended.
	 */
	canRespond: boolean;
	/** Whether `canManage: false` is the lapsed gift's (`manageReason` says "Read-only on Hobby"). */
	readOnly?: boolean;
	/**
	 * The lapsed gift, when the org is below the plan gate because its gift ended (#8089): the hub
	 * then renders view-only with the owner's strip instead of the upsell. Null otherwise.
	 */
	lapse?: PlanLapse | null;
	encryptionConfigured: boolean;
	/** The curated event catalog (categories → events) for the policy editor. */
	categories: CatalogCategory[];
	/** Option lists for the policy "conditions" (match) filters; empty below the plan gate. */
	conditionOptions: ConditionOptions;
}

/**
 * Non-recording `manage_alerts` probe — surfaces caller capability to the client UI.
 *
 * `can()`, never `enforce()` (#5660): `enforce` records an `authz_activity_log` row for every
 * non-read allow AND every deny, so probing with it put a "managed alerts" row (or, for a
 * non-manager, a DENIAL row) in the org's audit trail on every hub load. This answer only shows or
 * hides controls; it authorizes nothing. Each mutation re-checks with the recording
 * `authorize("manage_alerts")`.
 */
async function canManageAlerts(actor: Actor): Promise<boolean> {
	const decision = await getPdp().can(actor, "manage_alerts", { type: "alert" });
	return decision.allowed;
}

/** Non-recording `respond_alerts` probe, for the same reason as {@link canManageAlerts}. */
async function canRespondToAlerts(actor: Actor): Promise<boolean> {
	const decision = await getPdp().can(actor, "respond_alerts", { type: "alert" });
	return decision.allowed;
}

/**
 * The hub's settings read (#6125). Moved here from the `getAlertsBootstrap` server action, minus
 * the channel/policy/delivery universes and the stats nobody rendered: those are list reads now.
 *
 * Every field answers for the ADDRESSED org (the actor the read router resolved). Below the plan
 * gate this is data (`alerting: false`), not a refusal, for the reason `overview.alerts` gives: the
 * route decides the gate on the server and renders the upsell without reading this at all, so a
 * typed refusal would only ever be met by a stale tab — and the empty option lists are all it
 * would carry.
 */
export async function readAlertsSettings(): Promise<AlertsSettings> {
	const actor = await authorize("view_alerts", { type: "alert" });
	const entitlements = getEntitlements(actor);
	// Below the plan gate, an org whose gift ended keeps its policies on view (#8089).
	const [allowed, responds, lapse] = await Promise.all([
		canManageAlerts(actor),
		canRespondToAlerts(actor),
		entitlements.alerting ? null : readPlanLapse(actor),
	]);
	const canManage = allowed && lapse === null;
	const canRespond = responds && lapse === null;
	const [projectList, environments] = entitlements.alerting
		? await Promise.all([getProjects().catch(() => []), queryAlertEnvironments(actor.orgId)])
		: [[], []];
	return {
		alerting: entitlements.alerting,
		advancedAlerting: entitlements.advancedAlerting,
		canManage,
		canRespond,
		readOnly: lapse !== null,
		lapse,
		encryptionConfigured: isCredEncryptionConfigured(),
		categories: catalogFor(actor.orgId),
		conditionOptions: {
			projects: projectList.map((p) => ({ value: p.id, label: p.project_name })),
			environments,
			jobTypes: entitlements.alerting ? [...provisionJobType.enumValues] : [],
			resourceTypes: entitlements.alerting ? [...RESOURCES, "role", "grant"] : [],
			actions: entitlements.alerting ? [...ACTIONS, "assign", "revoke"] : [],
		},
	};
}

/**
 * The org's alert channels for `q`: rows filtered SERVER-SIDE in SQL + type/status facet counts over
 * the org's UNFILTERED channels (lib/query/README.md, steps 5 + 6). Moved from `getAlertChannelsPage`.
 */
export async function readAlertChannelsPage(q: AlertChannelsQuery = {}): Promise<AlertChannelsPage> {
	const actor = await authorize("view_alerts", { type: "alert" });
	return queryAlertChannelsPage(actor.orgId, q);
}

/**
 * The org's alert policies for `q`: rows filtered SERVER-SIDE in SQL + status/kind/channel facet
 * counts over the org's UNFILTERED policies. Moved from `getAlertPoliciesPage`.
 */
export async function readAlertPoliciesPage(q: AlertPoliciesQuery = {}): Promise<AlertPoliciesPage> {
	const actor = await authorize("view_alerts", { type: "alert" });
	return queryAlertPoliciesPage(actor.orgId, q);
}

/**
 * One keyset page of the org's delivery ledger for `q`: filtered SERVER-SIDE in SQL, newest first,
 * strictly after `cursor` (lib/query/README.md → "Paging"), with status facet counts over the WHOLE
 * ledger on the first page. The paging fields are split off here, so the builder's query is the
 * filter alone. Moved from `getAlertDeliveriesPage`; the 50-row window it used to cut is gone (#7489).
 */
export async function readAlertDeliveriesPage(
	{ cursor, limit = KEYSET_DEFAULT_LIMIT, ...q }: AlertDeliveriesQuery & Partial<KeysetPageRequest> = {},
): Promise<AlertDeliveriesPage> {
	const actor = await authorize("view_alerts", { type: "alert" });
	return queryAlertDeliveriesPage(actor.orgId, q, { cursor, limit });
}

/** A free-text search term, as the filter bars send it (trimmed client-side; bounded here). */
const search = z.string().max(200).optional();
/** A multi-select facet's values (sorted and deduped client-side; bounded here). */
const values = z.array(z.string().max(120)).max(50).optional();

/**
 * The sidebar bell's alerts (the in-app destination, lib/queries/alerts-feed.ts): the latest open
 * alerts of the addressed org and how many are open. `view_alerts`, like every alerts read.
 */
export async function readAlertsFeed(): Promise<AlertsFeed> {
	const actor = await authorize("view_alerts", { type: "alert" });
	return queryAlertsFeed(actor.orgId);
}

/** One alert with its rule and messages (`?alert=`), org-scoped; null when the org has no such alert. */
export async function readAlertDetail(id: string): Promise<AlertDetail | null> {
	const actor = await authorize("view_alerts", { type: "alert" });
	return queryAlertDetail(actor.orgId, id);
}

/** One delivery (`?delivery=`), org-scoped; null when the org has no such delivery. */
export async function readDeliveryDetail(id: string): Promise<DeliveryDetail | null> {
	const actor = await authorize("view_alerts", { type: "alert" });
	return queryDeliveryDetail(actor.orgId, id);
}

/**
 * How much each rule of the addressed org sent (lib/alerts/rule-stats.ts): events and messages over
 * 7 days, today, and a 14-day daily series. A rule that sent nothing is absent. `view_alerts`.
 */
export async function readRuleStats(): Promise<RuleStats[]> {
	const actor = await authorize("view_alerts", { type: "alert" });
	return [...(await queryRuleStats(getServiceDb(), actor.orgId)).values()];
}

/**
 * One keyset page of the Alerts page's Open now list (lib/queries/alerts-open.ts): the unresolved
 * alerts, or the ones resolved in the last 7 days, with who was told. `view_alerts`.
 */
export async function readOpenAlertsPage({
	cursor,
	limit = KEYSET_DEFAULT_LIMIT,
	...filter
}: OpenAlertsFilter & Partial<KeysetPageRequest>): Promise<KeysetListPage<OpenAlertRow, OpenAlertFacets>> {
	const actor = await authorize("view_alerts", { type: "alert" });
	return queryOpenAlertsPage(actor.orgId, filter, { cursor, limit });
}

/**
 * The routing map's live facts (lib/queries/alerts-routing.ts): open alerts per signal and the
 * destinations failing right now. `view_alerts`.
 */
export async function readAlertsRouting(): Promise<AlertsRouting> {
	const actor = await authorize("view_alerts", { type: "alert" });
	return queryAlertsRouting(actor.orgId);
}

/**
 * The alerts domain's reads (ADR 0005 D1, #6125). Each list takes a NORMALIZED filter (Open now's
 * is `components/alerts/alerts-query.ts`; the Alerts page reads rules and destinations pristine, as
 * `{}`), so the key the route prefetches and the key the page asks for are the same object. Every read authorizes `view_alerts` on the ADDRESSED org and scopes its
 * SQL to that org — a reader without it is `FORBIDDEN` on the wire.
 */
export const alertsRouter = {
	settings: query.handler(() => readAlertsSettings()),
	policies: query
		.input(z.object({ search, status: values, kinds: values, channels: values }))
		.handler(({ input }) => readAlertPoliciesPage(input)),
	channels: query
		.input(z.object({ search, types: values, status: values }))
		.handler(({ input }) => readAlertChannelsPage(input)),
	deliveries: query
		.input(z.object({ search, status: values, channel: z.uuid().optional(), ...keysetPageInput() }))
		.handler(({ input }) => readAlertDeliveriesPage(input)),
	open: query
		.input(
			z.object({
				view: z.enum(["open", "resolved"]),
				search,
				severity: z.array(z.enum(alertSeverity.enumValues)).max(3).optional(),
				project: z.array(z.uuid()).max(50).optional(),
				signal: values,
				...keysetPageInput(),
			}),
		)
		.handler(({ input }) => readOpenAlertsPage(input)),
	feed: query.handler(() => readAlertsFeed()),
	ruleStats: query.handler(() => readRuleStats()),
	routing: query.handler(() => readAlertsRouting()),
	alert: query.input(z.object({ id: z.uuid() })).handler(({ input }) => readAlertDetail(input.id)),
	delivery: query.input(z.object({ id: z.uuid() })).handler(({ input }) => readDeliveryDetail(input.id)),
};
