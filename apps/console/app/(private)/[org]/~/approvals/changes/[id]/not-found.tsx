"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The access change review route's own not-found (approvals final design 2026-12-26 §10, "Link to a request you
// can't see"). `page.tsx` throws to it for an id that cannot be a request and for one whose read answers
// that the person may not see it — and those read the SAME, by design: the words never say which. The
// one way on is the inbox. A `not-found` file receives no params, so the organization is read from the
// address.

import { Button } from "@repo/ui/button";
import { EmptyState } from "@repo/ui/empty";
import { Lock } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { approvalsPath } from "@/lib/approvals/paths";

/** "This request isn't available", and the way back to the inbox. */
export default function AccessChangeReviewNotFound() {
	const { org } = useParams<{ org: string }>();
	const t = useTranslations("approvals.pane");
	return (
		<EmptyState
			data-state="not-available"
			icon={<Lock />}
			level={2}
			title={t("unavailableTitle")}
			description={t("unavailableDescription")}
			action={
				<Button variant="outline" size="sm" nativeButton={false} render={<Link href={approvalsPath(org)} />}>
					{t("goToApprovals")}
				</Button>
			}
		/>
	);
}
