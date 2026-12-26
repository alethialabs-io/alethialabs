"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE ONE WAY TO RAISE A TOAST (#10094; spec: management/design/feedback-system-2026-12-26/SPEC.md).
//
// A toast is legal for exactly three jobs, and this module has one function for each, plus the problem
// case. Everything else has a better surface (SPEC §2): a result the screen already shows needs nothing,
// a fixable failure goes under its field, a condition goes in the system banner.
//
//   notify.done(say, { subject, view? })        row 3 / 10 / 12: it worked, and the result is elsewhere
//   notify.undoable(say, { subject, undo })     row 2: a removal the control cannot reverse in place
//   notify.problem(say, { subject, retry?, check?, ref?, view? })   rows 7 / 8 / 12: a one-click action failed, or your job did
//   notify.afterNavigation(…)                   any of the above, shown once after a hard navigation
//
// What the module decides so no caller can:
//   · DURATIONS. done 5 s, undo 8 s, a problem stays until dismissed. Callers cannot pass one (and
//     `pnpm check:feedback` F4 refuses a `duration:` beside a notify call).
//   · DE-DUPLICATION. The toast's id is its `subject`: a second toast about the same subject replaces
//     the first in place, so Retry after a second failure never stacks two identical errors.
//   · PAUSING. The countdown stops while the pointer is over the stack, while any toast holds focus and
//     while the tab is hidden (WCAG 2.2.1). The timer is ours, not sonner's, so all three are one rule.
//   · ONE ACTION. Undo, Retry, Check or View, never two; plus the close button.
//   · ROLES. A problem is `role="alert"`; everything else is `role="status"`. Nothing takes focus.
//   · WORDS. Undo, Retry, Check, View, Close and the reference line come from `UiWordsProvider`, so
//     they follow the interface language.

import { XIcon } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";

import { type UiWords, useUiWords } from "./ui-words";
import { cn } from "./utils";

/** How long a success stays, in milliseconds. Behaviour, not style, so it is a constant, not a token. */
export const DONE_MS = 5000;
/** How long an Undo stays: long enough to notice what disappeared and reach the button. */
export const UNDO_MS = 8000;

/** What kind of message a toast is; decides its dot, its role and its lifetime. */
export type NotifyKind = "done" | "undoable" | "problem";

/** A place to see the result: a link, or a handler (a client-side navigation). */
export type NotifyView = { href: string } | { onSelect: () => void };

/** Options for {@link notify.done}. */
export interface DoneOptions {
	/** The de-duplication key and the toast's id, e.g. `invite:maya@acme.dev`. */
	subject: string;
	/** Where the result can be seen. Omit when there is no such place. */
	view?: NotifyView;
}

/** Options for {@link notify.undoable}. */
export interface UndoableOptions {
	/** The de-duplication key and the toast's id. */
	subject: string;
	/**
	 * The SERVER-SIDE reversal (SPEC §3: never a delayed commit). Resolve when the previous state is
	 * back; reject, or resolve `{ ok: false }`, when it is not, and the toast is replaced by a problem.
	 */
	undo: () => Promise<unknown> | void;
}

/** Options for {@link notify.problem}. */
export interface ProblemOptions {
	/** The de-duplication key and the toast's id. */
	subject: string;
	/** Run the action again. Only when trying again is safe (nothing was sent, or it is idempotent). */
	retry?: () => void;
	/** Re-read what the server holds, for a call whose outcome is unknown (row 8). */
	check?: () => void;
	/** The support reference of an unexpected failure, shown on its own selectable line. */
	ref?: string;
	/** Where the failure can be read (a job you started that failed off-page, row 12). Used only when there is no Retry or Check. */
	view?: NotifyView;
}

/** Everything one toast renders. */
export interface NotifyMessage {
	kind: NotifyKind;
	say: string;
	subject: string;
	view?: NotifyView;
	undo?: () => Promise<unknown> | void;
	retry?: () => void;
	check?: () => void;
	reference?: string;
}

// ── Shared state: pause, hide, the live undo toasts ────────────────────────────────────────────────

interface StackState {
	/** The pointer is over the stack. */
	hovered: boolean;
	/** A toast (or something in one) has focus. */
	focused: boolean;
	/** The bell is open: the stack is hidden and its timers wait. */
	hidden: boolean;
	/** The tab is not visible. */
	away: boolean;
}

let stack: StackState = { hovered: false, focused: false, hidden: false, away: false };
const stackListeners = new Set<() => void>();

/** Replaces part of the stack state and tells every subscriber. */
function setStack(patch: Partial<StackState>): void {
	stack = { ...stack, ...patch };
	for (const listener of stackListeners) listener();
}

/** Subscribes to stack-state changes; returns the unsubscribe. */
function subscribeStack(listener: () => void): () => void {
	stackListeners.add(listener);
	return () => stackListeners.delete(listener);
}

/** The stack state as React reads it. */
function useStack(): StackState {
	return useSyncExternalStore(subscribeStack, () => stack, () => stack);
}

/** Called by the stack's host: pointer over it or not. */
export function setStackHovered(hovered: boolean): void {
	setStack({ hovered });
}

/** Called by the stack's host: focus inside it or not. */
export function setStackFocused(focused: boolean): void {
	setStack({ focused });
}

/** Called by the bell: while it is open the stack is hidden and nothing counts down (SPEC §5.4). */
export function setStackHidden(hidden: boolean): void {
	setStack({ hidden });
}

/** True while the stack is hidden (the bell is open). */
export function useStackHidden(): boolean {
	return useStack().hidden;
}

/** The undo toasts on screen, newest last. ⌘Z / Ctrl+Z undoes the newest (SPEC §6 a11y 6). */
let undoables: Array<{ subject: string; run: () => void }> = [];
const undoListeners = new Set<() => void>();

/** Replaces the live undo list and tells every subscriber. */
function setUndoables(next: Array<{ subject: string; run: () => void }>): void {
	undoables = next;
	for (const listener of undoListeners) listener();
}

/** True while at least one Undo toast is on screen; the console binds ⌘Z only then. */
export function useUndoAvailable(): boolean {
	return useSyncExternalStore(
		(listener) => {
			undoListeners.add(listener);
			return () => undoListeners.delete(listener);
		},
		() => undoables.length > 0,
		() => false,
	);
}

/** Runs the newest visible Undo. Returns whether there was one. */
function undoLatest(): boolean {
	const latest = undoables[undoables.length - 1];
	if (!latest) return false;
	latest.run();
	return true;
}

// ── The countdown ──────────────────────────────────────────────────────────────────────────────────

/**
 * Calls `onElapsed` once `ms` of UNPAUSED time has passed. `ms` of `null` never elapses (a problem).
 * Pausing keeps the time already spent, so a toast hovered at 4.9 s still has 0.1 s left after.
 */
export function useCountdown(ms: number | null, paused: boolean, onElapsed: () => void): void {
	const left = useRef(ms);
	const fire = useRef(onElapsed);
	useEffect(() => {
		fire.current = onElapsed;
	});
	useEffect(() => {
		left.current = ms;
	}, [ms]);
	useEffect(() => {
		if (paused || left.current === null) return;
		const started = Date.now();
		const timer = setTimeout(() => fire.current(), left.current);
		return () => {
			clearTimeout(timer);
			if (left.current !== null) left.current = Math.max(0, left.current - (Date.now() - started));
		};
	}, [paused]);
}

// ── The toast ──────────────────────────────────────────────────────────────────────────────────────

/** The status-dot tier for a kind: the `.vx-status` grayscale tiers, never a hue. */
const DOT: Record<NotifyKind, string> = {
	done: "vx-status--active",
	undoable: "vx-status--idle",
	problem: "vx-status--failed",
};

/** The lifetime of a kind; `null` stays until dismissed. */
function lifetime(kind: NotifyKind): number | null {
	if (kind === "done") return DONE_MS;
	if (kind === "undoable") return UNDO_MS;
	return null;
}

/** The session-storage key that says the Alt+T hint has been shown in this tab. */
const HINT_KEY = "alethia.notify.hinted";

/** True the first time it is asked in a tab's session, false after. Storage failures read as "shown". */
function takeFirstHint(): boolean {
	try {
		if (window.sessionStorage.getItem(HINT_KEY)) return false;
		window.sessionStorage.setItem(HINT_KEY, "1");
		return true;
	} catch {
		return false;
	}
}

/** The one action a message carries, if any, with its label. */
function actionOf(message: NotifyMessage, words: UiWords): { label: string; run: () => void } | null {
	if (message.undo) {
		const undo = message.undo;
		return { label: words.undo, run: () => void runUndo(message.subject, undo, words) };
	}
	if (message.retry) return { label: words.retry, run: message.retry };
	if (message.check) return { label: words.check, run: message.check };
	const view = message.view;
	if (view && "onSelect" in view) return { label: words.view, run: view.onSelect };
	return null;
}

/** True when an undo's result says it did not happen: a rejected promise, or `{ ok: false }`. */
function undoRefused(result: unknown): boolean {
	return typeof result === "object" && result !== null && "ok" in result && result.ok === false;
}

/** Runs a server reversal, replacing the toast with a problem if it does not take. */
async function runUndo(subject: string, undo: () => Promise<unknown> | void, words: UiWords): Promise<void> {
	toast.dismiss(subject);
	// Its own subject: the undo toast is still leaving, and a failure must not be read as its update.
	const failed: NotifyMessage = { kind: "problem", subject: `${subject}:undo`, say: words.undoFailed };
	try {
		if (undoRefused(await undo())) show(failed);
	} catch {
		show(failed);
	}
}

/**
 * One toast: a status dot, the sentence, an optional selectable reference, at most one action, and
 * close. Exported for tests and the specimen; callers use {@link notify}.
 */
export function NotifyToast({ message, onDismiss }: { message: NotifyMessage; onDismiss: () => void }) {
	const words = useUiWords();
	const { hovered, focused, hidden, away } = useStack();
	const [hint] = useState(() => (typeof window === "undefined" ? false : takeFirstHint()));
	const textId = useId();
	const action = actionOf(message, words);
	const view = message.view;

	useCountdown(lifetime(message.kind), hovered || focused || hidden || away, onDismiss);

	// While an Undo is on screen it is reachable by ⌘Z; it leaves the list when the toast goes.
	const undo = message.undo;
	useEffect(() => {
		if (!undo) return;
		const entry = { subject: message.subject, run: () => void runUndo(message.subject, undo, words) };
		setUndoables([...undoables.filter((u) => u.subject !== message.subject), entry]);
		return () => setUndoables(undoables.filter((u) => u !== entry));
	}, [undo, message.subject, words]);

	const onKeyDown = useCallback(
		(event: KeyboardEvent) => {
			// Esc closes the focused toast only; it must not reach a dialog behind the stack.
			if (event.key !== "Escape") return;
			event.stopPropagation();
			onDismiss();
		},
		[onDismiss],
	);

	return (
		<div
			data-slot="notify-toast"
			data-kind={message.kind}
			role={message.kind === "problem" ? "alert" : "status"}
			aria-labelledby={textId}
			tabIndex={-1}
			onKeyDown={onKeyDown}
			className={cn(
				"flex w-[var(--notify-width,360px)] max-w-[calc(100vw-24px)] items-start gap-2.5",
				"rounded-lg border bg-popover py-2.5 pr-2 pl-3.5 text-ui-md text-popover-foreground shadow-lg",
				"focus-visible:outline-2 focus-visible:outline-ring",
				message.kind === "problem" ? "border-[color:var(--border-strong)]" : "border-border",
			)}
		>
			<span aria-hidden="true" className={cn("vx-status mt-1.5", DOT[message.kind])}>
				<span className="vx-status__dot" />
			</span>
			<div className="min-w-0 flex-1 break-words">
				<span id={textId}>{message.say}</span>
				{message.reference ? (
					<span data-slot="notify-reference" className="mt-0.5 block select-all font-mono text-ui-xs text-text-secondary">
						{words.referenceLabel} {message.reference} · {words.referenceHelp}
					</span>
				) : null}
				{hint ? <span className="mt-1 block text-ui-xs text-text-tertiary">{words.messagesHint}</span> : null}
			</div>
			{action ? (
				<button
					type="button"
					data-slot="notify-action"
					onClick={() => {
						action.run();
						if (!message.undo) onDismiss();
					}}
					className="self-center rounded-md border border-border px-2 py-1 text-ui-sm font-medium hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
				>
					{action.label}
				</button>
			) : view && "href" in view ? (
				<a
					href={view.href}
					data-slot="notify-action"
					onClick={onDismiss}
					className="self-center rounded-md border border-border px-2 py-1 text-ui-sm font-medium hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
				>
					{words.view}
				</a>
			) : null}
			<button
				type="button"
				data-slot="notify-close"
				aria-label={words.close}
				onClick={onDismiss}
				className="flex size-6 items-center justify-center self-center rounded-md text-text-tertiary hover:bg-accent hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring"
			>
				<XIcon aria-hidden="true" className="size-3.5" />
			</button>
		</div>
	);
}

// ── The API ────────────────────────────────────────────────────────────────────────────────────────

/** Shows (or replaces, by subject) one toast. */
function show(message: NotifyMessage): void {
	toast.custom((id) => <NotifyToast message={message} onDismiss={() => toast.dismiss(id)} />, {
		id: message.subject,
		// Our countdown dismisses it; sonner's own timer is switched off so there is one clock.
		duration: Number.POSITIVE_INFINITY,
		unstyled: true,
	});
}

/** The session-storage key for messages waiting for the next page. */
export const AFTER_NAVIGATION_KEY = "alethia.notify.next";

/** A message that must survive a hard navigation. Functions cannot be stored, so only `done`/`problem` text. */
export interface StoredMessage {
	kind: "done" | "problem";
	say: string;
	subject: string;
	href?: string;
}

/** True when a parsed value is a {@link StoredMessage}. */
function isStoredMessage(value: unknown): value is StoredMessage {
	if (typeof value !== "object" || value === null) return false;
	if (!("kind" in value) || !("say" in value) || !("subject" in value)) return false;
	const { kind, say, subject } = value;
	if (kind !== "done" && kind !== "problem") return false;
	if (typeof say !== "string" || typeof subject !== "string") return false;
	return !("href" in value) || typeof value.href === "string";
}

/**
 * Shows the messages a previous page left for this one, once, then forgets them. Called by the
 * stack's host when it mounts. A storage that cannot be read shows nothing.
 */
export function flushAfterNavigation(): void {
	let raw: string | null = null;
	try {
		raw = window.sessionStorage.getItem(AFTER_NAVIGATION_KEY);
		window.sessionStorage.removeItem(AFTER_NAVIGATION_KEY);
	} catch {
		return;
	}
	if (!raw) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return;
	}
	if (!Array.isArray(parsed)) return;
	for (const item of parsed) {
		if (!isStoredMessage(item)) continue;
		show({ kind: item.kind, say: item.say, subject: item.subject, view: item.href ? { href: item.href } : undefined });
	}
}

/**
 * The console's toast API (SPEC §6). The only module that imports sonner; `pnpm check:feedback`
 * F1 refuses an import anywhere else.
 */
export const notify = {
	/** It worked, and the result is somewhere else (row 3), or a job you started finished off-page (12). */
	done(say: string, options: DoneOptions): void {
		show({ kind: "done", say, subject: options.subject, view: options.view });
	},
	/** A removal the control cannot reverse in place, with a server-side Undo (row 2). */
	undoable(say: string, options: UndoableOptions): void {
		show({ kind: "undoable", say, subject: options.subject, undo: options.undo });
	},
	/** A one-click action failed (row 7), or its outcome is unknown (row 8, with `check`). Persistent. */
	problem(say: string, options: ProblemOptions): void {
		show({
			kind: "problem",
			say,
			subject: options.subject,
			// One action: Retry when it is safe, else Check.
			retry: options.retry,
			check: options.retry ? undefined : options.check,
			reference: options.ref,
			view: options.view,
		});
	},
	/**
	 * A message that must survive a hard navigation (delete organization → redirect): written to
	 * session storage and shown once on the next page (SPEC §5.4).
	 */
	afterNavigation(message: StoredMessage): void {
		try {
			const raw = window.sessionStorage.getItem(AFTER_NAVIGATION_KEY);
			const queue: unknown = raw ? JSON.parse(raw) : [];
			const kept = Array.isArray(queue) ? queue.filter(isStoredMessage) : [];
			const list = kept.filter((m) => m.subject !== message.subject);
			window.sessionStorage.setItem(AFTER_NAVIGATION_KEY, JSON.stringify([...list, message]));
		} catch {
			// No storage (a locked-down browser): the message is shown now instead of being lost.
			show({ kind: message.kind, say: message.say, subject: message.subject });
		}
	},
	/** Removes the toast about `subject`, if one is showing (a condition that cleared, a superseded state). */
	dismiss(subject: string): void {
		toast.dismiss(subject);
	},
	/** Runs the newest visible Undo (⌘Z). Returns whether there was one. */
	undoLatest,
};
