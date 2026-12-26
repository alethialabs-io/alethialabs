// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The connections list's pure model (redesign 2026-12-26, direction A): which connections become
// rows, the state each row says, the filter, the facets over the UNFILTERED rows, and the sort that
// keeps each group together with its attention rows first. The server read
// (`readConnectionsPage`) and the page both run exactly these functions.

import { describe, expect, it } from "vitest";
import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import {
	type ConnectionRow,
	agentGrantOf,
	agentManageKey,
	buildConnectionRows,
	connectionFacets,
	connectionGroupOf,
	connectionSortText,
	DEFAULT_CONNECTION_FILTERS,
	CONNECTION_SEARCH_MAX,
	healthOf,
	normalizeConnectionQuery,
	selectConnections,
} from "@/components/connectors/connections";
import type { ConnectedAgent } from "@/lib/agents/grants";

/** A catalogue row with nothing connected; `over` makes it the connector a test needs. */
function connector(over: Partial<ConnectorWithConnection>): ConnectorWithConnection {
	return {
		id: `c-${over.slug ?? "datadog"}`,
		slug: "datadog",
		name: "Datadog",
		description: "Datadog.",
		category: "observability",
		auth_method: "api_key",
		organization: "Datadog, Inc.",
		icon_url: "/icons/datadog.png",
		docs_url: null,
		support_url: null,
		privacy_url: null,
		status: "active",
		sort_order: 0,
		created_at: null,
		updated_at: null,
		connected: false,
		connection_details: null,
		group: "observability",
		...over,
	};
}

const aws = connector({
	slug: "aws",
	name: "AWS",
	category: "cloud",
	auth_method: "iam_role",
	group: "clouds",
	connected: true,
	accounts: [
		{ identityId: "id-prod", name: "prod", label: "123456789012", status: "connected" },
		{ identityId: "id-stage", name: "staging", label: "210987654321", status: "failed", lastError: "AccessDenied" },
	],
});

const gitlab = connector({
	slug: "gitlab",
	name: "GitLab",
	category: "git",
	auth_method: "oauth",
	group: "source",
	connected: true,
	token_health: "expired",
	git_bots: [
		{
			id: "bot-1",
			provider: "gitlab",
			host: "gitlab.com",
			namespace: "acme",
			kind: "gitlab_group_token",
			clientId: null,
			status: "active",
			lastError: null,
			tokenExpiresAt: null,
			rotatedAt: null,
			lastUsedAt: null,
			createdAt: "2026-12-01T10:00:00.000Z",
		},
	],
});

const datadog = connector({ connected: true });
const sentry = connector({ slug: "sentry", name: "Sentry" });

/** One of the viewer's own agent grants. */
function agent(over: Partial<ConnectedAgent> = {}): ConnectedAgent {
	return {
		grantId: "11111111-1111-4111-8111-111111111111",
		clientId: "https://claude.ai/oauth/claude-code-client-metadata",
		identity: { app: null, name: "Claude Code", icon: null, host: "claude.ai" },
		verified: true,
		scopes: ["read"],
		projectIds: null,
		connectedAt: "2026-12-20T09:00:00.000Z",
		...over,
	};
}

/** The ids of rows, in order. */
const ids = (rows: readonly ConnectionRow[]) => rows.map((r) => r.id);

describe("buildConnectionRows — one row per connection", () => {
	const rows = buildConnectionRows({ integrations: [aws, gitlab, datadog, sentry], agents: [agent()], agentAccessEnabled: true });

	it("gives each cloud account its own row, and none to a catalogue entry nobody connected", () => {
		expect(ids(rows)).toEqual([
			"cloud:id-prod",
			"cloud:id-stage",
			"gitbot:bot-1",
			"git:gitlab",
			"credential:datadog",
			"agent:11111111-1111-4111-8111-111111111111",
		]);
	});

	it("says a state only when there is something to fix", () => {
		const state = Object.fromEntries(rows.map((r) => [r.id, r.state]));
		expect(state["cloud:id-prod"]).toBe("ok");
		expect(state["cloud:id-stage"]).toBe("failed");
		expect(state["git:gitlab"]).toBe("expired");
		expect(state["gitbot:bot-1"]).toBe("ok");
	});

	it("names each cloud row's account and its one identifying fact", () => {
		const prod = rows.find((r) => r.id === "cloud:id-prod");
		expect(prod).toMatchObject({ title: "AWS", name: "prod", identifier: "123456789012", accountId: "id-prod", manageKey: "aws" });
	});

	it("lists an org bot credential even without the viewer's own link, and marks a revoked one", () => {
		const unlinked = connector({ ...gitlab, connected: false, git_bots: gitlab.git_bots?.map((b) => ({ ...b, status: "revoked" })) });
		const out = buildConnectionRows({ integrations: [unlinked], agents: [], agentAccessEnabled: true });
		expect(out.map((r) => [r.id, r.identifier, r.state])).toEqual([["gitbot:bot-1", "gitlab.com/acme", "expired"]]);
	});

	it("marks a personal git link as the viewer's own", () => {
		expect(rows.find((r) => r.id === "git:gitlab")?.personalLink).toBe(true);
		expect(rows.find((r) => r.id === "gitbot:bot-1")?.personalLink).toBe(false);
	});

	it("pauses every agent row while agent access is off for the organization", () => {
		const out = buildConnectionRows({ integrations: [], agents: [agent()], agentAccessEnabled: false });
		expect(out[0]?.state).toBe("paused");
		expect(healthOf("paused")).toBe("attention");
	});

	it("keys an agent row's manage window by its grant, and reads the grant back", () => {
		const key = agentManageKey("g-1");
		expect(key).toBe("agent:g-1");
		expect(agentGrantOf(key)).toBe("g-1");
		expect(agentGrantOf("aws")).toBeNull();
		expect(agentGrantOf("agent:")).toBeNull();
	});
});

describe("GitHub — the App's installations are the organization's rows", () => {
	const github = connector({ slug: "github", name: "GitHub", category: "git", auth_method: "oauth", group: "source" });

	it("lists each installation by the account it is on, a suspended one with its state", () => {
		const installed = connector({
			...github,
			github_app: {
				kind: "installed",
				installations: [
					{
						id: "inst-1",
						accountLogin: "acme",
						accountType: "organization",
						repositorySelection: "selected",
						status: "active",
						manageUrl: "https://github.com/organizations/acme/settings/installations/1",
					},
					{
						id: "inst-2",
						accountLogin: "acme-labs",
						accountType: "organization",
						repositorySelection: "all",
						status: "suspended",
						manageUrl: "https://github.com/organizations/acme-labs/settings/installations/2",
					},
				],
			},
		});
		const out = buildConnectionRows({ integrations: [installed], agents: [], agentAccessEnabled: true });
		expect(out.map((r) => [r.id, r.identifier, r.state])).toEqual([
			["github:inst-1", "acme", "ok"],
			["github:inst-2", "acme-labs", "suspended"],
		]);
	});

	it("shows a person's link without the App as the App not installed", () => {
		const linked = connector({ ...github, connected: true, github_app: { kind: "not_installed" } });
		const out = buildConnectionRows({ integrations: [linked], agents: [], agentAccessEnabled: true });
		expect(out.map((r) => [r.id, r.state])).toEqual([["git:github", "not_installed"]]);
	});
});

describe("the filter", () => {
	const rows = buildConnectionRows({ integrations: [aws, gitlab, datadog], agents: [agent()], agentAccessEnabled: true });

	it("normalizes a filter into a stable query key", () => {
		expect(normalizeConnectionQuery(DEFAULT_CONNECTION_FILTERS)).toEqual({});
		expect(normalizeConnectionQuery({ search: "  prod ", kind: ["source", "clouds", "clouds"], state: [] })).toEqual({
			search: "prod",
			kind: ["clouds", "source"],
		});
		expect(normalizeConnectionQuery({ search: "x".repeat(CONNECTION_SEARCH_MAX + 50), kind: [], state: [] }).search).toHaveLength(
			CONNECTION_SEARCH_MAX,
		);
	});

	it("matches the provider, the account name and the identifier", () => {
		expect(ids(selectConnections(rows, { search: "staging" }))).toEqual(["cloud:id-stage"]);
		expect(ids(selectConnections(rows, { search: "1234567" }))).toEqual(["cloud:id-prod"]);
		expect(ids(selectConnections(rows, { search: "claude" }))).toEqual(["agent:11111111-1111-4111-8111-111111111111"]);
	});

	it("filters by kind and by state bucket together", () => {
		expect(ids(selectConnections(rows, { kind: ["clouds"], state: ["attention"] }))).toEqual(["cloud:id-stage"]);
		expect(ids(selectConnections(rows, { state: ["healthy"], kind: ["source"] }))).toEqual(["gitbot:bot-1"]);
	});
});

describe("connectionFacets — counted over the unfiltered rows", () => {
	it("offers only kinds that have a connection, and both state buckets always", () => {
		const rows = buildConnectionRows({ integrations: [aws, datadog], agents: [], agentAccessEnabled: true });
		expect(connectionFacets(rows)).toEqual({
			kind: [
				{ value: "clouds", count: 2 },
				{ value: "observability", count: 1 },
			],
			state: [
				{ value: "healthy", count: 2 },
				{ value: "attention", count: 1 },
			],
		});
	});
});

describe("connectionFacets — what readConnectionsPage hands it", () => {
	it("is identical with and without a filter, so a picked option keeps its count", () => {
		const universe = buildConnectionRows({ integrations: [aws, gitlab, datadog], agents: [agent()], agentAccessEnabled: true });
		const before = connectionFacets(universe);
		// The read filters the rows it pages, and counts the facets over the universe it filtered FROM.
		const filtered = selectConnections(universe, { kind: ["clouds"], state: ["attention"] });
		expect(filtered).toHaveLength(1);
		expect(connectionFacets(universe)).toEqual(before);
		expect(before.kind.find((o) => o.value === "source")?.count).toBe(2);
		// Counting the filtered rows instead is the defect: the other options would vanish.
		expect(connectionFacets(filtered).kind.map((o) => o.value)).toEqual(["clouds"]);
	});
});

describe("connectionSortText — groups stay together, attention first", () => {
	it("orders by kind, then attention before healthy, then provider and account", () => {
		const rows = buildConnectionRows({ integrations: [datadog, gitlab, aws], agents: [agent()], agentAccessEnabled: true });
		const sorted = [...rows].sort((a, b) => connectionSortText(a).localeCompare(connectionSortText(b)));
		expect(ids(sorted)).toEqual([
			"cloud:id-stage",
			"cloud:id-prod",
			"git:gitlab",
			"gitbot:bot-1",
			"agent:11111111-1111-4111-8111-111111111111",
			"credential:datadog",
		]);
	});

	it("puts every optional kind under one quiet group", () => {
		expect(connectionGroupOf("clouds")).toBe("clouds");
		expect(connectionGroupOf("agents")).toBe("agents");
		expect(connectionGroupOf("registries")).toBe("optional");
		expect(connectionGroupOf("dns")).toBe("optional");
	});
});
