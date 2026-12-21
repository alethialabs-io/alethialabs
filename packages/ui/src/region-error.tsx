"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A client component: it reads its default words from `UiWordsProvider` (./ui-words). `onRetry` is a
// function, so a server component could never pass one anyway — a retry is a client concern.

import { CircleAlert } from "lucide-react";

import { Button } from "./button";
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "./empty";
import { cn } from "./utils";
import { useUiWords } from "./ui-words";

interface RegionErrorProps {
	/** What failed, in the reader's terms. Defaults to a generic "Couldn't load this". */
	title?: string;
	/** One line on what failed. Never a raw error message: those can carry server detail. */
	description?: string;
	/**
	 * Re-run the failed read. REQUIRED: a region error is a failed read, and a failed read can
	 * always be retried, so an error with nothing to press is a dead end this type refuses.
	 */
	onRetry: () => void;
	className?: string;
}

/**
 * The error render of ONE data region: a table, a panel, a card. Not a page.
 *
 * A read that failed must not look like a read that found nothing. Before this, a failed query
 * fell through to the region's empty state ("No results.", "No activity yet"), which tells the
 * viewer something false about their data. So this is built on the `EmptyState` primitives, to
 * sit in the same place at the same size, but with its own mark and copy and `data-state="error"`,
 * and it is announced (`role="alert"`) because it replaces content the viewer was waiting for.
 *
 * THE RULE — one answer per question:
 * - a data REGION that failed to load (a table, a panel, a list, a card) → `RegionError`;
 * - a whole ROUTE that failed or was not found → `ErrorState`, from `error.tsx` / `not-found.tsx`
 *   only. It renders the route's one heading, which is right for a boundary that replaces the
 *   page and wrong for a region inside it (a second `<h1>` under the breadcrumb);
 * - a TABLE does neither by hand: pass `query={q}` to `DataTable`, which renders this for a failed
 *   first load and keeps its rows behind a one-line notice for a failed refresh;
 * - an expected refusal (forbidden, not found, plan-gated) is its own render, and is not this.
 * `apps/console/tests/components/errors/error-state-placement.test.tsx` holds the console's
 * `ErrorState` imports to its half.
 *
 * @example
 * if (query.isError && query.data === undefined)
 *   return <RegionError title="Couldn't load runners" onRetry={() => query.refetch()} />;
 */
export function RegionError({
	title,
	description,
	onRetry,
	className,
}: RegionErrorProps) {
	const words = useUiWords();
	return (
		<Empty
			data-slot="region-error"
			data-state="error"
			role="alert"
			className={cn("p-6 md:p-6", className)}
		>
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<CircleAlert aria-hidden />
				</EmptyMedia>
				<EmptyTitle className="text-ui-lg">{title ?? words.regionErrorTitle}</EmptyTitle>
				<EmptyDescription className="text-ui-md leading-relaxed">
					{description ?? words.regionErrorDescription}
				</EmptyDescription>
			</EmptyHeader>
			<EmptyContent>
				<Button variant="outline" size="sm" onClick={onRetry}>
					{words.tryAgain}
				</Button>
			</EmptyContent>
		</Empty>
	);
}
