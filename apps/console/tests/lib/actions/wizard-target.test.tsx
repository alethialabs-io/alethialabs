// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8181: a wizard is a validation target of its own. A mutation passes `form: { target: wizard }`
// and a server's field errors keep what the wizard does with them — the step that owns the first
// refused field is shown, and a message no step owns is the wizard's `formError` — instead of
// landing in a react-hook-form root error that no wizard renders.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("sonner", () => ({ toast }));

import type { ServerKeyMap } from "@/lib/actions/form-errors";
import type { ActionResult, FieldErrors } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { applyParamPatch } from "@/lib/query/view-url-params";
import { clearAllWizardDrafts } from "@/lib/wizard/draft";
import type { WizardLocation } from "@/lib/wizard/types";
import { UNPLACED_FAILURE_MESSAGE, useWizardEngine } from "@/lib/wizard/use-wizard";
import { type ExamplePoolValues, examplePoolWizard } from "../wizard/fixtures/example.wizard";

/** Values that pass every step of the example wizard. */
const FILLED: ExamplePoolValues = { provider: "aws", region: "eu-west-1", min: 1, surge: "1", note: "" };

/** A validation refusal with these field errors and this sentence. */
function refusal(fields: FieldErrors, message = "Check the highlighted fields.") {
	return async (): Promise<ActionResult<string>> => ({ ok: false, error: { kind: "validation", message, fields } });
}

/**
 * The example wizard on its Review step, with a mutation whose validation target is the wizard.
 * `pushes` records each step the wizard moved to.
 */
async function mountOnReview(action: () => Promise<ActionResult<string>>, keys?: ServerKeyMap) {
	const pushes: Array<Readonly<Record<string, string | null>>> = [];
	const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	const { result } = renderHook(
		() => {
			const [search, setSearch] = useState("step=review");
			const location: WizardLocation = {
				read: (name) => new URLSearchParams(search).get(name),
				push: (patch) => {
					pushes.push(patch);
					setSearch((current) => applyParamPatch(current, patch));
				},
				replace: (patch) => setSearch((current) => applyParamPatch(current, patch)),
				leave: () => undefined,
			};
			const wizard = useWizardEngine(
				examplePoolWizard,
				{ defaultValues: FILLED, scope: "acme", onSubmit: () => undefined },
				{ location, viewerId: null },
			);
			const mutation = useActionMutation(action, { invalidates: [], form: { target: wizard, keys } });
			return { wizard, mutation };
		},
		{ wrapper },
	);
	await waitFor(() => expect(result.current.wizard.ready).toBe(true));
	/** Runs the mutation once and lets its failure settle. */
	const fail = async () => {
		await act(async () => {
			await result.current.mutation.mutateAsync(undefined).catch(() => {});
		});
	};
	return { wizard: () => result.current.wizard, pushes, fail };
}

beforeEach(() => {
	clearAllWizardDrafts();
	toast.error.mockReset();
});

describe("a wizard as the mutation's validation target", () => {
	it("moves to the step that owns the refused field and puts the message under it", async () => {
		const { wizard, pushes, fail } = await mountOnReview(refusal({ region: ["Not offered here."] }));
		await fail();
		expect(pushes).toEqual([{ step: "placement" }]);
		expect(wizard().form.getFieldState("region").error?.message).toBe("Not offered here.");
		expect(wizard().formError).toBeNull();
		expect(toast.error).not.toHaveBeenCalled();
	});

	it("renames a server key through the key map to the field a step owns", async () => {
		const { wizard, pushes, fail } = await mountOnReview(refusal({ "input.surge": ["At least 2."] }), (key) =>
			key.startsWith("input.") ? key.slice("input.".length) : undefined,
		);
		await fail();
		expect(pushes).toEqual([{ step: "capacity" }]);
		expect(wizard().form.getFieldState("surge").error?.message).toBe("At least 2.");
	});

	it("shows a message no step owns as the wizard's form error, staying on the step", async () => {
		const { wizard, pushes, fail } = await mountOnReview(refusal({ identityId: ["That account is gone."] }), {
			identityId: "_form",
		});
		await fail();
		expect(pushes).toEqual([]);
		expect(wizard().formError).toBe("That account is gone.");
	});

	it("shows the result's own sentence when it names no field", async () => {
		const { wizard, fail } = await mountOnReview(refusal({}, "The request was malformed."));
		await fail();
		expect(wizard().formError).toBe("The request was malformed.");
		expect(wizard().formError).not.toBe(UNPLACED_FAILURE_MESSAGE);
	});
});
