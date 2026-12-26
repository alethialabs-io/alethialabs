// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Pure, client-safe filter/query plumbing for the Alerts hub — the console filter
// standard's "normalize" step (lib/query/README.md → "Server-side filters"). No React
// and no DB imports: types only, so this file is unit-testable on its own.
//
// The RESOLVE step is not here any more (#4890). It used to be — `filter*()` narrowed the
// bootstrap's universe in memory, because the three server-side siblings existed since #2899
// and nothing called them — and every filtered view of a panel therefore shared one cache
// entry. `alerts-filters.ts` now hands the normalized objects below to the `alerts.<list>` GET
// procedures as their input — which is also their query key — and the procedures resolve them in
// SQL, with the facet counts coming from each builder's own UNFILTERED pass.
//
// So what is left is exactly the normalize step and the vocabulary around it: the filter
// shapes, their defaults, the status/kind buckets a row falls in, and the human labels for
// those buckets. The labels stay client-side because they are what the USER calls a status,
// and alerts-status.ts reads the same maps for the same values.

import type {
	ChannelDTO,
	DeliveryDTO,
	PolicyDTO,
} from "@/app/server/actions/alerts";
import type { AlertDeliveryStatus, AlertSeverity } from "@/lib/db/schema/enums";
import {
	filterStateFromUrl,
	type ParamReader,
} from "@/lib/query/filter-url-codec";

// ── Facets ─────────────────────────────────────────────────────────────────────

/**
 * One facet option with its match count. Counts are always computed over the
 * UNFILTERED universe so options never vanish as you select them.
 */
export interface FacetCount {
	value: string;
	label: string;
	count: number;
}

/** Sorted, deduped copy of a selection — or undefined when empty. */
function normalizeList(values: string[]): string[] | undefined {
	if (values.length === 0) return undefined;
	return [...new Set(values)].sort();
}

// ── Channels ───────────────────────────────────────────────────────────────────

/** The three states a channel can be in, as a filterable dimension. */
export const CHANNEL_STATUS_VALUES = ["verified", "unverified", "paused"] as const;

export type ChannelStatusValue = (typeof CHANNEL_STATUS_VALUES)[number];

/** Human labels for the channel status facet. */
export const CHANNEL_STATUS_LABEL: Record<ChannelStatusValue, string> = {
	verified: "Verified",
	unverified: "Not verified",
	paused: "Paused",
};

/** Which status bucket a channel falls in — one row is in exactly one. */
export function channelStatusKey(channel: ChannelDTO): ChannelStatusValue {
	if (!channel.enabled) return "paused";
	return channel.is_verified ? "verified" : "unverified";
}

/** The Channels panel's filter state (the shape its zustand store holds).
 * A type alias (not an interface) so it satisfies the store/url-sync generics'
 * `Record` constraints via the implicit index signature. */
export type ChannelFilters = {
	search: string;
	types: string[];
	status: string[];
};

/** Pristine channel filters — the store's defaults and the Reset target. */
export const DEFAULT_CHANNEL_FILTERS: ChannelFilters = {
	search: "",
	types: [],
	status: [],
};

/**
 * The stable query object handed to `alerts.channels` as its input (and so its query key). Only
 * non-empty fields are present and arrays are sorted + deduped, so two equivalent
 * filter states always produce an identical key (no cache fragmentation).
 */
export interface NormalizedChannelsQuery {
	search?: string;
	types?: string[];
	status?: string[];
}

/** Normalize channel filter state into the stable query object. */
export function normalizeChannelsQuery(
	filters: ChannelFilters,
): NormalizedChannelsQuery {
	const query: NormalizedChannelsQuery = {};
	const search = filters.search.trim();
	if (search) query.search = search;
	const types = normalizeList(filters.types);
	if (types) query.types = types;
	const status = normalizeList(filters.status);
	if (status) query.status = status;
	return query;
}

// ── Policies ───────────────────────────────────────────────────────────────────

/** Whether a policy is currently watching its events. */
export const POLICY_STATUS_VALUES = ["enabled", "off"] as const;

export type PolicyStatusValue = (typeof POLICY_STATUS_VALUES)[number];

/** Human labels for the policy status facet. */
export const POLICY_STATUS_LABEL: Record<PolicyStatusValue, string> = {
	enabled: "Enabled",
	off: "Off",
};

/** PDP-sourced security policies vs everything else. */
export const POLICY_KIND_VALUES = ["security", "operational"] as const;

export type PolicyKindValue = (typeof POLICY_KIND_VALUES)[number];

/** Human labels for the policy kind facet. */
export const POLICY_KIND_LABEL: Record<PolicyKindValue, string> = {
	security: "Security",
	operational: "Operational",
};

/** Which status bucket a policy falls in. */
export function policyStatusKey(policy: PolicyDTO): PolicyStatusValue {
	return policy.enabled ? "enabled" : "off";
}

/** Which kind bucket a policy falls in. */
export function policyKindKey(policy: PolicyDTO): PolicyKindValue {
	return policy.is_security ? "security" : "operational";
}

/** The Policies panel's filter state (see ChannelFilters for the alias rationale). */
export type PolicyFilters = {
	search: string;
	status: string[];
	kinds: string[];
	channels: string[];
};

/** Pristine policy filters — the store's defaults and the Reset target. */
export const DEFAULT_POLICY_FILTERS: PolicyFilters = {
	search: "",
	status: [],
	kinds: [],
	channels: [],
};

/** The stable query object handed to `alerts.policies` as its input (and so its query key). */
export interface NormalizedPoliciesQuery {
	search?: string;
	status?: string[];
	kinds?: string[];
	channels?: string[];
}

/** Normalize policy filter state into the stable query object. */
export function normalizePoliciesQuery(
	filters: PolicyFilters,
): NormalizedPoliciesQuery {
	const query: NormalizedPoliciesQuery = {};
	const search = filters.search.trim();
	if (search) query.search = search;
	const status = normalizeList(filters.status);
	if (status) query.status = status;
	const kinds = normalizeList(filters.kinds);
	if (kinds) query.kinds = kinds;
	const channels = normalizeList(filters.channels);
	if (channels) query.channels = channels;
	return query;
}

// ── Activity (delivery ledger) ─────────────────────────────────────────────────

// The chip row's ORDER is no longer declared here. `lib/queries/alerts-lists.ts` orders the
// status facet as it counts it, and a second copy of that order on this side is a thing that
// can disagree with the list the user is looking at.

/** Human labels for the delivery status facet and the ledger's Status column. */
export const DELIVERY_STATUS_LABEL: Record<AlertDeliveryStatus, string> = {
	pending: "Pending",
	sent: "Sent",
	failed: "Failed",
	dead: "Dead",
};

/** The Activity panel's filter state (see ChannelFilters for the alias rationale). */
export type ActivityFilters = {
	search: string;
	status: string[];
};

/** Pristine activity filters — the store's defaults and the Reset target. */
export const DEFAULT_ACTIVITY_FILTERS: ActivityFilters = {
	search: "",
	status: [],
};

/** The stable query object for the delivery ledger. */
export interface NormalizedActivityQuery {
	search?: string;
	status?: string[];
}

/** Normalize activity filter state into the stable query object. */
export function normalizeActivityQuery(
	filters: ActivityFilters,
): NormalizedActivityQuery {
	const query: NormalizedActivityQuery = {};
	const search = filters.search.trim();
	if (search) query.search = search;
	const status = normalizeList(filters.status);
	if (status) query.status = status;
	return query;
}

// ── Open now (the alerts list) ─────────────────────────────────────────────────

/** The Open now list's filter state. Search and facets apply to the resolved disclosure too. */
export type OpenFilters = {
	search: string;
	severity: string[];
	project: string[];
	signal: string[];
};

/** Pristine Open now filters — the store's defaults and the Reset target. */
export const DEFAULT_OPEN_FILTERS: OpenFilters = { search: "", severity: [], project: [], signal: [] };

/** The stable query for one view of the alerts list. */
export interface NormalizedOpenQuery {
	view: "open" | "resolved";
	search?: string;
	severity?: AlertSeverity[];
	project?: string[];
	signal?: string[];
}

/** Whether `v` is a severity (a URL can carry anything). */
function isSeverity(v: string): v is AlertSeverity {
	return v === "critical" || v === "warning" || v === "info";
}

/** Normalize Open now filter state into the stable query for `view`. */
export function normalizeOpenQuery(filters: OpenFilters, view: NormalizedOpenQuery["view"]): NormalizedOpenQuery {
	const query: NormalizedOpenQuery = { view };
	const search = filters.search.trim();
	if (search) query.search = search;
	const severity = normalizeList(filters.severity)?.filter(isSeverity);
	if (severity?.length) query.severity = severity;
	const project = normalizeList(filters.project);
	if (project) query.project = project;
	const signal = normalizeList(filters.signal);
	if (signal) query.signal = signal;
	return query;
}

// ── The URL ────────────────────────────────────────────────────────────────────

// The hub stacks three panels on ONE route, so their params are prefixed — an unprefixed `search`
// from three stores would collide. These maps are read by BOTH halves of the round trip:
// `alerts-filters.ts` hands them to `useFilterUrlSync`, and the alerts ROUTE decodes a pasted link
// through them to prefetch the filtered lists (#4980). One copy, or the server prefetches a key
// the client never asks for.

/** URL param per Channels filter. */
export const CHANNEL_URL_PARAMS = {
	search: "channel",
	types: "channelType",
	status: "channelStatus",
} satisfies Record<keyof ChannelFilters, string>;

/** URL param per Policies filter. */
export const POLICY_URL_PARAMS = {
	search: "policy",
	status: "policyStatus",
	kinds: "policyKind",
	channels: "policyChannel",
} satisfies Record<keyof PolicyFilters, string>;

/** URL param per Activity filter. */
export const ACTIVITY_URL_PARAMS = {
	search: "activity",
	status: "activityStatus",
} satisfies Record<keyof ActivityFilters, string>;

/**
 * URL param per Open now filter. Unprefixed (alerts final design §4): the alerts list is the page's
 * first thing, and its keys are the ones a person shares.
 */
export const OPEN_URL_PARAMS = {
	search: "search",
	severity: "severity",
	project: "project",
	signal: "signal",
} satisfies Record<keyof OpenFilters, string>;

/** The lists' queries a URL names — the keys the client settles on once it has read the link. */
export interface AlertsUrlQueries {
	open: NormalizedOpenQuery;
	channels: NormalizedChannelsQuery;
	policies: NormalizedPoliciesQuery;
	activity: NormalizedActivityQuery;
}

/**
 * Decode a hub URL into the three normalized queries, exactly as the client's stores hold them
 * once `useFilterUrlSync` has run and each debounce has caught up. The alerts route prefetches
 * these so a pasted filtered link renders its filtered lists instead of the unfiltered rows as
 * `keepPreviousData` placeholders (#4980, the audit's F8 on `policyStatus`).
 */
export function alertsQueriesFromUrl(params: ParamReader): AlertsUrlQueries {
	return {
		open: normalizeOpenQuery(filterStateFromUrl(params, DEFAULT_OPEN_FILTERS, OPEN_URL_PARAMS), "open"),
		channels: normalizeChannelsQuery(
			filterStateFromUrl(params, DEFAULT_CHANNEL_FILTERS, CHANNEL_URL_PARAMS),
		),
		policies: normalizePoliciesQuery(
			filterStateFromUrl(params, DEFAULT_POLICY_FILTERS, POLICY_URL_PARAMS),
		),
		activity: normalizeActivityQuery(
			filterStateFromUrl(params, DEFAULT_ACTIVITY_FILTERS, ACTIVITY_URL_PARAMS),
		),
	};
}
