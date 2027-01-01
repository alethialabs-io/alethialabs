// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The binding editor's target kinds follow the stored `service_binding_kind` enum, and the design
// contract decides which of them a design may hold (#10878). `bucket` is stored (migration 0244) but
// refused, and left out of the editor's list, until the contract offers it.

import { afterEach, describe, expect, it, vi } from "vitest";
import { serviceBindingKind } from "@/lib/db/schema/enums";

/** A binding to `kind`, injecting one endpoint. */
function bindingOf(kind: string) {
	return { target: { kind, name: "receipts" }, inject: [{ env: "TARGET_ENDPOINT", from: "endpoint" }] };
}

afterEach(() => {
	vi.doUnmock("@/lib/validations/design-contract");
	vi.resetModules();
});

describe("binding kinds — the stored enum, gated by the design contract", () => {
	it("stores bucket beside the four kinds that were there before", () => {
		expect(serviceBindingKind.enumValues).toEqual(["database", "cache", "queue", "secret", "bucket"]);
	});

	it("keeps accepting every kind a stored binding already holds", async () => {
		const { serviceBindingSchema } = await import("@/lib/validations/project-form.schema");
		for (const kind of ["database", "cache", "queue", "secret"]) {
			expect(serviceBindingSchema.safeParse(bindingOf(kind)).success).toBe(true);
		}
	});

	it("refuses bucket with the contract's reason while the contract does not offer it", async () => {
		const { serviceBindingSchema } = await import("@/lib/validations/project-form.schema");
		const result = serviceBindingSchema.safeParse(bindingOf("bucket"));
		expect(result.success).toBe(false);
		expect(result.error?.issues[0]?.path).toEqual(["target", "kind"]);
		expect(result.error?.issues[0]?.message).toMatch(/^Binding a service to a bucket is not built yet/);
	});

	it("still refuses a kind the enum does not hold", async () => {
		const { serviceBindingSchema } = await import("@/lib/validations/project-form.schema");
		expect(serviceBindingSchema.safeParse(bindingOf("volume")).success).toBe(false);
	});

	it("leaves bucket out of the editor's kinds while the contract does not offer it", async () => {
		const { offeredTargetKinds } = await import("@/components/design-project/canvas/inspector/bindings-field");
		expect(offeredTargetKinds().map((k) => k.value)).toEqual(["database", "cache", "queue", "secret"]);
	});

	it("accepts bucket, in the schema and the editor, once the contract offers it", async () => {
		vi.resetModules();
		vi.doMock("@/lib/validations/design-contract", async (importOriginal) => {
			const real = await importOriginal<typeof import("@/lib/validations/design-contract")>();
			return {
				...real,
				DESIGN_CONTRACT_BINDING_TARGETS: real.DESIGN_CONTRACT_BINDING_TARGETS.map((t) => ({ ...t, offered: true })),
				bindingTargetGateReason: () => null,
			};
		});
		const { serviceBindingSchema } = await import("@/lib/validations/project-form.schema");
		const { offeredTargetKinds } = await import("@/components/design-project/canvas/inspector/bindings-field");
		expect(serviceBindingSchema.safeParse(bindingOf("bucket")).success).toBe(true);
		expect(offeredTargetKinds()).toContainEqual({ value: "bucket", label: "Bucket" });
	});
});
