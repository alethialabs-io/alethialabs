// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { JobsFocusSkeleton } from "@/components/jobs/jobs-skeleton";

/**
 * Instant skeleton for a job as a page: the list's rail and the pane's own loading form, inside the
 * workspace's frame (components/jobs/workspace/layout.ts), so the swap does not shift.
 *
 * It wraps this segment ALONE because the list's page and skeleton live in the `(list)` route
 * group (#6350): directly under `~/jobs/`, the list's skeleton was what a job painted first.
 */
export default function JobDetailLoading() {
	return <JobsFocusSkeleton />;
}
