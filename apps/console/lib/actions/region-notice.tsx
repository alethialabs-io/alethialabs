// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

// A failure that belongs to a dialog or a form region rather than to a toast (feedback system, #10094;
// SPEC §2 row 6). A dialog's confirm failed for a reason that is not the person's: the dialog stays
// open, and the problem sits above its footer with Retry and the support reference, until it is retried
// or the dialog closes. `useActionMutation({ region })` writes here instead of raising a toast.

import { useUiWords } from "@repo/ui/ui-words";
import { Notice } from "@repo/ui/notice";
import { type ReactNode, useCallback, useMemo, useState } from "react";

/** What a region shows about the failure. */
export interface RegionProblem {
	/** The sentence: what did not happen, and what to do. */
	say: string;
	/** The support reference of an unexpected failure. */
	reference?: string;
	/** Run the action again, when that is safe. */
	retry?: () => void;
}

/** The state behind one {@link RegionNotice}; pass it to `useActionMutation` as `region`. */
export interface RegionNoticeHandle {
	problem: RegionProblem | null;
	show: (problem: RegionProblem) => void;
	clear: () => void;
}

/** A region's failure state, with stable callbacks. Clear it when the dialog closes or is retried. */
export function useRegionNotice(): RegionNoticeHandle {
	const [problem, setProblem] = useState<RegionProblem | null>(null);
	const show = useCallback((next: RegionProblem) => setProblem(next), []);
	const clear = useCallback(() => setProblem(null), []);
	return useMemo(() => ({ problem, show, clear }), [problem, show, clear]);
}

/**
 * The region's failure, as a raised problem notice (`role="alert"`, because the person's own action
 * raised it). Renders nothing while there is none. Retry clears the notice before running again.
 *
 * `context` is a sentence said first, naming what did not change and what still holds ("A request
 * still stays open for 1 hour: …"), for a region where several controls share one notice. `retry={false}`
 * drops the Retry button where the region's own confirm already repeats the action (a dialog's
 * footer), so one action is never offered by two buttons.
 */
export function RegionNotice({
	handle,
	className,
	context,
	retry: offerRetry = true,
}: {
	handle: RegionNoticeHandle;
	className?: string;
	context?: ReactNode;
	retry?: boolean;
}) {
	const words = useUiWords();
	const { problem, clear } = handle;
	if (!problem) return null;
	const retry = offerRetry ? problem.retry : undefined;
	return (
		<Notice
			tone="problem"
			raised
			reference={problem.reference}
			className={className}
			action={
				retry
					? {
							label: words.retry,
							onSelect: () => {
								clear();
								retry();
							},
						}
					: undefined
			}
		>
			{context ? (
				<>
					<span className="font-medium">{context}</span> {problem.say}
				</>
			) : (
				problem.say
			)}
		</Notice>
	);
}
