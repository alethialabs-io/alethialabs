"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The result of an explicit save, beside the button that saved it (SPEC §2 row 1; #10094). A form whose
// result is the value it shows needs no toast: "Saved" next to Save, until the next edit, says it in
// the place the person is looking. It is a `role="status"` region that exists from the first render,
// so a screen reader hears each change without focus moving.

import { useCallback, useMemo, useState } from "react";

import { INLINE_STROKE, MarkGlyph } from "./spinner";
import { useUiWords } from "./ui-words";
import { cn } from "./utils";

/** Where an explicit save is in its lifecycle. */
export type InlineStatusState = "idle" | "pending" | "saved" | "failed";

/** What a form holds to drive an {@link InlineStatus}; `useActionMutation`'s `outcome: { on: "inline" }` takes it. */
export interface InlineStatusHandle {
	state: InlineStatusState;
	/** The failure sentence, when `state` is `failed`. */
	message: string | null;
	/** The save started. */
	pending: () => void;
	/** The save landed. */
	saved: () => void;
	/** The save failed; `message` says what did not happen and what to do. */
	failed: (message: string) => void;
	/** Back to nothing: call it on the next edit, so "Saved" never describes a value that changed. */
	reset: () => void;
}

/** The state behind one {@link InlineStatus}. Stable callbacks, so it can sit in a dependency list. */
export function useInlineStatus(): InlineStatusHandle {
	const [state, setState] = useState<InlineStatusState>("idle");
	const [message, setMessage] = useState<string | null>(null);
	const pending = useCallback(() => {
		setState("pending");
		setMessage(null);
	}, []);
	const saved = useCallback(() => {
		setState("saved");
		setMessage(null);
	}, []);
	const failed = useCallback((sentence: string) => {
		setState("failed");
		setMessage(sentence);
	}, []);
	const reset = useCallback(() => {
		setState("idle");
		setMessage(null);
	}, []);
	return useMemo(
		() => ({ state, message, pending, saved, failed, reset }),
		[state, message, pending, saved, failed, reset],
	);
}

/** Props for {@link InlineStatus}. */
export interface InlineStatusProps {
	/** Pass the handle from {@link useInlineStatus}, or a state and message directly. */
	status?: Pick<InlineStatusHandle, "state" | "message">;
	state?: InlineStatusState;
	message?: string | null;
	/** Overrides the provider's "Saving…". */
	pendingLabel?: string;
	/** Overrides the provider's "Saved". */
	savedLabel?: string;
	className?: string;
}

/**
 * "Saving…", "Saved" or the failure sentence, beside the control. The failed state is told apart by
 * its text and a square marker, never by colour alone. Idle renders the empty region, so the first
 * change is announced.
 */
export function InlineStatus({ status, state, message, pendingLabel, savedLabel, className }: InlineStatusProps) {
	const words = useUiWords();
	const current = status?.state ?? state ?? "idle";
	const sentence = status?.message ?? message ?? null;
	return (
		<span
			role="status"
			data-slot="inline-status"
			data-state={current}
			className={cn("inline-flex min-h-5 items-center gap-1.5 text-ui-sm text-text-secondary", className)}
		>
			{current === "pending" ? (
				<>
					<MarkGlyph aria-hidden="true" className="size-3.5" bracketStroke={INLINE_STROKE} />
					{pendingLabel ?? words.saving}
				</>
			) : null}
			{current === "saved" ? (
				<>
					<span aria-hidden="true" className="vx-status vx-status--active">
						<span className="vx-status__dot" />
					</span>
					{savedLabel ?? words.saved}
				</>
			) : null}
			{current === "failed" && sentence ? (
				<span className="inline-flex items-center gap-1.5 text-text-primary">
					<span aria-hidden="true" data-slot="inline-status-marker" className="size-2 shrink-0 bg-[var(--signal-critical)]" />
					{sentence}
				</span>
			) : null}
		</span>
	);
}
