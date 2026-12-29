"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { CopyButton } from "./copy-button";
import { cn } from "./utils";

/**
 * One shell command with a `$` prompt and a copy button — the terminal twin of a console action,
 * shown beside it. The prompt is not selectable, so a manual copy takes only the command.
 *
 * `wrap` lets a long command break across lines (a narrow panel); otherwise it stays on one line
 * and truncates, and the copy button still copies all of it.
 */
export function CommandLine({
	command,
	wrap = false,
	copyLabel,
	copyConfirmMs,
	className,
}: {
	command: string;
	wrap?: boolean;
	/** The copy button's name; defaults to CopyButton's own. */
	copyLabel?: string;
	/** How long the copy button's check stays, in ms; defaults to CopyButton's own. */
	copyConfirmMs?: number;
	className?: string;
}) {
	return (
		<div
			data-slot="command-line"
			className={cn(
				"flex min-w-0 gap-2 rounded-[3px] border border-border bg-surface-sunken pr-1 pl-2.5 font-mono text-text-secondary",
				wrap ? "items-start py-1.5 text-ui-xs" : "h-8 items-center text-ui-sm",
				className,
			)}
		>
			<span aria-hidden className="select-none text-text-tertiary">
				$
			</span>
			<code
				className={cn(
					"min-w-0 flex-1 text-text-primary",
					wrap ? "break-words whitespace-normal leading-relaxed" : "truncate whitespace-nowrap",
				)}
			>
				{command}
			</code>
			<CopyButton
				text={command}
				label={copyLabel}
				confirmMs={copyConfirmMs}
				className="flex size-6 shrink-0 items-center justify-center text-text-tertiary"
			/>
		</div>
	);
}
