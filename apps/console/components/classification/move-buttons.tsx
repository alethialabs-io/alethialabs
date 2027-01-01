// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The keyboard way to reorder a dimension or a value (F-29). Drag-to-reorder is pointer-only, so each
// value row's menu and the dimension header's menu also carry "Move up" / "Move down" (org settings
// design 2026-12-31, classification Δ6). Both write the full new order this returns through the same
// reorder mutation the drop does.

/** `ids` with `id` moved `by` places (-1 up, +1 down); unchanged when that would leave the list. */
export function movedBy(ids: readonly string[], id: string, by: -1 | 1): string[] {
	const from = ids.indexOf(id);
	const to = from + by;
	if (from < 0 || to < 0 || to >= ids.length) return [...ids];
	const next = [...ids];
	next.splice(from, 1);
	next.splice(to, 0, id);
	return next;
}
