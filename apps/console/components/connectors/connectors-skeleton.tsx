// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { SkeletonRoot } from "@/components/skeleton/skeleton-root";
import { ConnectionsTableSkeleton } from "@/components/connectors/connections-table";
import { ListToolbarSkeleton } from "@repo/ui/list-toolbar";

/**
 * The Connectors page while its reads are pending, drawn to the same metrics as what replaces it:
 * the one-row toolbar (search, the Kind and State facets, Add connection at the far right), then the
 * table — its header row, a 34px group row and 52px rows, Clouds then Source.
 */
export function ConnectorsSkeleton() {
	return (
		// `SkeletonRoot` (RUBRIC, "The skeleton rules", rule 1): the root says the region is pending.
		<SkeletonRoot data-skeleton="connectors" className="space-y-4">
			<ListToolbarSkeleton facets={2} actions={1} />
			<ConnectionsTableSkeleton />
		</SkeletonRoot>
	);
}
