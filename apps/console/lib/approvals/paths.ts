// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approvals page's address, with no server imports, so a client component (a plan's job page)
// can link a waiting request to the sheet where a person decides it.

import { SELECTION_PARAM } from "@/lib/query/view-url-params";

/**
 * The console path a person opens to decide approval `id` in org `orgSlug`: the approvals list with
 * that approval's decision sheet open (`?selected=<id>`, the list standard's selected-row param). The
 * org is in the path, so the link lands in the right org whichever one the person last used (G1).
 * With no `id`, the list itself.
 */
export function approvalsPath(orgSlug: string, id?: string): string {
	const base = `/${encodeURIComponent(orgSlug)}/~/approvals`;
	return id ? `${base}?${SELECTION_PARAM}=${encodeURIComponent(id)}` : base;
}
