// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The advertised tool schemas (lib/ai/mcp/portable-schema.ts): that the strict-client check finds the
// loop the Gemini API refused on production, at the path Gemini named; that the rewrite removes every
// such loop from every declared tool; and that validation is the zod schema's own, unchanged.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { advertisedSchema, portableJsonSchema, strictClientViolations } from "@/lib/ai/mcp/portable-schema";
import { EXTERNAL_TOOLS } from "@/lib/ai/mcp/surface";

const TARGET: { target: "draft-2020-12" } = { target: "draft-2020-12" };

/** The JSON Schema zod itself emits for `schema`, the document the SDK advertised before #8148. */
function zodJsonSchema(schema: z.ZodObject, io: "input" | "output"): Record<string, unknown> {
	return schema["~standard"].jsonSchema[io](TARGET);
}

describe("strictClientViolations", () => {
	it("finds the loop Gemini refused, at the path Gemini named, and only that one", () => {
		const violations = strictClientViolations(zodJsonSchema(EXTERNAL_TOOLS.validate_design.inputSchema, "input"), "input");
		// Gemini: "a ref loop of required fields was found at $defs.__schema0.anyOf.5.additionalProperties".
		// The array branch (anyOf.4.items) may be empty, so it is not a loop Gemini refuses.
		expect(violations.map((v) => [v.rule, v.at])).toEqual([["required-ref-loop", "$defs.__schema0.anyOf.5.additionalProperties"]]);
	});

	it("finds the same loop in the six declared tools that carry z.json(), before the rewrite", () => {
		const looped = Object.entries(EXTERNAL_TOOLS).flatMap(([name, tool]) => [
			...(strictClientViolations(zodJsonSchema(tool.inputSchema, "input"), "input").length > 0 ? [`${name} input`] : []),
			...(strictClientViolations(zodJsonSchema(tool.outputSchema, "output"), "output").length > 0 ? [`${name} output`] : []),
		]);
		expect(looped.sort()).toEqual(
			[
				"apply_design_patch input",
				"catalog output",
				"create_project input",
				"get_plan_result output",
				"get_resource output",
				"validate_design input",
			].sort(),
		);
	});

	it("refuses a loop through a required property and through a non-empty array", () => {
		const required = {
			type: "object",
			properties: { node: { $ref: "#/$defs/N" } },
			required: ["node"],
			$defs: { N: { type: "object", properties: { next: { $ref: "#/$defs/N" } }, required: ["next"] } },
		};
		expect(strictClientViolations(required, "input").map((v) => v.at)).toEqual(["$defs.N.properties.next"]);

		const nonEmpty = {
			type: "object",
			$defs: { N: { type: "array", minItems: 1, items: { $ref: "#/$defs/N" } } },
			properties: { n: { $ref: "#/$defs/N" } },
		};
		expect(strictClientViolations(nonEmpty, "input").map((v) => v.at)).toEqual(["$defs.N.items"]);
	});

	it("accepts a loop through an optional property, a nullable reference or a possibly-empty array", () => {
		const optional = { type: "object", $defs: { N: { type: "object", properties: { next: { $ref: "#/$defs/N" } } } } };
		const nullable = {
			type: "object",
			$defs: {
				N: {
					type: "object",
					properties: { next: { anyOf: [{ $ref: "#/$defs/N" }, { type: "null" }] } },
					required: ["next"],
				},
			},
		};
		const emptyArray = { type: "object", $defs: { N: { type: "array", items: { $ref: "#/$defs/N" } } } };
		expect(strictClientViolations(optional, "input")).toEqual([]);
		expect(strictClientViolations(nullable, "input")).toEqual([]);
		expect(strictClientViolations(emptyArray, "input")).toEqual([]);
	});

	it("refuses an input schema whose root is not an object, and allows any root for an output", () => {
		expect(strictClientViolations({ type: "string" }, "input").map((v) => v.rule)).toEqual(["root-not-object"]);
		expect(strictClientViolations({ type: "string" }, "output")).toEqual([]);
	});
});

describe("portableJsonSchema", () => {
	it("leaves no strict-client violation in any declared tool's input or output schema", () => {
		const found = Object.entries(EXTERNAL_TOOLS).flatMap(([name, tool]) => [
			...strictClientViolations(portableJsonSchema(zodJsonSchema(tool.inputSchema, "input")), "input").map((v) => `${name} input ${v.at}`),
			...strictClientViolations(portableJsonSchema(zodJsonSchema(tool.outputSchema, "output")), "output").map((v) => `${name} output ${v.at}`),
		]);
		expect(found).toEqual([]);
	});

	it("replaces a reference to the JSON value with {} and keeps the reference's own description", () => {
		const input = portableJsonSchema(zodJsonSchema(EXTERNAL_TOOLS.apply_design_patch.inputSchema, "input"));
		expect(input.$defs).toBeUndefined();
		expect(JSON.stringify(input)).not.toContain("$ref");
		expect(input).toMatchObject({
			properties: { patch: { items: { properties: { value: { description: "Required for add and replace." } } } } },
		});
		const design = portableJsonSchema(zodJsonSchema(EXTERNAL_TOOLS.validate_design.inputSchema, "input"));
		expect(design).toMatchObject({
			properties: { design: { type: "object", additionalProperties: { description: "Any JSON value." } } },
		});
	});

	it("returns a schema with no recursion as it was", () => {
		const plain = zodJsonSchema(EXTERNAL_TOOLS.request_apply.inputSchema, "input");
		expect(portableJsonSchema(plain)).toBe(plain);
	});

	it("keeps a non-recursive definition that is still referenced, and drops one only a cut one used", () => {
		const schema = {
			type: "object",
			properties: { a: { $ref: "#/$defs/Kept" }, b: { $ref: "#/$defs/Loop" } },
			$defs: {
				Kept: { type: "string" },
				Loop: { type: "object", properties: { self: { $ref: "#/$defs/Loop" }, only: { $ref: "#/$defs/OnlyLoop" } } },
				OnlyLoop: { type: "number" },
			},
		};
		expect(portableJsonSchema(schema).$defs).toEqual({ Kept: { type: "string" } });
	});
});

describe("advertisedSchema", () => {
	it("validates exactly as the zod schema does", async () => {
		const schema = EXTERNAL_TOOLS.apply_design_patch.inputSchema;
		const advertised = advertisedSchema(schema);
		const samples: unknown[] = [
			{ project_id: "p", base_revision: 1, patch: [{ op: "add", path: "/a", value: { b: [1, null] } }], idempotency_key: "k-12345678" },
			{ project_id: "p", base_revision: 1, patch: [], idempotency_key: "k-12345678" },
			{ project_id: "p", base_revision: 1, patch: [{ op: "move", path: "/a" }], idempotency_key: "k-12345678" },
			{ project_id: "p", base_revision: 1, patch: [{ op: "add", path: "/a", value: () => 1 }], idempotency_key: "k-12345678" },
			"not an object",
		];
		for (const sample of samples) {
			const ours = await advertised["~standard"].validate(sample);
			const zods = await schema["~standard"].validate(sample);
			expect(ours).toEqual(zods);
		}
	});

	it("advertises the portable form for both io directions", () => {
		const advertised = advertisedSchema(EXTERNAL_TOOLS.get_plan_result.outputSchema);
		expect(JSON.stringify(advertised["~standard"].jsonSchema.output(TARGET))).not.toContain("$ref");
		expect(JSON.stringify(advertised["~standard"].jsonSchema.input(TARGET))).not.toContain("$ref");
	});
});
