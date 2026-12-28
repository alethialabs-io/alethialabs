// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type React from "react";
import { readReviewOpening } from "@/components/approvals/approvals-prefetch";
import { ReviewOpeningProvider } from "@/components/approvals/review-opening";
import { getQueryClient } from "@/lib/query/client";

/**
 * The full review's layout: how this request opens (`readReviewOpening` — its band, its note, whether
 * it waits) for the route's skeleton, which renders under it (`components/approvals/review-opening.tsx`
 * says why a layout). It reads through the page's own query client and key, so the page reads nothing
 * twice.
 */
export default async function ApprovalReviewLayout({
	children,
	params,
}: {
	children: React.ReactNode;
	params: Promise<{ id: string }>;
}) {
	const { id } = await params;
	const opening = await readReviewOpening(getQueryClient(), id);
	return <ReviewOpeningProvider opening={opening}>{children}</ReviewOpeningProvider>;
}
