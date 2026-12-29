"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The create page's region boundary: the form's reads (accounts, repositories, projects) failed.
// Replaces this region only, says nothing was created, and retries by re-reading the segment. English
// only, like every region boundary (tests/components/errors/route-boundaries.test.tsx).

import { useEffect, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@repo/ui/button";
import { ErrorState } from "@repo/ui/error-state";
import { captureException } from "@/lib/analytics/track";

/** Renders "Couldn't load the create form" with a retry that re-reads only this segment. */
export default function NewProjectError({
	error,
	reset,
}: {
	error: Error & { digest?: string };
	reset: () => void;
}) {
	const router = useRouter();
	const [retrying, startRetry] = useTransition();

	useEffect(() => {
		captureException(error, { boundary: "new-project", digest: error.digest });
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
			title="Couldn't load the create form"
			description="The accounts and repositories it fills in from did not load. Nothing was created."
			actions={
				<>
					<Button size="sm" pending={retrying} onClick={retry}>
						Try again
					</Button>
					{error.digest ? (
						<span className="basis-full select-all font-mono text-ui-xs text-text-tertiary">ref {error.digest}</span>
					) : null}
				</>
			}
		/>
	);
}
