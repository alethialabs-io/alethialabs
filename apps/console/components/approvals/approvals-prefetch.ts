// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

import type { QueryClient } from "@tanstack/react-query";
import {
	approvalsQueryFromUrl,
	CHANGE_PARAM,
	DEFAULT_APPROVALS_FILTERS,
	normalizeApprovalsQuery,
} from "@/components/approvals/approvals-query";
import { type ReviewOpening, reviewOpeningOf } from "@/components/approvals/review-opening-model";
import type { ParamReader } from "@/lib/query/filter-url-codec";
import { selectionFromUrl } from "@/lib/query/view-url-params";
import { retryUnlessRefused } from "@/lib/rpc/refusal";
import { serverOrpc } from "@/lib/rpc/server";

/** A UUID: the only shape the reads by id accept. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the pane opens on: an approval request or an access change, by id. */
type PaneTarget = { kind: "approval" | "access"; id: string };

/**
 * The approvals route's prefetch: the FIRST keyset page of `approvals.inbox` under exactly the infinite
 * key `useKeysetList(orpc.approvals.inbox, …)` asks for (the cursor is the page param, never in the
 * key), for the pristine view the client renders before its store has read the link AND for the
 * link's filters it settles on — one key twice for a bare link, which TanStack dedupes.
 *
 * Then the reads of the request the pane opens on, so the first paint carries the decision and not
 * a skeleton: the one the link names (`?selected=<id>` or `?change=<id>`), or — for a link that names
 * none — the first row of each first page, which is what the wide layout opens on its own
 * (approvals-inbox.tsx). For an approval that is its read AND its plan's result, which the pane's
 * "what will change" reads next. A prefetch that fails is not dehydrated; the client then renders its
 * own refusal or error.
 */
export async function prefetchApprovalsRoute(queryClient: QueryClient, params: ParamReader): Promise<void> {
	const rpc = serverOrpc();
	const firstPage = (query: ReturnType<typeof normalizeApprovalsQuery>) =>
		queryClient
			.fetchInfiniteQuery(
				rpc.approvals.inbox.infiniteOptions({
					input: (cursor: string | null) => (cursor === null ? query : { ...query, cursor }),
					initialPageParam: null,
					getNextPageParam: (last) => last.nextCursor,
					retry: retryUnlessRefused,
				}),
			)
			.then((data): PaneTarget | null => {
				const row = data.pages[0]?.rows[0];
				return row ? { kind: row.kind, id: row.id } : null;
			})
			.catch(() => null);
	/** The pane's reads for one request; an approval's plan result once its read names the plan. */
	const pane = async (target: PaneTarget): Promise<void> => {
		if (!UUID.test(target.id)) return;
		if (target.kind === "access") {
			await queryClient.prefetchQuery(rpc.approvals.accessChanges.get.queryOptions({ input: { id: target.id }, retry: false }));
			return;
		}
		const sheet = await queryClient
			.fetchQuery(rpc.approvals.get.queryOptions({ input: { id: target.id }, retry: false }))
			.catch(() => null);
		const planJobId = sheet?.approval.plan_job_id ?? null;
		if (planJobId) {
			await queryClient.prefetchQuery(rpc.jobs.planResult.queryOptions({ input: { id: planJobId }, retry: false }));
		}
	};
	const selected = selectionFromUrl(params);
	const change = selectionFromUrl(params, CHANGE_PARAM);
	const named: PaneTarget | null = selected
		? { kind: "approval", id: selected }
		: change
			? { kind: "access", id: change }
			: null;
	const [pristineFirst, linkFirst] = await Promise.all([
		firstPage(normalizeApprovalsQuery(DEFAULT_APPROVALS_FILTERS)),
		firstPage(approvalsQueryFromUrl(params)),
		named ? pane(named) : null,
	]);
	if (named) return;
	const opened = [pristineFirst, linkFirst].filter((t): t is PaneTarget => t !== null);
	const unique = opened.filter((t, i) => opened.findIndex((o) => o.id === t.id) === i);
	await Promise.all(unique.map(pane));
}

/**
 * How request `id`'s full review opens, for `/approvals/{id}`'s route skeleton (`ReviewOpening`); null
 * for an id that cannot be a request, or one that could not be read — the skeleton then draws its
 * default frame and the page answers for itself. It reads `approvals.get` into `queryClient` under the
 * key the page reads, so the page's read in the same request is a cache hit, not a second read.
 */
export async function readReviewOpening(queryClient: QueryClient, id: string): Promise<ReviewOpening | null> {
	if (!UUID.test(id)) return null;
	const sheet = await queryClient.fetchQuery(serverOrpc().approvals.get.queryOptions({ input: { id }, retry: false })).catch(() => null);
	return sheet ? reviewOpeningOf(sheet) : null;
}
