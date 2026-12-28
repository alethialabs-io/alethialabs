// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { ApprovalReviewSkeleton } from "@/components/approvals/approvals-skeleton";

/** Skeleton for a request's full review, in the shape it is about to be. */
export default function ApprovalReviewLoading() {
	return <ApprovalReviewSkeleton />;
}
