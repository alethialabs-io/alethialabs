"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE REQUESTER'S NOTE (approvals final design 2026-12-26 §3, §10). Agent-written text, UNTRUSTED: it
// is rendered as a plain text node (React escapes it; no HTML, no markdown, no links are made from it),
// inside a dashed box labelled with who wrote it and "unverified". The ⓘ explains what that means:
// Alethia checks nothing in it, and what would run is read from the plan job, never from this text.

import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";
import { cn } from "@repo/ui/utils";
import { Info } from "lucide-react";
import { useTranslations } from "next-intl";

/** The dashed, labelled note box. Renders nothing for an empty note. */
export function ApprovalNote({ note, via, className }: { note: string | null; via: string; className?: string }) {
	const t = useTranslations("approvals.note");
	if (!note) return null;
	return (
		<figure data-slot="approval-note" data-untrusted className={cn("rounded-md border border-dashed p-4", className)}>
			<figcaption className="flex items-center justify-between gap-2 font-mono text-ui-2xs uppercase tracking-wide text-text-secondary">
				{/* "Note from Claude Code", as the mockup's `.note .nh` words it, on one line: a long app name is
				    cut with an ellipsis rather than wrapping the label in the narrow side column (re-audit 2). */}
				<span className="min-w-0 truncate" title={t("from", { via })}>
					{t("from", { via })}
				</span>
				<Popover>
					<PopoverTrigger className="inline-flex shrink-0 items-center gap-1 uppercase hover:text-text-primary" aria-label={t("whatUnverified")}>
						{t("unverified")}
						<Info aria-hidden className="size-3" />
					</PopoverTrigger>
					<PopoverContent side="left" align="start" className="w-72 space-y-2 text-ui-sm normal-case tracking-normal">
						<p className="text-text-primary">{t("helpWho", { via })}</p>
						<p className="text-text-secondary">{t("helpChecks")}</p>
					</PopoverContent>
				</Popover>
			</figcaption>
			<blockquote className="mt-2 whitespace-pre-wrap break-words text-ui-md text-text-primary">{note}</blockquote>
		</figure>
	);
}
