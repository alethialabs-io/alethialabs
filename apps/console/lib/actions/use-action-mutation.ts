// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

"use client";

import {
	type QueryKey,
	type UseMutationResult,
	useMutation,
	useQueryClient,
} from "@tanstack/react-query";
import type { InlineStatusHandle } from "@repo/ui/inline-status";
import { type NotifyView, notify } from "@repo/ui/notify";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useId, useRef } from "react";
import type { FieldValues } from "react-hook-form";
import {
	ROOT_SERVER_ERROR,
	type ValidationTarget,
	applyFieldErrors,
	remapFieldErrors,
} from "@/lib/actions/form-errors";
import {
	ActionFailure,
	type ActionError,
	type ActionResult,
	type FieldErrors,
	toActionFailure,
} from "@/lib/actions/result";
import type { RegionNoticeHandle } from "@/lib/actions/region-notice";
import { isVersionSkewed } from "@/lib/actions/version-skew";
import { endSession, isSessionEnded } from "@/lib/stores/use-session-state";

/** An optimistic patch: apply `update` to the cached value at `key` before the server answers. */
export interface OptimisticPatch<V> {
	key: QueryKey;
	update: (current: unknown, variables: V) => unknown;
}

/**
 * Which row of the feedback decision table a successful action is on (SPEC §2, §5.3). Every caller
 * states it, so a reviewer can read the claim and `pnpm check:feedback` (F2) can count the callers that
 * have not made it yet.
 *
 * - `screen`    the changed thing is the message: a row changed, a switch flipped, a dialog closed onto
 *               the new name. Nothing is shown. This is the strong default.
 * - `inline`    an explicit-save form: its {@link InlineStatusHandle} says "Saving…", then "Saved", or
 *               the failure, beside the button.
 * - `elsewhere` the result is off-screen (an e-mail sent, a deploy queued from another page): a short
 *               toast, with View when there is a place to see it.
 * - `undoable`  a removal the control cannot reverse in place: a toast with Undo, whose `undo` is a
 *               SERVER-SIDE reversal returning an `ActionResult` (never a delayed commit).
 */
export type Outcome<T, V> =
	| { on: "screen" }
	| { on: "inline"; status: InlineStatusHandle }
	| { on: "elsewhere"; say: (data: T, variables: V) => string; view?: (data: T, variables: V) => NotifyView | undefined }
	| {
			on: "undoable";
			say: (data: T, variables: V) => string;
			undo: (data: T, variables: V) => Promise<ActionResult<unknown>>;
	  };

/** Options for {@link useActionMutation}. */
export interface ActionMutationOptions<T, V, F extends FieldValues = FieldValues> {
	/** Every query key that shows data this action changes; invalidated when the action settles. */
	invalidates: QueryKey[] | ((data: T | undefined, variables: V) => QueryKey[]);
	/** Optimistic patches, rolled back from a snapshot if the action fails. */
	optimistic?: OptimisticPatch<V>[];
	/**
	 * Where a `validation` result goes. No toast is shown for it.
	 *
	 * - `{ instance, fields, keys? }` — a react-hook-form form: each message under its field when the
	 *   field is in `fields` (after renaming the server's key through `keys`), the rest in the root
	 *   error that `<FormRootError form={form} />` renders.
	 * - `{ target, keys? }` — something that places the messages itself: a wizard (it moves to the
	 *   step that owns the field and shows the rest as its `formError`), or a hook handing them on.
	 *
	 * Without it, a validation result is toasted.
	 */
	form?: ValidationTarget<F>;
	/** Entitlement refusals open the upgrade surface the caller owns (e.g. `useUpgradeSheet`). */
	onEntitlement?: (feature: string, message: string) => void;
	/**
	 * A domain refusal (`conflict`, `not-found`, `forbidden`) the caller renders IN PLACE — a dialog's
	 * inline alert beside the button that was pressed, where the person can change their request and
	 * try again. When given, the refusal is handed here and NOT toasted, so one sentence is not shown
	 * twice. Omit it and the refusal is toasted like any other failure.
	 */
	onRefusal?: (error: RefusalError) => void;
	/**
	 * Which row of the decision table success is on (see {@link Outcome}). Required by
	 * `pnpm check:feedback` (F2); optional in the type only while the ledger's last callers move to it.
	 */
	outcome?: Outcome<T, V>;
	/**
	 * DEPRECATED, and refused by `pnpm check:feedback` (F2): read as `outcome: { on: "elsewhere" }`.
	 * Most callers that used it were toasting what the screen already showed; they declare
	 * `{ on: "screen" }` instead and show nothing. Deleted once the ledger reaches zero.
	 */
	successMessage?: string | ((data: T) => string);
	/**
	 * The failure surface of a dialog or form region (SPEC §2 row 6): a problem that is not the person's
	 * goes into the region's notice above the footer instead of a toast, and the dialog stays open.
	 */
	region?: RegionNoticeHandle;
	/**
	 * The de-duplication key of this action's toasts, from its variables, e.g. `(v) => "invite:" + v.email`.
	 * A second toast on the same subject replaces the first. Defaults to one key per hook instance.
	 */
	subject?: (variables: V) => string;
	/**
	 * The failure sentence when the optimistic value has snapped back on screen, naming the reversal
	 * (SPEC §5.1): "Couldn't turn on auto-heal for api-prod. It's off again." Used for the failures that
	 * are not the person's (network, unexpected) in place of the generic sentence.
	 */
	failureSay?: (variables: V) => string;
	/** Called with `false` on success: pass a dialog's or sheet's `onOpenChange`. */
	closes?: (open: false) => void;
	/** Runs after a successful action and its invalidation have been issued. */
	onSuccess?: (data: T, variables: V) => void;
}

/** The refusals {@link ActionMutationOptions.onRefusal} can take over from the toast. */
export type RefusalError = Extract<ActionError, { kind: "conflict" | "not-found" | "forbidden" }>;

/** The snapshot taken before optimistic patches, restored on failure. */
export interface Snapshot {
	entries: Array<{ key: QueryKey; value: unknown }>;
}

/** What {@link useActionMutation} returns: TanStack's mutation result plus `submit`. */
export type ActionMutation<T, V> = UseMutationResult<T, ActionFailure, V, Snapshot> & {
	/** `mutate` that is a no-op while a call is in flight — the double-submit guard. */
	submit: (variables: V) => void;
};

/** True when the browser reports that it has no network connection. */
function isBrowserOffline(): boolean {
	return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * The client half of the mutation contract (ADR 0005 §D4). Wraps a server action that returns
 * `ActionResult<T>` in a TanStack mutation that:
 *
 * - is pending while in flight (`isPending`) — bind it to the trigger's `disabled`, which is the
 *   double-submit guard F015 found missing; `submit` is `mutate` that also ignores a second call
 *   made before the first has settled;
 * - applies optional optimistic patches and restores the snapshot on failure;
 * - invalidates every declared key when it settles, so no screen keeps stale data (F036, F040);
 * - routes failures by kind: validation → the form, entitlement → the caller's upgrade surface,
 *   unauthenticated → the session-ended dialog (`endSession`, not a redirect: the page and what
 *   was typed into it stay where they are; once the session has ended no further action is
 *   called, and each attempt brings that dialog back), a refusal → the caller's inline alert when it renders one
 *   (`onRefusal`), everything else → one toast with a human message (never raw validator text,
 *   F013);
 * - offers **Retry** on that toast when trying again is safe and could help (#7741): an
 *   `unexpected` server failure, and a `network` failure where nothing was sent while the browser is
 *   online (offline, the system banner owns the condition). Retry re-invokes
 *   this mutation with the same variables, through the same double-submit guard as `submit`. A
 *   refusal, a validation or entitlement message, and a `network` failure whose request DID leave
 *   the browser get no Retry: the first three would only be refused again, and the last may
 *   already have applied, so its sentence asks the person to check before trying again.
 * - treats a call that got no server answer as a failure of kind `network`. When the browser is
 *   offline the action is not called at all. When the call itself rejects, the optimistic patch
 *   is rolled back, the person is told the change could not be confirmed, and the declared keys
 *   are still invalidated, so the screen shows what the server holds.
 *
 * `networkMode` is `"always"` so that TanStack runs the mutation while offline instead of
 * holding it until the connection returns: a held mutation would send the request later, after
 * the person had moved on.
 *
 * THE STANDARD FAILURE PATH (polish-wave spec §4). Callers do not write `toast.error`: pass `form`
 * and field errors land under their fields (`form-errors.ts`); everything else is the one toast
 * above. A caller that still toasts from a per-call `mutate(variables, { onError })` keeps working —
 * TanStack runs that callback after this hook's own — but it now shows a second toast for the same
 * failure, so the hand-written one should be deleted rather than copied to a new caller.
 */
export function useActionMutation<T, V, F extends FieldValues = FieldValues>(
	action: (variables: V) => Promise<ActionResult<T>>,
	options: ActionMutationOptions<T, V, F>,
): ActionMutation<T, V> {
	const queryClient = useQueryClient();
	const t = useTranslations("shell.outcome");
	const instance = useId();
	/** Set synchronously by `submit`, because `isPending` only changes on the next render. */
	const inFlight = useRef(false);
	/**
	 * The current `submit`, read by a failure toast's Retry. A ref because the toast outlives the
	 * render that raised it, and Retry must run the guard as it stands when it is pressed.
	 */
	const submitRef = useRef<(variables: V) => void>(() => {});

	const mutation = useMutation<T, ActionFailure, V, Snapshot>({
		networkMode: "always",
		mutationFn: async (variables) => {
			// A session that has already ended: the action is not called. The failure below reaches
			// `endSession()`, which brings the session-ended dialog back if it was set aside.
			if (isSessionEnded()) throw new ActionFailure({ kind: "unauthenticated" });
			if (isBrowserOffline()) throw new ActionFailure({ kind: "network", sent: false });
			try {
				const result = await action(variables);
				if (!result.ok) throw new ActionFailure(result.error);
				return result.data;
			} catch (thrown) {
				// A rejected call while the server runs a newer build is the deployment, not the network.
				throw toActionFailure(thrown, true, isVersionSkewed());
			}
		},
		onMutate: async (variables) => {
			if (options.outcome?.on === "inline") options.outcome.status.pending();
			options.region?.clear();
			const entries: Snapshot["entries"] = [];
			for (const patch of options.optimistic ?? []) {
				await queryClient.cancelQueries({ queryKey: patch.key });
				entries.push({ key: patch.key, value: queryClient.getQueryData(patch.key) });
				queryClient.setQueryData(patch.key, (current: unknown) =>
					patch.update(current, variables),
				);
			}
			return { entries };
		},
		onError: (failure, variables, snapshot) => {
			inFlight.current = false;
			// Newest first: two patches on one key restore the value from BEFORE the first one.
			for (const entry of [...(snapshot?.entries ?? [])].reverse()) {
				queryClient.setQueryData(entry.key, entry.value);
			}
			// Next's control flow (a redirect) is rethrown by `toActionFailure` and is not a failure.
			if (!(failure instanceof ActionFailure)) return;
			const subject = options.subject?.(variables) ?? instance;
			handleFailure(failure.error, options, {
				retry: () => submitRef.current(variables),
				check: () => {
					// Re-read what the server holds; the screen then shows whether the change landed.
					for (const queryKey of invalidatedKeys(options, undefined, variables)) {
						void queryClient.invalidateQueries({ queryKey });
					}
				},
				raise: (problem) => raise(problem, options, subject),
				sentences: {
					offline: t("offline"),
					unconfirmed: t("unconfirmed"),
					unexpected: t("unexpected"),
					staleClient: t("staleClient"),
				},
				failureSay: options.failureSay?.(variables),
			});
		},
		onSuccess: (data, variables) => {
			const subject = options.subject?.(variables) ?? instance;
			announceSuccess(outcomeOf(options), data, variables, subject);
			options.closes?.(false);
			options.onSuccess?.(data, variables);
		},
		onSettled: (data, _error, variables) => {
			inFlight.current = false;
			for (const queryKey of invalidatedKeys(options, data, variables)) {
				void queryClient.invalidateQueries({ queryKey });
			}
		},
	});

	const { mutate, isPending } = mutation;
	const submit = useCallback(
		(variables: V) => {
			if (inFlight.current || isPending) return;
			inFlight.current = true;
			mutate(variables);
		},
		[mutate, isPending],
	);
	useEffect(() => {
		submitRef.current = submit;
	}, [submit]);

	return { ...mutation, submit };
}

/** The keys an action declared, for its data and variables. */
function invalidatedKeys<T, V, F extends FieldValues>(
	options: ActionMutationOptions<T, V, F>,
	data: T | undefined,
	variables: V,
): QueryKey[] {
	return typeof options.invalidates === "function" ? options.invalidates(data, variables) : options.invalidates;
}

/** The declared outcome, reading the deprecated `successMessage` as `elsewhere`; `screen` when neither. */
export function outcomeOf<T, V, F extends FieldValues>(options: ActionMutationOptions<T, V, F>): Outcome<T, V> {
	if (options.outcome) return options.outcome;
	const legacy = options.successMessage;
	if (legacy === undefined) return { on: "screen" };
	return { on: "elsewhere", say: (data) => (typeof legacy === "function" ? legacy(data) : legacy) };
}

/** Shows what a success is owed, by its outcome row: nothing, "Saved", a toast, or an Undo toast. */
function announceSuccess<T, V>(outcome: Outcome<T, V>, data: T, variables: V, subject: string): void {
	switch (outcome.on) {
		case "screen":
			return;
		case "inline":
			outcome.status.saved();
			return;
		case "elsewhere": {
			const say = outcome.say(data, variables);
			if (say) notify.done(say, { subject, view: outcome.view?.(data, variables) });
			return;
		}
		case "undoable":
			notify.undoable(outcome.say(data, variables), { subject, undo: () => outcome.undo(data, variables) });
	}
}

/** A failure to show, with at most one way forward. */
export interface RaisedProblem {
	say: string;
	retry?: () => void;
	check?: () => void;
	reference?: string;
}

/**
 * Puts a failure on the one surface the options give it (SPEC §5.3): the region's notice, else the
 * explicit-save form's inline status, else a persistent toast (row 7, or row 8 with Check).
 */
function raise<T, V, F extends FieldValues>(
	problem: RaisedProblem,
	options: ActionMutationOptions<T, V, F>,
	subject: string,
): void {
	if (options.region) {
		options.region.show({ say: problem.say, reference: problem.reference, retry: problem.retry });
		return;
	}
	const outcome = options.outcome;
	if (outcome?.on === "inline") {
		outcome.status.failed(problem.say);
		return;
	}
	notify.problem(problem.say, { subject, retry: problem.retry, check: problem.check, ref: problem.reference });
}

/** What {@link handleFailure} needs from the hook: the ways forward, the surface and the sentences. */
interface FailureContext {
	retry: () => void;
	check: () => void;
	raise: (problem: RaisedProblem) => void;
	sentences: { offline: string; unconfirmed: string; unexpected: string; staleClient: string };
	/** The caller's sentence naming a reversal on screen, used for failures not the person's. */
	failureSay?: string;
}

/** Writes a `validation` result to the caller's form or target; `summary` is its own sentence. */
function applyValidation<F extends FieldValues>(
	target: ValidationTarget<F>,
	fields: FieldErrors,
	summary: string,
): void {
	if ("target" in target) {
		target.target.applyFieldErrors(remapFieldErrors(fields, target.keys), summary);
		return;
	}
	const { instance, fields: known, keys } = target;
	applyFieldErrors(instance, fields, known, keys);
	// A validation result with no per-field message still has its summary sentence.
	if (!Object.values(fields).some((messages) => messages?.[0])) {
		instance.setError(ROOT_SERVER_ERROR, { type: "server", message: summary });
	}
}

/**
 * The failure policy: one treatment per error kind (SPEC §5.3). Validation goes to the form, an
 * entitlement to the caller's upgrade surface, a lost session to the session-ended dialog, a refusal
 * to the caller's inline alert; everything else is raised once, on the surface `raise` picks.
 *
 * Retry is offered only where trying again is safe and could help: an `unexpected` failure, and a
 * `network` failure where nothing was sent while the browser is ONLINE. While it is offline the
 * system banner already says so and owns the condition, so the sentence offers no Retry. A call that
 * was sent and got no answer may already have applied: its way forward is Check, which re-reads the
 * data. A `stale-client` failure says Alethia was updated; the banner offers the reload.
 */
export function handleFailure<T, V, F extends FieldValues>(
	error: ActionError,
	options: ActionMutationOptions<T, V, F>,
	context: FailureContext,
): void {
	const { raise: show, sentences, failureSay } = context;
	switch (error.kind) {
		case "validation":
			if (options.form) {
				applyValidation(options.form, error.fields, error.message);
				// The form now says what to change, under the field: "Saving…" beside the button would
				// otherwise stay up for a save that has already been answered.
				if (options.outcome?.on === "inline") options.outcome.status.reset();
				return;
			}
			show({ say: error.message });
			return;
		case "entitlement":
			if (options.onEntitlement) {
				options.onEntitlement(error.feature, error.message);
				return;
			}
			show({ say: error.message });
			return;
		case "unauthenticated":
			endSession();
			return;
		case "conflict":
		case "not-found":
		case "forbidden":
			if (options.onRefusal) {
				options.onRefusal(error);
				return;
			}
			show({ say: error.message });
			return;
		case "network":
			if (error.sent) {
				show({ say: failureSay ?? sentences.unconfirmed, check: context.check });
				return;
			}
			show({ say: failureSay ?? sentences.offline, retry: isBrowserOffline() ? undefined : context.retry });
			return;
		case "stale-client":
			show({ say: sentences.staleClient });
			return;
		case "unexpected":
			show({ say: failureSay ?? sentences.unexpected, retry: context.retry, reference: error.ref });
	}
}
