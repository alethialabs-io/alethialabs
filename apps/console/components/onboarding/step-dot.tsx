// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { cn } from "@repo/ui/utils";
import { Check } from "lucide-react";

/** How a step reads at a glance. */
export type StepDotState = "done" | "current" | "running" | "failed" | "todo";

/**
 * The 18px circle in front of a step, read by shape, never by hue: done is a filled ink circle with
 * a check, the current step a ring in primary ink, a running step that ring with a blinking centre
 * dot (the live status's blink, held still under reduced motion), a failed one the ring with "!",
 * and a later step a faint ring. `number` prints the step's position inside a ring that is not done.
 * The state is said in words by the row beside it; `label` names it for a screen reader when not.
 */
export function StepDot({
	state,
	number,
	label,
	className,
}: {
	state: StepDotState;
	number?: number;
	label?: string;
	className?: string;
}) {
	const ring = "inline-flex size-[18px] shrink-0 items-center justify-center rounded-full";
	if (state === "done") {
		return (
			<span className={cn(ring, "bg-ink text-ink-foreground", className)} aria-label={label} role={label ? "img" : undefined}>
				<Check className="size-[11px]" strokeWidth={3} aria-hidden />
			</span>
		);
	}
	if (state === "running") {
		return (
			<span className={cn(ring, "border-[1.5px] border-text-primary", className)} aria-label={label} role={label ? "img" : undefined}>
				{/* The live status blink (`alethia-blink`, packages/brand/src/tokens.css); still under reduced motion. */}
				<span className="size-1.5 rounded-full bg-text-primary animate-[alethia-blink_1.4s_linear_infinite] motion-reduce:animate-none" />
			</span>
		);
	}
	if (state === "failed") {
		return (
			<span
				className={cn(ring, "border-[1.5px] border-text-primary font-mono text-ui-2xs font-bold text-text-primary", className)}
				aria-label={label}
				role={label ? "img" : undefined}
			>
				<span aria-hidden>!</span>
			</span>
		);
	}
	return (
		<span
			className={cn(
				ring,
				"border-[1.5px] font-mono text-ui-2xs",
				state === "current" ? "border-text-primary text-text-primary" : "border-border-strong text-text-tertiary",
				className,
			)}
			aria-hidden={label ? undefined : true}
			aria-label={label}
			role={label ? "img" : undefined}
		>
			{number}
		</span>
	);
}
