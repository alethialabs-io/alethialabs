// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type React from "react";
import { readDefaultOpening } from "@/components/jobs/jobs-prefetch";
import { PaneOpeningProvider } from "@/components/jobs/workspace/pane-opening";
import { getQueryClient } from "@/lib/query/client";

/**
 * The jobs list's layout: how the default view's job opens (`readDefaultOpening`), for the route's
 * skeleton, which renders under it. The list opens the top attention job beside itself from the first
 * paint (components/jobs/workspace/auto-open.ts), so its skeleton draws that pane's loading form
 * rather than an empty column that a two-column page then fills (RUBRIC B2). A layout because a
 * `loading.tsx` reads no data (components/jobs/workspace/pane-opening.tsx says why).
 */
export default async function JobsListLayout({ children }: { children: React.ReactNode }) {
	const opening = await readDefaultOpening(getQueryClient());
	return <PaneOpeningProvider opening={opening}>{children}</PaneOpeningProvider>;
}
