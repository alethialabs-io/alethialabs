"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHO CAN HELP, BY NAME (org settings design 2026-12-31, tokens Δ5 and Δ6). When the viewer lacks a
// verb the page needs, it says who holds it: "Dana Okoye and Rafael Costa have it." The names come
// from the route's permission read (`readServiceTokenPermissions`, which asks the PDP per member and
// names only to a viewer who may see members). This turns that answer into the message arguments.

import { useFormatLocale } from "@/components/i18n/primitive-words";
import type { PermissionHolders } from "@/lib/rpc/procedures/agents";

/**
 * The arguments a "{names} … have it" message takes. A type alias, not an interface: a translator's
 * values are a `Record<string, …>`, which an alias satisfies and an interface (no index signature)
 * does not.
 */
export type HolderPhrase = {
	/** The names as one phrase: "Dana Okoye and Rafael Costa", or "A, B, C" when more follow. */
	names: string;
	/** How many more hold it than are named. */
	more: number;
	/** Everyone who holds it, for the verb's number ("has" / "have"). */
	total: number;
};

/**
 * The phrase for `holders`, or null when nobody can be named (the viewer may not see member names, or
 * nobody holds the verb): the caller then says the sentence without names. With nobody beyond the
 * named, the names are joined as a list in the interface language; with more, by commas, because the
 * message adds "and N others" itself.
 */
export function useHolderPhrase(holders: PermissionHolders | null): HolderPhrase | null {
	const locale = useFormatLocale();
	if (!holders || holders.names.length === 0) return null;
	const names =
		holders.more === 0
			? new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(holders.names)
			: holders.names.join(", ");
	return { names, more: holders.more, total: holders.names.length + holders.more };
}
