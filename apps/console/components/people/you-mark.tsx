"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE CONSOLE'S ONE "THIS IS YOU" MARK. A name in a list (a member row, a requester, a decider) that
// belongs to the person reading it carries a small outlined "YOU" after it. It started as the members
// table's own markup; it lives here so the members table, the approvals inbox and the Jobs Approval tab
// draw it the same way. In a SENTENCE the console says "you" instead of the name ("Requested by you");
// this mark is for a name that stands on its own.
//
// Accessibility: the visible pill is hidden, and a screen reader hears the name followed by ", you"
// ("Dana Kim, you"), so the mark is read as part of the name rather than as a stray word.

import { cn } from "@repo/ui/utils";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

/** The outlined "YOU" after a name that is the reader's own, with its screen-reader wording. */
export function YouMark({ className }: { className?: string }) {
	const t = useTranslations("common.person");
	return (
		<>
			<span className="sr-only">{t("youSpoken")}</span>
			<span
				aria-hidden
				data-slot="you-mark"
				className={cn("shrink-0 rounded-full border px-1.5 py-px font-mono text-ui-3xs uppercase tracking-wide text-muted-foreground", className)}
			>
				{t("you")}
			</span>
		</>
	);
}

/** A name, marked with {@link YouMark} when it is the reader's. */
export function PersonName({ name, you, className }: { name: ReactNode; you: boolean; className?: string }) {
	return (
		<span className={cn("inline-flex items-center gap-1.5", className)} data-you={you || undefined}>
			{name}
			{you && <YouMark />}
		</span>
	);
}
