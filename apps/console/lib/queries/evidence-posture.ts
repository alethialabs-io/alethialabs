// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";
import { PROVIDER_LABELS } from "@repo/ui/provider-icon";
import {
	type Attention,
	attentionOf,
	compareEnvRows,
	envExceptions,
	envSortText,
	isStateKey,
	shownReceipt,
	matchesSearch,
	STATE_KEYS,
	type StateKey,
	stateKeysOf,
} from "@/components/evidence/evidence-derive";
import { CLOUD_FILTER_VALUES, OTHER_PROVIDER, providerKey } from "@/components/evidence/evidence-query";
import { receiptAltered } from "@/lib/evidence/receipt-verify";
import { type EvidenceEnvRow, type EvidenceWaiver, type OrgEvidence, queryOrgEvidence } from "./evidence";
import {
	type KeysetListPage,
	type KeysetTextPageRequest,
	keysetListPage,
	keysetTextPageInMemory,
} from "./keyset";

// The Evidence environment list on the console list standard (lib/query/README.md → "Paging").
//
// THE UNIVERSE IS COMPOSED, so it is paged in memory on the server (the runners / clusters shape). A
// row is an environment joined with its latest verify verdict, drift scan, security scan and the
// exceptions in force (queryOrgEvidence's reads), and the state it is filtered under and the
// attention-first order it is walked in are DERIVED from all of that (components/evidence/
// evidence-derive.ts). No SQL ORDER BY can express that order, so the roll-up is read whole, filtered
// and ordered here, and only one page leaves the server.
//
// WHAT A ROW IS. One environment (2026-12-26: the list groups by attention, not by project, and every
// row names its project). `limit` counts environments. The order is `envSortText` then the
// environment id — attention first (stopped, drifted, exception ending, never verified), then in
// line; production before staging before development; then by name — and the cursor is the keyset
// TEXT mode over exactly that pair, so page two starts strictly after the last row of page one.
//
// THE SORT KEY MOVES. A row's position is its attention, which a new verdict or scan can change
// between two page reads: the change stream invalidates the list, which re-reads from page one; a row
// that moved below the cursor is drawn once (`useKeysetList` keeps each id once).
//
// FACETS come from the UNFILTERED universe: the facet pass is handed the whole roll-up and never the
// query, on the first page only. `universeEmpty` is whether the reader can see any environment at all.

/** One selectable option in a State / Project / Cloud facet, with its match count over the roll-up. */
export interface EvidenceFacetOption {
	value: string;
	label: string;
	count: number;
}

/** The facet pass over the unfiltered roll-up: the three option lists the toolbar renders. */
export interface EvidenceFacets {
	stateOptions: EvidenceFacetOption[];
	/** One per visible project; the value is the project id. */
	projectOptions: EvidenceFacetOption[];
	/** Every enum cloud (count may be 0) + "other" when present. */
	cloudOptions: EvidenceFacetOption[];
}

/** The list's filters, as the read procedure's input carries them (untrusted strings). */
export interface EvidencePostureQuery {
	/** Case-insensitive match over project / environment / region / cloud. */
	search?: string;
	/** Restrict to these states (OR). Unknown keys are dropped. */
	state?: string[];
	/** Restrict to these project ids. */
	project?: string[];
	/** Restrict to these cloud facet keys (cloud slugs or "other"). Unknown keys are dropped. */
	cloud?: string[];
}

/** One row of the list's page: an environment, with what the chain needs that the roll-up holds. */
export interface EvidenceListRow extends EvidenceEnvRow {
	/** The environment id (= `environmentId`) — the keyset tiebreaker and the row key. */
	id: string;
	/** The marker under Needs attention; null when the row is in line. */
	attention: Attention | null;
	/** Every State facet value the row is in. */
	states: StateKey[];
	/** The exceptions in force on this environment, newest first. */
	exceptions: EvidenceWaiver[];
	/** The row's position in the list order (`envSortText`). */
	sortText: string;
	/**
	 * The signature verdict of the row's receipt, decided on the server over the trusted-key set
	 * (S6, `lib/rpc/procedures/evidence.ts`): absent when the row has no receipt or was not verified.
	 */
	signature?: ReceiptSignature;
}

/** Whether a receipt is signed, whether the signature matches, and whose key it is bound to. */
export interface ReceiptSignature {
	/** True only when the signature verified against a key the control plane vouches for. */
	ok: boolean;
	/** The signature matched the receipt under some key (`trust` says whose). */
	verified: boolean;
	/** `platform` (Alethia's runner key), `org`, `self` (nobody vouches for the key) or `none` (not signed, or altered). */
	trust: string;
	keyId: string | null;
}

/** One page of the environment list. */
export type EvidencePosturePage = KeysetListPage<EvidenceListRow, EvidenceFacets>;

/** The roll-up as list rows, in list order, at `now`. */
export function listRows(ev: OrgEvidence, now: number): EvidenceListRow[] {
	return ev.rows
		.map((row): EvidenceListRow => {
			const exceptions = envExceptions(ev.waivers, row);
			// Decided here, before the page is cut, so a broken signature ranks the row (see
			// evidence-derive.ts); the full verdict (whose key, trusted or not) is added per page later.
			const shown = shownReceipt(row);
			const altered = shown ? receiptAltered(shown.receipt) : false;
			const attention = attentionOf(row, exceptions, now, altered);
			return {
				...row,
				id: row.environmentId,
				attention,
				states: stateKeysOf(row, exceptions, altered),
				exceptions,
				sortText: envSortText(row, attention),
			};
		})
		.sort(compareEnvRows);
}

/** English State facet labels; the client names the known keys in the interface language. */
const STATE_LABELS: Record<StateKey, string> = {
	stopped: "Deploy stopped",
	altered: "Signature doesn't match",
	drift: "Drifted",
	exception: "With an exception",
	never: "Never verified",
	matches: "In line",
};

/**
 * The facet pass: option counts over the WHOLE roll-up (never the query), so each option shows how
 * many environments it would select and none vanishes as it is picked.
 */
export function evidenceFacets(rows: readonly EvidenceListRow[]): EvidenceFacets {
	const stateOptions: EvidenceFacetOption[] = STATE_KEYS.map((key) => ({
		value: key,
		label: STATE_LABELS[key],
		count: rows.filter((r) => r.states.includes(key)).length,
	}));

	const projects = new Map<string, EvidenceFacetOption>();
	for (const r of rows) {
		const p = projects.get(r.projectId) ?? { value: r.projectId, label: r.projectName, count: 0 };
		p.count += 1;
		projects.set(r.projectId, p);
	}
	const projectOptions = [...projects.values()].sort((a, b) => a.label.localeCompare(b.label));

	// Every enum cloud (even at 0, so the filter reads as "what Alethia supports"), plus "other" only
	// when rows fall outside it (null/mixed/unknown providers).
	const cloudCounts = new Map<string, number>();
	for (const r of rows) {
		const key = providerKey(r.provider);
		cloudCounts.set(key, (cloudCounts.get(key) ?? 0) + 1);
	}
	const cloudOptions: EvidenceFacetOption[] = CLOUD_FILTER_VALUES.map((v) => ({
		value: v,
		label: PROVIDER_LABELS[v],
		count: cloudCounts.get(v) ?? 0,
	}));
	const otherCount = cloudCounts.get(OTHER_PROVIDER) ?? 0;
	if (otherCount > 0) cloudOptions.push({ value: OTHER_PROVIDER, label: "Other", count: otherCount });

	return { stateOptions, projectOptions, cloudOptions };
}

/**
 * Pages a roll-up on the keyset contract: filters it by `query` (untrusted values narrowed to the
 * known keys, so input cannot widen a filter), orders it attention-first, and cuts `page.limit`
 * environments strictly after `page.cursor`. Page one also carries the facet pass over the unfiltered
 * roll-up and whether the reader can see any environment at all.
 */
export function evidencePosturePage(
	ev: OrgEvidence,
	query: EvidencePostureQuery,
	page: KeysetTextPageRequest,
	now: number = Date.now(),
): EvidencePosturePage {
	const all = listRows(ev, now);
	const knownClouds = new Set<string>([...CLOUD_FILTER_VALUES, OTHER_PROVIDER]);
	const states = (query.state ?? []).filter(isStateKey);
	const projects = new Set(query.project ?? []);
	const clouds = new Set((query.cloud ?? []).filter((c) => knownClouds.has(c)));
	const filtered = all.filter(
		(r) =>
			(states.length === 0 || states.some((s) => r.states.includes(s))) &&
			(projects.size === 0 || projects.has(r.projectId)) &&
			(clouds.size === 0 || clouds.has(providerKey(r.provider))) &&
			matchesSearch(r, query.search ?? ""),
	);
	const cut = keysetTextPageInMemory(filtered, page, (r) => ({ text: r.sortText, id: r.id }));
	const first = page.cursor === undefined ? { facets: evidenceFacets(all), universeEmpty: all.length === 0 } : null;
	return keysetListPage(cut, first);
}

/**
 * One page of the environment list of `orgId`, over the projects in `projectIds` — the ones the
 * reader may view. Reads the roll-up (queryOrgEvidence, which scopes every pass to those projects of
 * this org) and pages it with {@link evidencePosturePage}.
 */
export async function queryEvidencePosturePage(
	orgId: string,
	projectIds: readonly string[],
	query: EvidencePostureQuery,
	page: KeysetTextPageRequest,
): Promise<EvidencePosturePage> {
	return evidencePosturePage(await queryOrgEvidence(orgId, projectIds), query, page);
}
