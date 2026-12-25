// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The advertised tool schemas (lib/ai/mcp/portable-schema.ts): that the strict-client check finds the
// loop the Gemini API refused on production, at the path Gemini named; that the rewrite removes every
// such loop from every declared tool; and that validation is the zod schema's own, unchanged.

import { describe, expect, it, vi } from "vitest";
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

	it("finds the same loop in the eight declared tools that carry z.json(), before the rewrite", () => {
		const looped = Object.entries(EXTERNAL_TOOLS).flatMap(([name, tool]) => [
			...(strictClientViolations(zodJsonSchema(tool.inputSchema, "input"), "input").length > 0 ? [`${name} input`] : []),
			...(strictClientViolations(zodJsonSchema(tool.outputSchema, "output"), "output").length > 0 ? [`${name} output`] : []),
		]);
		expect(looped.sort()).toEqual(
			[
				"apply_design_patch input",
				"catalog output",
				"create_project input",
				"decide_proposal_change input",
				"get_evidence output",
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

	it("refuses a loop through the root itself, reported from the root", () => {
		const rootRef = {
			$ref: "#/$defs/N",
			$defs: { N: { type: "object", properties: { up: { $ref: "#" } }, required: ["up"] } },
		};
		const violations = strictClientViolations(rootRef, "output");
		expect(violations.map((v) => v.at)).toEqual(["#", "$defs.N.properties.up"]);
		expect(violations[0]?.message).toBe("A $ref loop of required fields: # -> $defs.N.properties.up.");
	});

	it("refuses loops through patternProperties and through the items of a non-empty prefixItems array", () => {
		const pattern = {
			type: "object",
			$defs: { N: { type: "object", patternProperties: { "^x": { $ref: "#/$defs/N" } } } },
		};
		expect(strictClientViolations(pattern, "input").map((v) => v.at)).toEqual(["$defs.N.patternProperties.^x"]);
		const prefix = { type: "object", $defs: { N: { type: "array", minItems: 1, prefixItems: [{ $ref: "#/$defs/N" }] } } };
		expect(strictClientViolations(prefix, "input").map((v) => v.at)).toEqual(["$defs.N.prefixItems.0"]);
	});

	it("reports one loop once when two edges close it from the same first step", () => {
		const twice = {
			type: "object",
			$defs: {
				A: { type: "object", properties: { b: { $ref: "#/$defs/B" } }, required: ["b"] },
				B: {
					type: "object",
					properties: { a1: { $ref: "#/$defs/A" }, a2: { $ref: "#/$defs/A" } },
					required: ["a1", "a2"],
				},
			},
		};
		const ats = strictClientViolations(twice, "input").map((v) => v.at);
		expect(ats.filter((at) => at === "$defs.A.properties.b")).toHaveLength(1);
	});

	it("treats a type list or a sibling of type [\"null\"] as nullable, and a boolean branch as not null", () => {
		const typeList = {
			type: "object",
			$defs: { N: { type: ["object", "null"], properties: { n: { $ref: "#/$defs/N" } }, required: ["n"] } },
		};
		const nullList = {
			type: "object",
			$defs: {
				N: { type: "object", properties: { n: { anyOf: [{ $ref: "#/$defs/N" }, { type: ["null"] }] } }, required: ["n"] },
			},
		};
		const booleanBranch = {
			type: "object",
			$defs: { N: { type: "object", properties: { n: { anyOf: [{ $ref: "#/$defs/N" }, true] } }, required: ["n"] } },
		};
		expect(strictClientViolations(typeList, "input")).toEqual([]);
		expect(strictClientViolations(nullList, "input")).toEqual([]);
		expect(strictClientViolations(booleanBranch, "input").map((v) => v.at)).toEqual(["$defs.N.properties.n.anyOf.0"]);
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

	it("finds recursion behind shared and dangling references, and only there", () => {
		const schema = {
			type: "object",
			properties: { a: { $ref: "#/$defs/A" } },
			$defs: {
				// A reaches D twice (through B and C) and never comes back: not recursive.
				A: { allOf: [{ $ref: "#/$defs/B" }, { $ref: "#/$defs/C" }, { $ref: "#/$defs/Missing" }] },
				B: { $ref: "#/$defs/D" },
				C: { $ref: "#/$defs/D" },
				D: { type: "string" },
				// R loops through S.
				R: { type: "array", items: { $ref: "#/$defs/S" } },
				S: { type: "array", items: { $ref: "#/$defs/R" } },
			},
		};
		const { R: _r, S: _s, ...notRecursive } = schema.$defs;
		expect(portableJsonSchema(schema).$defs).toEqual(notRecursive);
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

	it("awaits onInvalid for a refused value only, and still validates exactly as the zod schema does", async () => {
		const schema = EXTERNAL_TOOLS.cancel_job.inputSchema;
		const order: string[] = [];
		const onInvalid = vi.fn(async () => {
			order.push("recorded");
		});
		const advertised = advertisedSchema(schema, onInvalid);
		for (const sample of [{ job_id: "j1" }, { job_id: 7 }, "not an object"]) {
			const ours = await advertised["~standard"].validate(sample);
			order.push("answered");
			expect(ours).toEqual(await schema["~standard"].validate(sample));
		}
		expect(onInvalid).toHaveBeenCalledTimes(2);
		expect(onInvalid.mock.calls.every((args) => args.length === 0)).toBe(true);
		expect(order).toEqual(["answered", "recorded", "answered", "recorded", "answered"]);
	});

	it("advertises the portable form for both io directions", () => {
		const advertised = advertisedSchema(EXTERNAL_TOOLS.get_plan_result.outputSchema);
		expect(JSON.stringify(advertised["~standard"].jsonSchema.output(TARGET))).not.toContain("$ref");
		expect(JSON.stringify(advertised["~standard"].jsonSchema.input(TARGET))).not.toContain("$ref");
	});
});
