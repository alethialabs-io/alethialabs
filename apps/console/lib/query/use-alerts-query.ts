// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
"use client";

// The Alerts page's reads (#6125, ADR 0005 D1): the `alerts.*` GET procedures, under the same keys
// the route prefetches through `serverOrpc()`, so the first paint carries the data and the browser
// asks for nothing on mount.
//
// Open now is not read here: it is a keyset list (`useKeysetList(orpc.alerts.open, …)` in
// components/alerts/open-now.tsx), because the list standard's guard reads the call next to the
// filter store it pages for.
//
// The page reads the two configuration lists only PRISTINE (`{}`): the org's rules and destinations,
// which the routing map draws and the dialogs cross-reference against (which rules route to the
// destination being deleted). Both are capped at create, so the read is the whole list. The
// procedures still take a filter, and the hooks pass one through, for any caller that filters.
//
// NO POLL, and no `router.refresh()`. A write invalidates {@link alertsKeys} from the acting tab;
// every other tab and member hears an `alerts` hint on the org's change stream (the alert tables'
// triggers in lib/db/programmables.sql, routed to members who may `view_alerts` —
// lib/realtime/routing.ts), which invalidates the same keys (lib/query/topics.ts). While the stream
// is down the one sanctioned fallback poll covers them (lib/realtime/client/fallback-poll.ts).

import {
	keepPreviousData,
	type QueryKey,
	useQuery,
	useQueryClient,
	type UseQueryResult,
} from "@tanstack/react-query";
import type {
	AlertChannelsPage,
	AlertChannelsQuery,
	AlertPoliciesPage,
	AlertPoliciesQuery,
} from "@/lib/queries/alerts-lists";
import type { AlertsSettings } from "@/lib/rpc/procedures/alerts";
import { orpc } from "@/lib/rpc/client";

/** The page's settings: the plan gate, `canManage`, the event catalog and the condition options. */
export function useAlertsSettingsQuery(): UseQueryResult<AlertsSettings> {
	return useQuery(orpc.alerts.settings.queryOptions());
}

/**
 * The org's alert channels for `query`, filtered SERVER-SIDE, with the transport and
 * verification-state facets counted over every channel in the org.
 *
 * @param query the `alerts.channels` filter; `{}` is the pristine list the Alerts page reads
 */
export function useAlertChannelsPageQuery(
	query: AlertChannelsQuery = {},
): UseQueryResult<AlertChannelsPage> {
	return useQuery({
		...orpc.alerts.channels.queryOptions({ input: query }),
		placeholderData: keepPreviousData,
	});
}

/**
 * The org's alert policies for `query`, filtered SERVER-SIDE, with the status, kind and
 * destination-channel facets counted over every policy in the org.
 *
 * @param query the `alerts.policies` filter; `{}` is the pristine list the Alerts page reads
 */
export function useAlertPoliciesPageQuery(
	query: AlertPoliciesQuery = {},
): UseQueryResult<AlertPoliciesPage> {
	return useQuery({
		...orpc.alerts.policies.queryOptions({ input: query }),
		placeholderData: keepPreviousData,
	});
}

/**
 * Every key that shows alert data: the Alerts page's reads and the overview's Alerts card. A write on
 * the page invalidates all of them, so no screen keeps the old row (the `alerts` topic maps to the same).
 */
export function alertsKeys(): QueryKey[] {
	return [orpc.alerts.key(), orpc.overview.alerts.key()];
}

/**
 * Wraps a server-side reversal for an Undo toast: runs it, then refreshes every alert read, so the
 * row the person brought back is on screen again. Its result goes back to the toast unchanged, which
 * turns a refusal into a problem.
 */
export function useAlertsUndo(): <R>(reverse: () => Promise<R>) => Promise<R> {
	const queryClient = useQueryClient();
	return async (reverse) => {
		const result = await reverse();
		await Promise.all(alertsKeys().map((queryKey) => queryClient.invalidateQueries({ queryKey })));
		return result;
	};
}

