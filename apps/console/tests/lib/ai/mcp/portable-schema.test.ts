// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The advertised tool schemas (lib/ai/mcp/portable-schema.ts): that the strict-client check finds the
// loop the Gemini API refused on production, at the path Gemini named; that the rewrite removes every
// such loop from every declared tool; and that validation is the zod schema's own, unchanged.

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	advertisedInputSchema,
	closeObjects,
	unknownArguments,
	unknownKeyMessage,
	advertisedResultSchema,
	advertisedSchema,
	openObjects,
	portableJsonSchema,
	strictClientViolations,
} from "@/lib/ai/mcp/portable-schema";
import { EXTERNAL_TOOLS, LIST_ITEM_SCHEMAS } from "@/lib/ai/mcp/surface";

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

// ── a result schema a cached client can still read (2026-12-25) ─────────────────────────────────

/** True when any object schema inside `node` closes itself with `additionalProperties: false`. */
function closesAnObject(node: unknown): boolean {
	if (Array.isArray(node)) return node.some(closesAnObject);
	if (typeof node !== "object" || node === null) return false;
	return Object.entries(node).some(([key, value]) => (key === "additionalProperties" && value === false) || closesAnObject(value));
}

/** One item of each `list_resources` kind, every field present. */
const LIST_ITEMS = {
	project: { id: "p1", name: "shop", slug: "shop", status: "ACTIVE", provider: "aws", region: "eu-west-1", environment: "prod" },
	job: {
		id: "j1",
		type: "PLAN",
		status: "SUCCEEDED",
		project: "shop",
		environment_id: "e1",
		provider: "aws",
		created_at: "2026-12-25T00:00:00.000Z",
		completed_at: null,
	},
	runner: { id: "r1", name: "hosted", operator: "alethia", status: "ONLINE", version: "1.0.0", online: true },
	cluster: {
		id: "c1",
		project_id: "p1",
		name: "shop",
		region: "eu-west-1",
		environment: "prod",
		status: "ACTIVE",
		provider: "aws",
		cluster: { name: "shop-prod", endpoint: "https://k8s.example", version: "1.31", argocd_url: null, status: "ACTIVE" },
		databases: [{ name: "main", engine: "postgres", endpoint: null }],
		caches: [{ name: "cache", engine: "redis" }],
		dns: { domain: "shop.example", enabled: true },
		control_plane_nodes: null,
		version_state: "read",
		version_running: "1.31",
		version_designed: "1.30",
		version_read_at: "2026-12-25T00:00:00.000Z",
		version_last_read_at: "2026-12-25T00:00:00.000Z",
		version_drift: "ahead",
		version_drift_level: "minor",
		node_pools_differing: [{ name: "workers", version: "1.30" }],
		support_end: "2027-11-26",
		support_plan: "standard",
		support_days_left: 336,
		support_warning: "none",
		support_source: "provider_api",
		support_source_url: "https://docs.aws.amazon.com/eks/latest/APIReference/API_DescribeClusterVersions.html",
		support_as_of: null,
		version_note: null,
	},
	connector: { slug: "github", name: "GitHub", category: "git", status: "connected", connected: true, token_health: null, health: "connected", accounts: [] },
	cloud_identity: { id: "i1", name: "prod", display_id: "123456789012", provider: "aws" },
	approval: {
		id: "a1",
		status: "pending",
		operation: "deploy",
		project_id: "p1",
		project: "shop",
		environment_id: "e1",
		environment: "prod",
		plan_job_id: "j1",
		digest_prefix: "abcd1234",
		requested_by: "Ada",
		requested_through: "agent_oauth",
		requested_through_name: "Claude Code",
		created_at: "2026-12-26T10:00:00Z",
		expires_at: "2026-12-26T11:00:00Z",
		decided_at: null,
		decided_by: null,
		consumed_job_id: null,
		approve_url: "https://console.example/acme/~/approvals?selected=a1",
	},
	alert: {
		id: "al1",
		signal: "system.deploy.failed",
		title: "Deploy failed",
		severity: "critical",
		status: "open",
		subject: "env:e1",
		events: 2,
		project_id: "p1",
		project: "shop",
		environment_id: "e1",
		environment: "prod",
		first_at: "2026-12-26T10:00:00Z",
		last_at: "2026-12-26T10:30:00Z",
		acknowledged_at: null,
		snoozed_until: null,
		resolved_at: null,
		resolved_reason: null,
		console_url: "https://console.example/acme/~/alerts?alert=al1",
	},
	agent_connection: {
		id: "g1",
		client_id: "client-1",
		name: "Claude Code",
		verified: true,
		scopes: ["read", "plan"],
		project_ids: null,
		connected_at: "2026-12-26T10:00:00Z",
		current: true,
	},
} satisfies { [K in keyof typeof LIST_ITEM_SCHEMAS]: z.input<(typeof LIST_ITEM_SCHEMAS)[K]> };

/** A `list_resources` page of `kind`, as the handler answers it. */
function listPage(kind: keyof typeof LIST_ITEMS) {
	return { kind, items: [LIST_ITEMS[kind]], truncated: true, next_cursor: "opaque" };
}

describe("advertisedResultSchema", () => {
	const KINDS: (keyof typeof LIST_ITEMS)[] = [
		"project",
		"job",
		"runner",
		"cluster",
		"connector",
		"cloud_identity",
		"approval",
		"alert",
		"agent_connection",
	];
	const listOutput = EXTERNAL_TOOLS.list_resources.outputSchema;

	it.each(KINDS)("list_resources kind %s: the page passes the strict zod schema and the advertised one", (kind) => {
		expect(LIST_ITEM_SCHEMAS[kind].safeParse(LIST_ITEMS[kind]).success).toBe(true);
		expect(listOutput.safeParse(listPage(kind)).success).toBe(true);
		const advertised = z.fromJSONSchema(advertisedResultSchema(listOutput)["~standard"].jsonSchema.output(TARGET));
		expect(advertised.safeParse(listPage(kind)).success).toBe(true);
	});

	it("reproduces the incident: a field added to a result broke the closed document a client had cached", () => {
		// The list_resources result before #9966: no next_cursor.
		const before = listOutput.omit({ next_cursor: true });
		const after = listPage("project");
		const closed = z.fromJSONSchema(advertisedSchema(before)["~standard"].jsonSchema.output(TARGET));
		expect(closed.safeParse(after).success).toBe(false);
		const open = z.fromJSONSchema(advertisedResultSchema(before)["~standard"].jsonSchema.output(TARGET));
		expect(open.safeParse(after).success).toBe(true);
	});

	it.each(KINDS)("list_resources kind %s: a field a later deploy adds to an item is still readable", (kind) => {
		const advertised = z.fromJSONSchema(advertisedResultSchema(listOutput)["~standard"].jsonSchema.output(TARGET));
		const page = { ...listPage(kind), items: [{ ...LIST_ITEMS[kind], added_later: 1 }] };
		expect(advertised.safeParse(page).success).toBe(true);
		// The server itself still refuses it: the contract is not widened, only its advertisement.
		expect(listOutput.safeParse(page).success).toBe(false);
	});

	it("advertises no closed object in any tool's result, and keeps every argument schema as it was", () => {
		const closedResults = Object.entries(EXTERNAL_TOOLS).flatMap(([name, tool]) => {
			const std = advertisedResultSchema(tool.outputSchema)["~standard"].jsonSchema;
			return closesAnObject(std.output(TARGET)) || closesAnObject(std.input(TARGET)) ? [name] : [];
		});
		expect(closedResults).toEqual([]);
		const input = advertisedSchema(EXTERNAL_TOOLS.list_resources.inputSchema)["~standard"].jsonSchema.input(TARGET);
		expect(input).toEqual(portableJsonSchema(zodJsonSchema(EXTERNAL_TOOLS.list_resources.inputSchema, "input")));
	});

	it("still refuses a wrong type, and validates exactly as the zod schema does", async () => {
		const advertised = z.fromJSONSchema(advertisedResultSchema(listOutput)["~standard"].jsonSchema.output(TARGET));
		expect(advertised.safeParse({ ...listPage("runner"), truncated: "yes" }).success).toBe(false);
		const std = advertisedResultSchema(listOutput)["~standard"];
		for (const sample of [listPage("cluster"), { ...listPage("job"), extra: 1 }, "not an object"]) {
			expect(await std.validate(sample)).toEqual(await listOutput["~standard"].validate(sample));
		}
	});

	it("openObjects drops only additionalProperties: false, at every depth", () => {
		const schema = {
			type: "object",
			additionalProperties: false,
			properties: { a: { type: "object", additionalProperties: false }, b: { type: "object", additionalProperties: { type: "string" } } },
		};
		expect(openObjects(schema)).toEqual({
			type: "object",
			properties: { a: { type: "object" }, b: { type: "object", additionalProperties: { type: "string" } } },
		});
	});
});

describe("an argument schema refuses an unknown key (SL-D16)", () => {
	const schema = z.object({ job_id: z.string(), filter: z.object({ kind: z.string() }).optional() });

	it("names each unknown key, where it stands and the keys allowed there", () => {
		const found = unknownArguments(schema, { job_id: "j", jobid: "j", filter: { kind: "x", knd: "y" } });
		expect(found.map(unknownKeyMessage)).toEqual([
			'Unknown key "jobid". Allowed keys: job_id, filter.',
			'Unknown key "knd" in filter. Allowed keys: kind.',
		]);
	});

	it("finds nothing in arguments that name only declared keys", () => {
		expect(unknownArguments(schema, { job_id: "j", filter: { kind: "x" } })).toEqual([]);
	});

	it("repeats a caller's key back at a bounded length", () => {
		const [found] = unknownArguments(schema, { job_id: "j", ["k".repeat(500)]: 1 });
		if (!found) throw new Error("the long key must be found");
		expect(unknownKeyMessage(found).length).toBeLessThan(200);
	});

	it("leaves an open object open: a record's keys are its own", () => {
		const record = z.object({ labels: z.record(z.string(), z.string()) });
		expect(unknownArguments(record, { labels: { anything: "goes" } })).toEqual([]);
	});

	it("advertises the input closed and refuses an unknown key when validated", async () => {
		const advertised = advertisedInputSchema(schema);
		const document = advertised["~standard"].jsonSchema.input({ target: "draft-2020-12" });
		expect(document).toMatchObject({ additionalProperties: false });
		const verdict = await advertised["~standard"].validate({ job_id: "j", extra: 1 });
		expect(verdict).toMatchObject({ issues: [expect.objectContaining({ message: expect.stringContaining("Allowed keys: job_id, filter") })] });
		expect(await advertised["~standard"].validate({ job_id: "j" })).toMatchObject({ value: { job_id: "j" } });
	});

	it("closes only object schemas that name their properties and say nothing else", () => {
		expect(closeObjects({ type: "object", properties: { a: { type: "object", properties: { b: {} } } } })).toEqual({
			type: "object",
			properties: { a: { type: "object", properties: { b: {} }, additionalProperties: false } },
			additionalProperties: false,
		});
		expect(closeObjects({ type: "object", additionalProperties: { type: "string" } })).toEqual({
			type: "object",
			additionalProperties: { type: "string" },
		});
	});
});
