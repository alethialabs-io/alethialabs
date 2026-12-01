// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6755: `applyFieldErrors` puts a server message under the field it is about and everything else
// in the form's root error, so no validation message is dropped.

import { act, renderHook } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { describe, expect, it, vi } from "vitest";
import {
	type ServerKeyMap,
	applyFieldErrors,
	callbackTarget,
	remapFieldErrors,
} from "@/lib/actions/form-errors";
import type { FieldErrors } from "@/lib/actions/result";

interface Values {
	name: string;
	slug: string;
}

const KNOWN = ["name", "slug"] as const;

/** Renders a form, applies `fields` to it, and returns the outcome and the form's errors. */
function apply(fields: FieldErrors, keys?: ServerKeyMap<keyof Values>) {
	const { result } = renderHook(() => {
		const form = useForm<Values>({ defaultValues: { name: "", slug: "" } });
		return { form, errors: form.formState.errors };
	});
	let outcome = { unmapped: [""] };
	act(() => {
		outcome = applyFieldErrors(result.current.form, fields, KNOWN, keys);
	});
	return { outcome, errors: () => result.current.errors };
}

describe("applyFieldErrors", () => {
	it("puts the first message of a known field under that field", () => {
		const { outcome, errors } = apply({ slug: ["That slug is taken.", "Second message."] });
		expect(errors().slug?.message).toBe("That slug is taken.");
		expect(errors().slug?.type).toBe("server");
		expect(errors().root).toBeUndefined();
		expect(outcome.unmapped).toEqual([]);
	});

	it("puts messages for keys the form does not render in the root error and names the keys", () => {
		const { outcome, errors } = apply({
			name: ["Name is required."],
			_form: ["The request was incomplete."],
			region: ["Pick a region."],
		});
		expect(errors().name?.message).toBe("Name is required.");
		expect(errors().root?.server?.message).toBe("The request was incomplete. Pick a region.");
		expect(outcome.unmapped).toEqual(["_form", "region"]);
	});

	it("skips a key with no message and sets nothing when there is nothing to show", () => {
		const { outcome, errors } = apply({ name: undefined, slug: [] });
		expect(errors().name).toBeUndefined();
		expect(errors().slug).toBeUndefined();
		expect(errors().root).toBeUndefined();
		expect(outcome.unmapped).toEqual([]);
	});
});

// #8181: a server key that names a field differently from the form reaches it through `keys`, the
// one map that replaced each form's hand-written renaming loop.
describe("applyFieldErrors with a key map", () => {
	it("renames a server key through a record before matching it to a field", () => {
		const { outcome, errors } = apply({ orgSlug: ["That slug is taken."] }, { orgSlug: "slug" });
		expect(errors().slug?.message).toBe("That slug is taken.");
		expect(errors().root).toBeUndefined();
		expect(outcome.unmapped).toEqual([]);
	});

	it("renames a server key through a function, and keeps a key it names no field for", () => {
		const keys = (key: string) => (key.startsWith("config.") ? toField(key.slice("config.".length)) : undefined);
		const { outcome, errors } = apply({ "config.name": ["Name is required."], "config.region": ["Pick one."] }, keys);
		expect(errors().name?.message).toBe("Name is required.");
		expect(errors().root?.server?.message).toBe("Pick one.");
		expect(outcome.unmapped).toEqual(["config.region"]);
	});

	it("keeps the first message when two server keys are renamed onto one field", () => {
		const { errors } = apply({ body: ["Say something."], _form: ["The message was refused."] }, { _form: "name", body: "name" });
		expect(errors().name?.message).toBe("Say something.");
	});

	it("does not read a key map's prototype for a server key such as `constructor`", () => {
		const { outcome, errors } = apply({ constructor: ["Odd key."] }, { orgSlug: "slug" });
		expect(errors().root?.server?.message).toBe("Odd key.");
		expect(outcome.unmapped).toEqual(["constructor"]);
	});
});

describe("remapFieldErrors", () => {
	it("returns the result unchanged without a key map", () => {
		const fields = { name: ["Required."] };
		expect(remapFieldErrors(fields, undefined)).toBe(fields);
	});

	it("renames keys and joins the messages of keys that land on one name, in order", () => {
		expect(
			remapFieldErrors(
				{ identityId: ["Gone."], method: ["Unsupported."], region: ["Pick one."], skipped: undefined },
				{ identityId: "_form", method: "_form" },
			),
		).toEqual({ _form: ["Gone.", "Unsupported."], region: ["Pick one."] });
	});
});

describe("callbackTarget", () => {
	it("is nothing without a callback, so the mutation toasts instead", () => {
		expect(callbackTarget(undefined)).toBeUndefined();
	});

	it("hands the field errors and the summary to the callback", () => {
		const callback = vi.fn();
		callbackTarget(callback)?.target.applyFieldErrors({ name: ["Required."] }, "Check the fields.");
		expect(callback).toHaveBeenCalledWith({ name: ["Required."] }, "Check the fields.");
	});
});

/** The form field `name` is, if it is one. */
function toField(name: string): keyof Values | undefined {
	return KNOWN.find((field) => field === name);
}
