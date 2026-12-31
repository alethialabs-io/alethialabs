// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { ClusterRecordSkeleton } from "@/components/clusters/cluster-record";

/**
 * Skeleton for one cluster's page, in the shape of the record it is about to be: the toolbar, the
 * main column and the Details column. Synchronous — it reads nothing, so nothing paints before it.
 */
export default function ClusterLoading() {
	return <ClusterRecordSkeleton />;
}
