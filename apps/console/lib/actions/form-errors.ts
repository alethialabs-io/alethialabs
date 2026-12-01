// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where a `validation` result lands in a react-hook-form form. One function, so every form puts a
// server message under the field it is about, and a message about no visible field is still
// shown: in the form's root error, which `<FormRootError form={form} />` renders.

import type { FieldValues, Path, UseFormReturn } from "react-hook-form";
import type { FieldErrors } from "@/lib/actions/result";

/** The react-hook-form error key that holds server messages no field could take. */
export const ROOT_SERVER_ERROR = "root.server";

/**
 * How a server's field key becomes a form path, when the two name the same field differently
 * (`config.base_branch` → `baseBranch`, `_form` → `body`). A record for a fixed set of renames; a
 * function when the rename is a rule (a prefix, or a choice made from the form's current values).
 * A key the map does not name — a record without it, or a function returning `undefined` — keeps
 * its own name.
 */
export type ServerKeyMap<P extends string = string> =
	| Readonly<Partial<Record<string, P>>>
	| ((serverKey: string) => P | undefined);

/**
 * Something other than a react-hook-form form that takes a `validation` result: a wizard (which
 * moves to the step that owns the field and shows the rest as its `formError`), or a hook that
 * hands field errors to its host. `summary` is the result's own sentence, for a result that names
 * no field at all.
 */
export interface FieldErrorTarget {
	applyFieldErrors(fields: FieldErrors, summary?: string): void;
}

/** Where `useActionMutation` writes a `validation` result: a form, with the paths it renders. */
export interface FormErrorTarget<F extends FieldValues> {
	/** The form; only its `setError` is used, so a form with a transforming resolver fits too. */
	readonly instance: Pick<UseFormReturn<F>, "setError">;
	/** The field paths the form renders; a message for any other key goes to the root error. */
	readonly fields: readonly Path<F>[];
	/** Server keys that name a field differently from its form path. */
	readonly keys?: ServerKeyMap<Path<F>>;
}

/** Where `useActionMutation` writes a `validation` result: something that places it itself. */
export interface CustomErrorTarget {
	readonly target: FieldErrorTarget;
	/** Server keys that name a field differently from the target's own key. */
	readonly keys?: ServerKeyMap;
}

/**
 * A plain callback for a `validation` result, for a hook with no form of its own
 * (`useConnectionTest`, `useDeployRunner`): its host decides where the messages go.
 */
export type FieldErrorsCallback = FieldErrorTarget["applyFieldErrors"];

/** The `form` option that hands a `validation` result to `callback`; nothing without one. */
export function callbackTarget(
	callback: FieldErrorsCallback | undefined,
): CustomErrorTarget | undefined {
	return callback === undefined ? undefined : { target: { applyFieldErrors: callback } };
}

/** Either kind of validation target `useActionMutation` accepts as `form`. */
export type ValidationTarget<F extends FieldValues> = FormErrorTarget<F> | CustomErrorTarget;

/** The form path `keys` gives the server key `key`, or `key` itself when it names none. */
function mapKey(key: string, keys: ServerKeyMap | undefined): string {
	if (keys === undefined) return key;
	// Own keys only: a server key such as `constructor` must not read the prototype's.
	const mapped =
		typeof keys === "function" ? keys(key) : Object.hasOwn(keys, key) ? keys[key] : undefined;
	return mapped ?? key;
}

/**
 * `fields` with each key renamed through `keys`. Two server keys that land on one path keep both
 * lists of messages, in the order the server sent them.
 */
export function remapFieldErrors(fields: FieldErrors, keys: ServerKeyMap | undefined): FieldErrors {
	if (keys === undefined) return fields;
	const mapped: FieldErrors = {};
	for (const [key, messages] of Object.entries(fields)) {
		if (messages === undefined) continue;
		const path = mapKey(key, keys);
		mapped[path] = [...(mapped[path] ?? []), ...messages];
	}
	return mapped;
}

/** What {@link applyFieldErrors} could not place under a field. */
export interface FieldErrorOutcome {
	/** The server's field keys that are not in `known`. Their messages are in the root error. */
	unmapped: string[];
}

/**
 * Puts each server message under its field; anything unmapped goes to `root.server`.
 *
 * `known` is the list of field paths the form renders. A server key is first renamed through `keys`
 * (when given), then matched to a path by equality, so a key the form does not render is never
 * written to a field nobody can see. `unmapped` names the server's own keys.
 * A field takes its first message. The root error takes the first message of every unmapped key,
 * joined with a space.
 */
export function applyFieldErrors<F extends FieldValues>(
	form: Pick<UseFormReturn<F>, "setError">,
	fields: FieldErrors,
	known: readonly Path<F>[],
	keys?: ServerKeyMap<Path<F>>,
): FieldErrorOutcome {
	const unmapped: string[] = [];
	const rootMessages: string[] = [];
	const placed = new Set<string>();
	for (const [key, messages] of Object.entries(fields)) {
		const message = messages?.[0];
		if (!message) continue;
		const target = mapKey(key, keys);
		const path = known.find((p) => p === target);
		if (path) {
			// Two server keys renamed onto one field: the first message stays.
			if (!placed.has(path)) form.setError(path, { type: "server", message });
			placed.add(path);
			continue;
		}
		unmapped.push(key);
		rootMessages.push(message);
	}
	if (rootMessages.length > 0) {
		form.setError(ROOT_SERVER_ERROR, { type: "server", message: rootMessages.join(" ") });
	}
	return { unmapped };
}
