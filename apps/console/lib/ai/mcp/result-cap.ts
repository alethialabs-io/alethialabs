// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The size cap on the unbounded documents a read tool answers: a drift list, a cloud account's
// inventory, a plan's verify report. Each grows with the account, not with the question, and one
// answer of a few megabytes is more than a model's context holds — the call that read it is the call
// that loses the conversation (agent-path QA, 2026-12-24; `get_job_logs` has the same cap, #9945).
//
// A capped document keeps its shape: lists are cut to a leading part, never a field dropped, so the
// caller reads the same schema with fewer items, and is told how many were left out and where the
// whole document is (the console page). The budget counts UTF-8 bytes of the JSON, the unit a
// transport and a context window both pay in.

import type { z } from "zod";

/** The most UTF-8 bytes of JSON one capped document answers with: about 16k tokens. */
export const RESULT_FIELD_BYTES = 64 * 1024;

/** A JSON value, as the read tools answer documents another module owns. */
type Json = z.output<ReturnType<typeof z.json>>;

/** The UTF-8 size of `value` as JSON. */
export function jsonBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

/** A list cut to fit, and how many of its items were left out. */
export interface CappedList<T> {
	items: T[];
	omitted: number;
}

/**
 * The longest leading part of `items` whose JSON array fits in `budget` bytes. Order is kept, so a
 * caller that sorted the list (worst first, newest first) keeps the part it sorted to the front.
 */
export function capList<T>(items: readonly T[], budget: number = RESULT_FIELD_BYTES): CappedList<T> {
	const kept: T[] = [];
	let used = 2; // "[]"
	for (const item of items) {
		const size = jsonBytes(item) + (kept.length > 0 ? 1 : 0);
		if (used + size > budget) break;
		kept.push(item);
		used += size;
	}
	return { items: kept, omitted: items.length - kept.length };
}

/** A JSON object cut to fit, and how many items of its lists were left out. */
export interface CappedObject {
	doc: Record<string, Json>;
	omitted: number;
}

/**
 * `doc` with its top-level lists cut so the whole fits in `budget` bytes. The lists are filled
 * round-robin — the first item of each, then the second of each — so no list is emptied to make room
 * for another, and each keeps a leading part. A list stops at its first item that does not fit. Every
 * field that is not a list is kept whole; when those alone exceed the budget, every list is emptied.
 */
export function capObjectLists(doc: Readonly<Record<string, Json>>, budget: number = RESULT_FIELD_BYTES): CappedObject {
	if (jsonBytes(doc) <= budget) return { doc: { ...doc }, omitted: 0 };
	const lists = Object.entries(doc).flatMap(([key, value]) => (Array.isArray(value) ? [{ key, value }] : []));
	const kept = new Map<string, Json[]>(lists.map(({ key }) => [key, []]));
	const shell = (): Record<string, Json> =>
		Object.fromEntries(Object.entries(doc).map(([key, value]) => [key, kept.get(key) ?? value]));
	let used = jsonBytes(shell());
	const open = new Set(lists.map(({ key }) => key));
	for (let i = 0; open.size > 0; i++) {
		for (const { key, value } of lists) {
			if (!open.has(key)) continue;
			const list = kept.get(key) ?? [];
			if (i >= value.length) {
				open.delete(key);
				continue;
			}
			const size = jsonBytes(value[i]) + (list.length > 0 ? 1 : 0);
			if (used + size > budget) {
				open.delete(key);
				continue;
			}
			list.push(value[i]);
			used += size;
		}
	}
	const total = lists.reduce((n, { value }) => n + value.length, 0);
	const taken = lists.reduce((n, { key }) => n + (kept.get(key)?.length ?? 0), 0);
	return { doc: shell(), omitted: total - taken };
}
