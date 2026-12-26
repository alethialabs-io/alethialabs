// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Connectors page's URL contract (redesign 2026-12-26, SPEC "URL-state contract"). Everything that
// changes what is on screen is in the address, so a refresh, Back and a pasted link reproduce it:
//
//   ?search= &kind= &state=     the filters (the store, through useFilterUrlSync)
//   ?add=1                      the Add connection picker is open
//   ?connect=<slug>             a git, credential or agent connect flow is open (with add=1: Back to the picker)
//   ?wizard=cloud-connect&step=<cloud>
//                               a cloud's connect flow is open — the wizard engine's own params, which
//                               carry the form's draft; `?connect=<cloud>` from a link becomes these
//   ?connector=<key>            a manage window is open (a connector slug, or `agent:<grant>`)
//   ?account=<identity>         the cloud account inside it to scroll to and outline
//   ?disconnect=<key>[:<identity>]
//                               the disconnect confirmation is open (the typed text is never here)
//
// Read once and removed: `?github_app=`, `?link_error=` + `?error=` (an OAuth or App install return).
// Retired, and translated on arrival: `?view=`, `?type=cloud`, `?groups=`, `?health=`, `?vendors=`.
//
// Pure: no React, no router. The page applies these patches.

import { type ConnectionFilters, isConnectionKind } from "@/components/connectors/connections";
import { type ParamPatch, WIZARD_PARAM, STEP_PARAM } from "@/lib/query/view-url-params";

/** The overlay params of the page. */
export const ADD_PARAM = "add";
export const CONNECT_PARAM = "connect";
export const CONNECTOR_PARAM = "connector";
export const ACCOUNT_PARAM = "account";
export const DISCONNECT_PARAM = "disconnect";

/** Params an earlier version of the page wrote. Read once to keep old links working, then removed. */
export const RETIRED_PARAMS: readonly string[] = ["view", "type", "groups", "health", "vendors"];

/** Reads one param. */
export interface ParamGetter {
	get(name: string): string | null;
}

/** A comma list param as its values, empties dropped. */
function list(params: ParamGetter, name: string): string[] {
	return (params.get(name) ?? "")
		.split(",")
		.map((v) => v.trim())
		.filter(Boolean);
}

/** The old `?groups=` values as kinds: chart repositories are registries now. */
function kindsFromGroups(groups: readonly string[]): string[] {
	return [...new Set(groups.map((g) => (g === "chart_repos" ? "registries" : g)).filter(isConnectionKind))];
}

/** The old `?health=` values as State facet values; buckets the new list has no rows for are dropped. */
function statesFromHealth(health: readonly string[]): string[] {
	const out = new Set<string>();
	for (const h of health) {
		if (h === "connected") out.add("healthy");
		else if (h === "attention") out.add("attention");
	}
	return [...out];
}

/**
 * The filters an old link carried (`?type=cloud`, `?groups=`, `?health=`), as a store patch, or null
 * when it carried none. The new params win: a link with both `kind=` and `groups=` keeps `kind=`.
 */
export function retiredParamsPatch(params: ParamGetter): Partial<ConnectionFilters> | null {
	const patch: Partial<ConnectionFilters> = {};
	if (params.get("kind") === null) {
		const kinds = params.get("type") === "cloud" ? ["clouds"] : kindsFromGroups(list(params, "groups"));
		if (kinds.length > 0) patch.kind = kinds;
	}
	if (params.get("state") === null) {
		const states = statesFromHealth(list(params, "health"));
		if (states.length > 0) patch.state = states;
	}
	return Object.keys(patch).length > 0 ? patch : null;
}

/** What `?disconnect=` names: the manage key, and the cloud account when it names one. */
export interface DisconnectRef {
	manageKey: string;
	accountId: string | null;
}

/**
 * Parses `?disconnect=`. An agent's key holds a colon of its own (`agent:<grant>`), so it is never
 * split; any other value is `<slug>` or `<slug>:<identity>`.
 */
export function parseDisconnect(value: string | null): DisconnectRef | null {
	if (!value) return null;
	if (value.startsWith("agent:")) return { manageKey: value, accountId: null };
	const at = value.indexOf(":");
	if (at === -1) return { manageKey: value, accountId: null };
	const manageKey = value.slice(0, at);
	const accountId = value.slice(at + 1);
	return manageKey ? { manageKey, accountId: accountId || null } : null;
}

/** The `?disconnect=` value for a manage key and, for a cloud account, its identity. */
export function paramForDisconnect(manageKey: string, accountId: string | null): string {
	return accountId ? `${manageKey}:${accountId}` : manageKey;
}

/** Closes every overlay: the picker, a connect flow (a cloud's wizard included), manage and disconnect. */
export const CLOSE_ALL: ParamPatch = {
	[ADD_PARAM]: null,
	[CONNECT_PARAM]: null,
	[WIZARD_PARAM]: null,
	[STEP_PARAM]: null,
	[CONNECTOR_PARAM]: null,
	[ACCOUNT_PARAM]: null,
	[DISCONNECT_PARAM]: null,
};
