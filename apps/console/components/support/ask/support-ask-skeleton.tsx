// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// No "use client": this renders from the route's `loading.tsx` (a server component) and from
// `SupportAskChat` before it hydrates, and must be importable from both.

import { useTranslations } from "next-intl";
import { Skeleton } from "@repo/ui/skeleton";
import { SkeletonRoot } from "@/components/skeleton/skeleton-root";

/**
 * The starter prompts' widths, one per suggestion chip the page opens on. The chips are `size="sm"`
 * outline buttons (32px), and their text is the support chat's own, which this file does not import
 * (it is private to `support-ask-chat.tsx`) — so the widths stand in for it.
 */
const SUGGESTION_WIDTHS = ["w-64", "w-72", "w-40"] as const;

/**
 * The Ask-AI conversation's pending state, in the shape the page opens on (G-18). A new conversation
 * has no messages: it opens on the "Try one of these:" line and a row of suggestion chips at the top
 * of the conversation area (`AgentChat`'s empty state, padded `p-4`), and the composer docked at the
 * bottom under a rule (`border-t p-3`): the prompt box at its `min-h-16` floor over its footer row
 * with the send button. Synchronous, on `SkeletonRoot`, with no width of its own (RUBRIC, "The
 * skeleton rules"). The frame is the caller's, through `className`: the route's `loading.tsx` draws
 * the page's full-height column, the chat draws it inside the column the page already drew.
 */
export function SupportAskSkeleton({ className }: { className: string }) {
	const t = useTranslations("support.ask");
	return (
		<SkeletonRoot className={className}>
			<div className="min-h-0 flex-1 p-4">
				<div className="space-y-3">
					<p className="text-sm text-muted-foreground">{t("tryThese")}</p>
					<div className="flex flex-nowrap items-center gap-2 overflow-hidden py-1">
						{SUGGESTION_WIDTHS.map((w) => (
							<Skeleton key={w} className={`h-8 ${w} shrink-0 rounded-none`} />
						))}
					</div>
				</div>
			</div>
			<div className="border-t border-border p-3">
				<div className="border border-border">
					<Skeleton className="h-16 w-full rounded-none" />
					<div className="flex justify-end p-1">
						<Skeleton className="size-8 rounded-none" />
					</div>
				</div>
			</div>
		</SkeletonRoot>
	);
}
