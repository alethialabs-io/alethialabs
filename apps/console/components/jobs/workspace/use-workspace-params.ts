"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs workspace's VIEW state in the address bar (Jobs final design §2), beside the filters the
// filter store already syncs (`useFilterUrlSync`):
//
//   ?job=<uuid>&tab=changes|log|approval|details&confirm=cancel|replan|deploy
//    &checks=1&show=create|update|replace|delete&resource=<address>&find=<text>
//
// Every write keeps every other parameter — the filters included — so a link carries the whole view,
// and Back, Forward and Reload restore it. A selection or a tab is a PUSH (Back returns to the
// previous job); a keyboard step, a toggle and typing are REPLACES (Back does not walk every key).

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useMemo } from "react";

/** The pane tabs. */
export const WORKSPACE_TABS = ["changes", "log", "approval", "details"] as const;
export type WorkspaceTab = (typeof WORKSPACE_TABS)[number];

/** The dialogs a link can open. */
export const WORKSPACE_CONFIRMS = ["cancel", "replan", "deploy"] as const;
export type WorkspaceConfirm = (typeof WORKSPACE_CONFIRMS)[number];

/** The change kinds the Changes tab can be narrowed to. */
export const WORKSPACE_SHOWS = ["create", "update", "replace", "delete"] as const;
export type WorkspaceShow = (typeof WORKSPACE_SHOWS)[number];

/** The parsed view state. */
export interface WorkspaceParams {
	job: string | null;
	tab: WorkspaceTab | null;
	confirm: WorkspaceConfirm | null;
	checks: boolean;
	show: WorkspaceShow | null;
	resource: string | null;
	find: string | null;
}

/** A partial update: `null` (or `false` for `checks`) removes the parameter. */
export type WorkspacePatch = Partial<WorkspaceParams>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One of `allowed`, or null — a stale link's unknown value drops out instead of failing. */
function oneOf<T extends string>(allowed: readonly T[], value: string | null): T | null {
	return allowed.find((a) => a === value) ?? null;
}

/** A tab name from an untyped source (a tab control's value), or null. */
export function asWorkspaceTab(value: unknown): WorkspaceTab | null {
	return WORKSPACE_TABS.find((tab) => tab === value) ?? null;
}

/** Parses the view state from a query string. Pure; exported for tests. */
export function parseWorkspaceParams(search: URLSearchParams): WorkspaceParams {
	const job = search.get("job");
	const resource = search.get("resource");
	const find = search.get("find");
	return {
		job: job && UUID.test(job) ? job.toLowerCase() : null,
		tab: oneOf(WORKSPACE_TABS, search.get("tab")),
		confirm: oneOf(WORKSPACE_CONFIRMS, search.get("confirm")),
		checks: search.get("checks") === "1",
		show: oneOf(WORKSPACE_SHOWS, search.get("show")),
		resource: resource ? resource.slice(0, 512) : null,
		find: find ? find.slice(0, 200) : null,
	};
}

/**
 * Applies a patch to a query string and returns the new one. Changing the job clears the per-job
 * state (tab, dialog, kind filter, resource, find), because none of it means anything for another
 * job. Pure; exported for tests.
 */
export function patchWorkspaceParams(search: URLSearchParams, patch: WorkspacePatch): URLSearchParams {
	const next = new URLSearchParams(search);
	const current = parseWorkspaceParams(search);
	if (patch.job !== undefined && patch.job !== current.job) {
		for (const key of ["tab", "confirm", "show", "resource", "find"]) next.delete(key);
	}
	for (const [key, value] of Object.entries(patch)) {
		if (value === null || value === false || value === undefined || value === "") next.delete(key);
		else next.set(key, value === true ? "1" : String(value));
	}
	return next;
}

/** The view state and its writer. See the file header. */
export function useWorkspaceParams(): WorkspaceParams & {
	set: (patch: WorkspacePatch, options?: { push?: boolean }) => void;
	/** The address of this view with a patch applied — for a real link (cmd-click, copy link). */
	hrefWith: (patch: WorkspacePatch) => string;
} {
	const router = useRouter();
	const pathname = usePathname();
	const search = useSearchParams();
	const parsed = useMemo(() => parseWorkspaceParams(new URLSearchParams(search.toString())), [search]);

	const hrefWith = useCallback(
		(patch: WorkspacePatch) => {
			const qs = patchWorkspaceParams(new URLSearchParams(search.toString()), patch).toString();
			return qs ? `${pathname}?${qs}` : pathname;
		},
		[pathname, search],
	);
	const set = useCallback(
		(patch: WorkspacePatch, options: { push?: boolean } = {}) => {
			const href = hrefWith(patch);
			if (options.push) router.push(href, { scroll: false });
			else router.replace(href, { scroll: false });
		},
		[hrefWith, router],
	);
	return { ...parsed, set, hrefWith };
}
