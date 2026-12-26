"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One step of the chain of custody (SPEC §4 "Chain"): a node on a vertical rule, the step's title,
// its time at the right, and a body. The node's style is never the only signal: each variant carries
// its state in words for a screen reader ("Step failed", "Break: drift starts here", "Not yet"). Used
// inside an `<ol>`; the rule is drawn by every step but the last.

import { cn } from "@repo/ui/utils";
import type { ReactNode } from "react";
import type { StepNode } from "./chain-model";

/** A chain step: node, title, time, body. */
export function ChainStep({
	node,
	icon,
	title,
	time,
	srState,
	last = false,
	children,
}: {
	node: StepNode;
	icon: ReactNode;
	title: ReactNode;
	time?: ReactNode;
	/** The step's state in words, for a screen reader. */
	srState: string;
	last?: boolean;
	children?: ReactNode;
}) {
	return (
		<li className="relative flex gap-4 pb-7 last:pb-0" data-node={node}>
			{last ? null : (
				<span
					aria-hidden
					className={cn(
						"absolute top-9 left-[15px] h-[calc(100%-2.25rem)] w-px",
						node === "ghost" ? "border-l border-dashed border-border-strong" : "bg-border-strong",
					)}
				/>
			)}
			<span
				aria-hidden
				className={cn(
					"relative flex size-8 shrink-0 items-center justify-center rounded-full [&_svg]:size-4",
					node === "done" && "border border-border-strong bg-background text-text-primary",
					node === "warn" && "border-2 border-text-primary bg-background text-text-primary",
					(node === "stop" || node === "break") && "bg-text-primary text-background",
					node === "ghost" && "border border-dashed border-border-strong bg-background text-text-tertiary",
				)}
			>
				{icon}
			</span>
			<div className="min-w-0 flex-1 pt-1">
				<div className="flex items-baseline justify-between gap-4">
					<p className={cn("text-ui-md font-medium", node === "ghost" ? "text-text-tertiary" : "text-text-primary")}>
						<span className="sr-only">{srState}: </span>
						{title}
					</p>
					{time ? <span className="shrink-0 text-ui-sm text-text-tertiary">{time}</span> : null}
				</div>
				{children ? <div className="mt-1 text-ui-md leading-relaxed text-text-secondary">{children}</div> : null}
			</div>
		</li>
	);
}

/** An in-chain text link (Show checks, Open receipt, Review the changes): a button styled as a link. */
export function ChainLink({ onClick, children }: { onClick: () => void; children: ReactNode }) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="text-text-primary underline decoration-border-strong underline-offset-4 transition-colors hover:decoration-text-primary focus-visible:outline-2 focus-visible:outline-ring"
		>
			{children}
		</button>
	);
}
