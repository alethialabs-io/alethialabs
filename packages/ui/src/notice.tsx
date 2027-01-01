"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A persistent message about one region of a page (SPEC §2 rows 6, 9, 14, 23, 24; #10094): a dialog's
// failure above its footer, "3 of 5 changed", "Maya changed this 1 min ago", "You can view connectors
// but not change them", "Couldn't refresh. Showing data from 14:02." It stays until the fact it states
// stops being true. It replaces `Alert variant="destructive"` and the hand-written refresh notices.
//
// Roles (SPEC §6 a11y 2): `role="status"` by default. Only a PROBLEM that an action just raised is
// `role="alert"` (`raised`), because a notice that renders on page load and announces assertively on
// every mount is noise, which is what the audit found in 79 hand-placed alerts.

import { XIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "./button";
import { useUiWords } from "./ui-words";
import { cn } from "./utils";

/** What the notice is about: a fact (`info`), something that failed (`problem`), a state that holds (`condition`). */
export type NoticeTone = "info" | "problem" | "condition";

/** The single action a notice may carry. */
export interface NoticeAction {
	label: string;
	onSelect: () => void;
	/** Shows the button's pending state (its own verb in `pendingLabel` is the button's business). */
	pending?: boolean;
}

/** Props for {@link Notice}. */
export interface NoticeProps {
	tone?: NoticeTone;
	/** The sentence(s): one stating the fact, one on its effect or the next step (SPEC §4). */
	children: ReactNode;
	/** The support reference of an unexpected failure, on its own selectable mono line. */
	reference?: string;
	/** At most one action: Retry, Show latest, Reload. */
	action?: NoticeAction;
	/** Makes the notice dismissible. Omit for a condition the person cannot wish away. */
	onDismiss?: () => void;
	/** True when an action the person just took raised this problem: then, and only then, `role="alert"`. */
	raised?: boolean;
	className?: string;
}

/** The status-dot tier per tone: grayscale shape, never a hue. */
const DOT: Record<NoticeTone, string> = {
	info: "vx-status--idle",
	problem: "vx-status--failed",
	condition: "vx-status--caution",
};

/** A region-level persistent message, with at most one action and an optional dismiss. */
export function Notice({ tone = "info", children, reference, action, onDismiss, raised = false, className }: NoticeProps) {
	const words = useUiWords();
	const role = tone === "problem" && raised ? "alert" : "status";
	return (
		<div
			role={role}
			data-slot="notice"
			data-tone={tone}
			className={cn(
				"flex items-start gap-3 rounded-md border py-2.5 pr-2.5 pl-3.5 text-ui-md",
				tone === "problem"
					? "border-[color:var(--border-strong)] bg-[var(--signal-critical-surface)]"
					: "border-border bg-card",
				className,
			)}
		>
			<span aria-hidden="true" className={cn("vx-status mt-1.5", DOT[tone])}>
				<span className="vx-status__dot" />
			</span>
			<div className="min-w-0 flex-1">
				<div className="text-text-primary">{children}</div>
				{reference ? (
					<span data-slot="notice-reference" className="mt-0.5 block select-all font-mono text-ui-xs text-pretty text-text-secondary">
						{words.referenceLabel} {reference} · {words.referenceHelp}
					</span>
				) : null}
				{action ? (
					<div className="mt-2">
						<Button type="button" variant="outline" size="xs" pending={action.pending} onClick={action.onSelect}>
							{action.label}
						</Button>
					</div>
				) : null}
			</div>
			{onDismiss ? (
				<button
					type="button"
					data-slot="notice-dismiss"
					aria-label={words.dismiss}
					onClick={onDismiss}
					className="flex size-6 shrink-0 items-center justify-center rounded-md text-text-tertiary hover:bg-accent hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring"
				>
					<XIcon aria-hidden="true" className="size-3.5" />
				</button>
			) : null}
		</div>
	);
}
