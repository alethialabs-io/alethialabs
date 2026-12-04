"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Review changes" on a git-managed board (GIT-G7b, #6937; canvas section 2).
//
// The UI-managed review is three steps — changes, plan, deploy — because there the console plans and
// deploys. Here the plan runs on the pull request, as its "Alethia plan" check, and a merge is what
// deploys (founder ruling, 2026-12-02), so the view is step one alone: what the staged changes are,
// each one revertible, with one sentence saying where they go. It docks where the UI review docks and
// gives way to the inspector the same way.

import { X } from "lucide-react";
import { useCallback, useEffect, useRef, type KeyboardEvent } from "react";
import { Button } from "@repo/ui/button";
import { SectionHeading } from "@repo/ui/section-heading";
import { forgetSecrets } from "@/components/design-project/canvas/inspector-shell/staged-operations";
import { useBoard } from "@/lib/canvas/store/canvas-store-provider";
import type { FieldChange } from "@/lib/canvas/store/types";
import { useFieldChanges, useOperations } from "@/lib/canvas/store/use-board";
import { revertChange } from "../review/revert-change";
import { ReviewChanges } from "../review/review-changes";

/** The staged changes of a git-managed board, docked on its right edge. */
export function GitReviewView({
	environmentName,
	path,
	onClose,
}: {
	environmentName: string;
	/** The design file the changes go into. */
	path: string;
	onClose: () => void;
}) {
	const board = useBoard();
	const fieldChanges = useFieldChanges();
	const operations = useOperations();
	const root = useRef<HTMLElement>(null);

	// Opening the view puts the keyboard in it.
	useEffect(() => {
		root.current?.focus();
	}, []);

	/** Escape closes the view, unless it belongs to a dialog opened from inside it. */
	const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		if (event.key !== "Escape" || event.defaultPrevented) return;
		if (
			event.target instanceof Element &&
			event.target.closest('[role="dialog"],[role="alertdialog"],[role="menu"]')
		) {
			return;
		}
		event.stopPropagation();
		onClose();
	};

	const revert = useCallback((change: FieldChange) => revertChange(board, change), [board]);
	const unstage = useCallback(
		(operationId: string) => {
			board.document.getState().unstageOperation(operationId);
			forgetSecrets(operationId);
		},
		[board],
	);

	return (
		<section
			ref={root}
			tabIndex={-1}
			aria-label="Review changes"
			data-testid="git-review-view"
			onKeyDown={onKeyDown}
			className="pointer-events-auto flex h-full w-full max-w-[560px] shrink-0 flex-col border-l border-border bg-card outline-none"
		>
			<div className="border-b border-border px-4 py-3">
				<SectionHeading
					title="Review changes"
					description={`${environmentName || "This environment"}: these changes go into ${path} as a pull request. The plan runs on the pull request.`}
					actions={
						<Button type="button" variant="ghost" size="icon-sm" aria-label="Close review" onClick={onClose}>
							<X aria-hidden className="size-4" />
						</Button>
					}
				/>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
				<ReviewChanges
					fieldChanges={fieldChanges}
					operations={operations}
					saved={[]}
					onRevert={revert}
					onUnstage={unstage}
					operationsRefusal={null}
				/>
			</div>
		</section>
	);
}
