"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE DIGEST BOX (approvals final design 2026-12-26 §3, §10): the first eight characters of the plan
// (or the change) a request is bound to, on every decision surface, always mono, always 4 + 4, in the
// same place. "How to compare" opens BESIDE the box, so the digest stays in view while it is read:
// the line the agent printed, the same eight characters marked, and — for a second person — who to ask.
//
// It flashes when `A` is pressed too soon after a request opens, or on a request whose Approve lives in
// the full review: the eye goes to the thing that has to be compared before approving.

import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";
import { cn } from "@repo/ui/utils";
import { CircleHelp } from "lucide-react";
import { useTranslations } from "next-intl";

/** `91fe3a07` as `91fe 3a07`. */
export function digestGroups(prefix: string): string {
	const eight = prefix.slice(0, 8);
	return `${eight.slice(0, 4)} ${eight.slice(4)}`;
}

/** The props of {@link ApprovalDigest}. */
export interface ApprovalDigestProps {
	/** The digest's first eight characters. */
	prefix: string;
	/** What showed the requester the digest: the agent's or the credential's name. */
	via: string;
	/** Still waiting (compare it) or decided (the record of what it was bound to). */
	pending: boolean;
	/** The viewer may decide: without that there is nothing to compare, so no "How to compare". */
	canDecide: boolean;
	/** The viewer did not start it and is the second person: they compare with the requester. */
	requesterName: string | null;
	secondPerson: boolean;
	/** Briefly draw the eye here. */
	flash?: boolean;
	className?: string;
}

/** The digest box, with its "How to compare" popover while the request waits. */
export function ApprovalDigest({ prefix, via, pending, canDecide, requesterName, secondPerson, flash = false, className }: ApprovalDigestProps) {
	const t = useTranslations("approvals.digest");
	const groups = digestGroups(prefix);
	return (
		<section
			aria-label={t("label")}
			data-slot="approval-digest"
			data-flash={flash || undefined}
			className={cn(
				"rounded-md border bg-surface p-4 transition-shadow duration-[var(--dur-2)]",
				flash && "ring-2 ring-foreground",
				className,
			)}
		>
			<div className="flex items-center justify-between gap-2">
				<span className="text-ui-sm text-text-secondary">{t("label")}</span>
				{pending && canDecide ? (
					<Popover>
						<PopoverTrigger className="inline-flex items-center gap-1 text-ui-sm text-text-secondary hover:text-text-primary">
							<CircleHelp aria-hidden className="size-3.5" />
							{t("howToCompare")}
						</PopoverTrigger>
						<PopoverContent side="left" align="start" className="w-80 space-y-2 text-ui-sm">
							<p className="text-text-primary">{secondPerson ? t("helpSecond", { name: requesterName ?? t("theRequester") }) : t("helpSelf", { via })}</p>
							<p className="rounded border bg-surface-sunken px-2 py-1.5 font-mono text-ui-xs text-text-secondary">
								{t.rich("printedLine", {
									digest: () => <mark className="bg-foreground px-0.5 text-background">{prefix.slice(0, 8)}</mark>,
								})}
							</p>
							<p className="text-text-secondary">{t("helpEnd")}</p>
						</PopoverContent>
					</Popover>
				) : null}
			</div>
			<p className="mt-2 font-mono text-display-xs tracking-[0.2em] text-text-primary">
				{groups}
			</p>
			<p className="mt-2 text-ui-sm text-text-secondary">
				{!pending ? t("bound") : canDecide ? (secondPerson ? t("captionSecond", { name: requesterName ?? t("theRequester") }) : t("captionSelf", { via })) : t("captionViewer", { via })}
			</p>
		</section>
	);
}
