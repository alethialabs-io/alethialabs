// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { AccessChangeReviewSkeleton } from "@/components/approvals/approvals-skeleton";

/** Skeleton for an access change's full review: the one bordered card it is about to be. */
export default function AccessChangeReviewLoading() {
	return <AccessChangeReviewSkeleton />;
}
