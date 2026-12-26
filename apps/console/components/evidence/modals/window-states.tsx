"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A window's own states (MODALS.md R8): the header still names the object, and the body says why
// there is nothing to show. The windows that read their own data (History, the chain read) add a
// skeleton and a `RegionError` here as those reads ship.

import { EmptyState } from "@repo/ui/empty";

/** Nothing to show in this window yet, and why. */
export function WindowEmpty({ title, description }: { title: string; description: string }) {
	return <EmptyState level={3} title={title} description={description} className="border-0 py-10" />;
}
