"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The region boundary for billing, nearer than the settings boundary so its copy can say nothing was charged (polish-wave spec §4, #7741). A failure below this
// segment replaces this region only: the shell, the sidebar and every other page stay mounted, so
// one region's failure no longer takes the whole org page with it. Copy, retry and `ref` follow
// the region form every data-region boundary shares; `tests/components/errors/` holds the form.

import { useEffect, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button } from "@repo/ui/button";
import { ErrorState } from "@repo/ui/error-state";
import { captureException } from "@/lib/analytics/track";

/** Renders billing, nearer than the settings boundary so its copy can say nothing was charged when it fails, with a retry that re-reads only this segment. */
export default function BillingError({
	error,
	reset,
}: {
	error: Error & { digest?: string };
	reset: () => void;
}) {
	const router = useRouter();
	const t = useTranslations("billingSettings.error");
	const [retrying, startRetry] = useTransition();

	useEffect(() => {
		captureException(error, { boundary: "billing", digest: error.digest });
	}, [error]);

	/** Re-fetches this segment's server data, then re-renders it in place of the error. */
	function retry() {
		startRetry(() => {
			router.refresh();
			reset();
		});
	}

	return (
		<ErrorState
			title={t("title")}
			description={t("description")}
			actions={
				<>
					<Button size="sm" pending={retrying} onClick={retry}>
						{t("retry")}
					</Button>
					{error.digest ? (
						<span className="basis-full select-all font-mono text-ui-xs text-text-tertiary">
							{t("ref", { digest: error.digest })}
						</span>
					) : null}
				</>
			}
		/>
	);
}
