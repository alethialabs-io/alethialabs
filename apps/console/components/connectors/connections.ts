// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The connections list (`/{org}/~/connectors`, redesign 2026-12-26, direction A) as data: one row per
// connection this organization has — each cloud account its own row, each GitHub App installation,
// each git link, each stored credential, and each of the viewer's own agent grants — with the one
// identifying fact, who added it and when, and a state that is only ever something to fix.
//
// Pure and client-safe: the server builds the rows and pages them (`connectors.connections`,
// lib/rpc/procedures/connectors.ts), and the page reads the same vocabulary to label them. No React,
// no server imports, so every rule here is a unit test away.
//
// WHAT IS NOT A ROW. A catalogue entry nobody connected. The catalogue lives in the Add connection
// picker; this list answers "what do we have, and what is broken".

import type { CloudAccountStatus, ConnectorGroup, ConnectorWithConnection } from "@/app/server/actions/connectors";
import type { ConnectedAgent } from "@/lib/agents/grants";

/**
 * The kinds of connection, in the order the list shows them. Registries and chart repositories are
 * ONE kind: one OCI credential serves images and OCI charts, and GHCR or Docker Hub listed twice was
 * one connection drawn twice.
 */
export const CONNECTION_KINDS = ["clouds", "source", "agents", "registries", "secrets", "observability", "dns"] as const;

/** One of {@link CONNECTION_KINDS}. */
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

/**
 * The kinds the list and the picker treat as optional: a cloud account already brings its own
 * registry, secret manager, DNS and monitoring. Hiding a kind from the picker is a change to this
 * data, never to a component.
 */
export const OPTIONAL_KINDS: ReadonlySet<ConnectionKind> = new Set(["registries", "secrets", "observability", "dns"]);

/** Whether `value` is one of {@link CONNECTION_KINDS}. */
export function isConnectionKind(value: string): value is ConnectionKind {
	return CONNECTION_KINDS.some((k) => k === value);
}

/** The kind a catalogue connector's presentation group belongs to. */
export function connectionKindOf(group: ConnectorGroup): ConnectionKind {
	return group === "chart_repos" ? "registries" : group;
}

/**
 * Every state a connection row can be in, each said once. `ok` is said by nothing at all: a healthy
 * row carries no state text, so a state on screen is always a thing to look at.
 */
const CONNECTION_STATES = [
	"ok",
	"verifying",
	"failed",
	"limited",
	"expired",
	"not_installed",
	"pending_owner",
	"suspended",
	"paused",
] as const;

/** One of {@link CONNECTION_STATES}. */
export type ConnectionState = (typeof CONNECTION_STATES)[number];

/** The State facet's two buckets: nothing to do, or something to look at. */
const CONNECTION_HEALTH = ["healthy", "attention"] as const;

/** One of {@link CONNECTION_HEALTH}. */
export type ConnectionHealth = (typeof CONNECTION_HEALTH)[number];

/** The bucket a state filters into. */
export function healthOf(state: ConnectionState): ConnectionHealth {
	return state === "ok" ? "healthy" : "attention";
}

/** Who added a connection: the viewer themself, or a member named by their profile (null when unknown). */
interface ConnectionAdder {
	self: boolean;
	name: string | null;
}

/** When and by whom a connection was added, when the store keeps it. */
export interface ConnectionAdded {
	by: ConnectionAdder | null;
	/** ISO instant. */
	at: string | null;
}

/** One row of the connections list. */
export interface ConnectionRow {
	/** Stable and unique: `cloud:<identity>`, `github:<installation>`, `git:<slug>`, `gitbot:<credential>`, `credential:<slug>`, `agent:<grant>`. */
	id: string;
	kind: ConnectionKind;
	/** The catalogue connector's slug (`aws`, `github`, `dockerhub`), or `agent` for an agent grant. */
	slug: string;
	/** What `?connector=` names to open this row's manage window. */
	manageKey: string;
	/** The cloud identity this row is, for a cloud account; null otherwise. `?account=` carries it. */
	accountId: string | null;
	/** The provider's name: a cloud's short name (AWS, Azure), otherwise as the catalogue writes it (GitHub, Claude Code). */
	title: string;
	/** The catalogue's full name when the title is a cloud's short one ("Amazon Web Services"), so search still finds it. */
	fullTitle?: string;
	/** The account's own name, for a cloud account; null otherwise. */
	name: string | null;
	/** The one fact that tells two rows of one provider apart: an account id, a GitHub account, a host. */
	identifier: string | null;
	/** True for a git link that belongs to the viewer alone (GitLab, Bitbucket, a GitHub link without the App). */
	personalLink: boolean;
	added: ConnectionAdded;
	state: ConnectionState;
	/** The catalogue icon, for a connector row. */
	iconUrl: string | null;
	/** The agent catalogue's mark, for an agent row whose app the catalogue knows. */
	agentMark: string | null;
	/** The icon an unknown agent app published, for an agent row. */
	agentIcon: string | null;
}

/** The cloud-account statuses as connection states. */
const ACCOUNT_STATE: Record<CloudAccountStatus, ConnectionState> = {
	connected: "ok",
	degraded: "limited",
	testing: "verifying",
	failed: "failed",
};

/** The default git host of each git connector, shown as a personal link's identifier. */
const GIT_HOST: Readonly<Record<string, string>> = { github: "github.com", gitlab: "gitlab.com", bitbucket: "bitbucket.org" };

/** Whether a git link's token needs the person to reconnect. */
function linkExpired(i: ConnectorWithConnection): boolean {
	return i.token_health === "expired" || i.token_health === "refresh_failed";
}

/**
 * The short name a cloud's rows lead with (connectors redesign A: "AWS staging", "Azure prod"): the
 * catalogue's full name ("Amazon Web Services") pushed the account name — the part that tells two
 * rows apart — into truncation at 1280. The full name stays searchable (`ConnectionRow.fullTitle`).
 */
const CLOUD_TITLE: Readonly<Record<string, string>> = {
	aws: "AWS",
	gcp: "Google Cloud",
	azure: "Azure",
	hetzner: "Hetzner",
	alibaba: "Alibaba Cloud",
};

/** The rows one catalogue connector contributes: none when nothing is connected. */
function connectorRows(i: ConnectorWithConnection): ConnectionRow[] {
	const kind = connectionKindOf(i.group);
	const short = i.category === "cloud" ? CLOUD_TITLE[i.slug] : undefined;
	const base = {
		kind,
		slug: i.slug,
		manageKey: i.slug,
		title: short ?? i.name,
		...(short && short !== i.name ? { fullTitle: i.name } : {}),
		iconUrl: i.icon_url ?? null,
		agentMark: null,
		agentIcon: null,
	};
	if (i.category === "cloud") {
		return (i.accounts ?? []).map((account) => ({
			...base,
			id: `cloud:${account.identityId}`,
			accountId: account.identityId,
			name: account.name,
			identifier: account.label ?? null,
			personalLink: false,
			added: account.added ?? { by: null, at: null },
			state: ACCOUNT_STATE[account.status],
		}));
	}
	if (i.category === "git") {
		const linkAdded: ConnectionAdded = { by: { self: true, name: null }, at: i.linked_at ?? null };
		const app = i.github_app;
		if (i.slug === "github" && app !== undefined && app.kind !== "not_configured") {
			if (app.kind === "installed") {
				return app.installations.map((inst) => ({
					...base,
					id: `github:${inst.id}`,
					accountId: null,
					name: null,
					identifier: inst.accountLogin,
					personalLink: false,
					added: { by: null, at: null },
					state: inst.status === "suspended" ? "suspended" : i.connected && linkExpired(i) ? "expired" : "ok",
				}));
			}
			if (app.kind === "pending_owner") {
				return [
					{
						...base,
						id: "github:pending",
						accountId: null,
						name: null,
						identifier: app.request.accountLogin,
						personalLink: false,
						added: { by: null, at: null },
						state: "pending_owner",
					},
				];
			}
			// not_installed: the person's link exists, the App does not.
			if (!i.connected) return [];
			return [
				{
					...base,
					id: "git:github",
					accountId: null,
					name: null,
					identifier: GIT_HOST.github ?? null,
					personalLink: true,
					added: linkAdded,
					state: "not_installed",
				},
			];
		}
		// An org bot credential (GitLab, Bitbucket; #9434) is an organization's connection of its own,
		// with or without the viewer's personal link: one row per credential, its namespace the identifier.
		const bots: ConnectionRow[] = (i.git_bots ?? []).map((bot) => ({
			...base,
			id: `gitbot:${bot.id}`,
			accountId: null,
			name: null,
			identifier: `${bot.host}/${bot.namespace}`,
			personalLink: false,
			added: { by: null, at: bot.createdAt },
			// A revoked credential was refused by its provider and must be replaced.
			state: bot.status === "active" ? "ok" : "expired",
		}));
		if (!i.connected) return bots;
		return [
			...bots,
			{
				...base,
				id: `git:${i.slug}`,
				accountId: null,
				name: null,
				identifier: GIT_HOST[i.slug] ?? null,
				personalLink: true,
				added: linkAdded,
				state: linkExpired(i) ? "expired" : "ok",
			},
		];
	}
	if (!i.connected) return [];
	return [
		{
			...base,
			id: `credential:${i.slug}`,
			accountId: null,
			name: null,
			identifier: null,
			personalLink: false,
			added: i.added ?? { by: null, at: null },
			// A stored credential the provider did not accept reads "Needs reconnection" until one verifies.
			state: i.token_health === "refresh_failed" ? "expired" : "ok",
		},
	];
}

/** The row of one of the viewer's own agent grants. */
function agentRow(grant: ConnectedAgent, agentAccessEnabled: boolean): ConnectionRow {
	const app = grant.identity.app;
	return {
		id: `agent:${grant.grantId}`,
		kind: "agents",
		slug: "agent",
		manageKey: agentManageKey(grant.grantId),
		accountId: null,
		title: grant.identity.name,
		name: null,
		identifier: grant.identity.host,
		personalLink: false,
		added: { by: { self: true, name: null }, at: grant.connectedAt },
		state: agentAccessEnabled ? "ok" : "paused",
		iconUrl: null,
		agentMark: app?.mark ?? null,
		agentIcon: app ? null : grant.identity.icon,
	};
}

/** The `?connector=` value of an agent grant's manage window. */
export function agentManageKey(grantId: string): string {
	return `agent:${grantId}`;
}

/** The grant id a `?connector=` value names, or null when it names a catalogue connector. */
export function agentGrantOf(manageKey: string): string | null {
	return manageKey.startsWith("agent:") ? manageKey.slice("agent:".length) || null : null;
}

/** What the rows are built from: the catalogue with this organization's connections, and the viewer's agents. */
export interface ConnectionSources {
	integrations: readonly ConnectorWithConnection[];
	agents: readonly ConnectedAgent[];
	agentAccessEnabled: boolean;
}

/** Every connection row, unsorted and unfiltered: the list's universe. */
export function buildConnectionRows({ integrations, agents, agentAccessEnabled }: ConnectionSources): ConnectionRow[] {
	return [...integrations.flatMap(connectorRows), ...agents.map((g) => agentRow(g, agentAccessEnabled))];
}

// ── filters ─────────────────────────────────────────────────────────────────────────────────

/** The list's filter state (the shape its zustand store holds). */
export type ConnectionFilters = {
	search: string;
	kind: string[];
	state: string[];
};

/** Pristine filters — the store's defaults and the Reset target. */
export const DEFAULT_CONNECTION_FILTERS: ConnectionFilters = { search: "", kind: [], state: [] };

/** The longest search the read takes (`connectors.connections` refuses a longer one); longer input is cut. */
export const CONNECTION_SEARCH_MAX = 200;

/** The stable query a filter state reads as: trimmed, sorted, deduped, empties dropped. */
export interface NormalizedConnectionQuery {
	search?: string;
	kind?: string[];
	state?: string[];
}

/** Sorted, deduped copy of a selection — or undefined when empty. */
function normalizeList(values: readonly string[]): string[] | undefined {
	if (values.length === 0) return undefined;
	return [...new Set(values)].sort();
}

/** Normalizes filter state into the read's input (its query key). */
export function normalizeConnectionQuery(filters: ConnectionFilters): NormalizedConnectionQuery {
	const query: NormalizedConnectionQuery = {};
	const search = filters.search.trim().slice(0, CONNECTION_SEARCH_MAX);
	if (search) query.search = search;
	const kind = normalizeList(filters.kind);
	if (kind) query.kind = kind;
	const state = normalizeList(filters.state);
	if (state) query.state = state;
	return query;
}

/** Whether one row matches the free-text term (provider, account name, identifier, slug). */
function matchesSearch(row: ConnectionRow, term: string): boolean {
	return [row.title, row.fullTitle ?? "", row.name ?? "", row.identifier ?? "", row.slug].some((text) =>
		text.toLowerCase().includes(term),
	);
}

/** The rows a normalized query leaves. */
export function selectConnections(rows: readonly ConnectionRow[], query: NormalizedConnectionQuery): ConnectionRow[] {
	const term = query.search?.toLowerCase();
	const kinds = query.kind ? new Set(query.kind) : null;
	const states = query.state ? new Set(query.state) : null;
	return rows.filter(
		(row) =>
			(kinds === null || kinds.has(row.kind)) &&
			(states === null || states.has(healthOf(row.state))) &&
			(term === undefined || matchesSearch(row, term)),
	);
}

/** One facet option's value and its count in the UNFILTERED universe. */
interface ConnectionFacetOption<V extends string = string> {
	value: V;
	count: number;
}

/** The Kind and State facets, counted over the unfiltered universe. */
export interface ConnectionFacets {
	kind: ConnectionFacetOption<ConnectionKind>[];
	state: ConnectionFacetOption<ConnectionHealth>[];
}

/**
 * Facet counts over the UNFILTERED rows (the filter standard's step 6), so an option never vanishes
 * as it is picked. A kind with no connection is not offered; both State options always are.
 */
export function connectionFacets(rows: readonly ConnectionRow[]): ConnectionFacets {
	const count = (match: (row: ConnectionRow) => boolean) => rows.filter(match).length;
	return {
		kind: CONNECTION_KINDS.map((value) => ({ value, count: count((r) => r.kind === value) })).filter((o) => o.count > 0),
		state: CONNECTION_HEALTH.map((value) => ({ value, count: count((r) => healthOf(r.state) === value) })),
	};
}

/**
 * The row's place in the list, as sort text: its kind in list order, then rows that need attention
 * before healthy ones, then the provider and the account name. The keyset cursor pages on this text
 * and the row id, so groups stay contiguous across pages.
 */
export function connectionSortText(row: ConnectionRow): string {
	const kind = CONNECTION_KINDS.indexOf(row.kind);
	const attention = row.state === "ok" ? 1 : 0;
	return `${kind}:${attention}:${row.title.toLowerCase()}:${(row.name ?? row.identifier ?? "").toLowerCase()}`;
}

/**
 * The group a row is drawn under. The optional kinds share one quiet "Optional" group: each holds a
 * row or two, and four group headers for them would outweigh their rows.
 */
export type ConnectionGroup = "clouds" | "source" | "agents" | "optional";

/** The group a row is drawn under. */
export function connectionGroupOf(kind: ConnectionKind): ConnectionGroup {
	if (kind === "clouds" || kind === "source" || kind === "agents") return kind;
	return "optional";
}
