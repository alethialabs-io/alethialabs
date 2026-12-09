// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one reader of execution_metadata.iac_engine (IAC-P2f), and the MCP get_plan_result field built
// from it (docs/design/iac-engine-selection.md §4.4). The fixtures are what the Go runner writes:
// `tofu.Engine`'s JSON form (packages/core/tofu/engine.go), with the reason and warning texts of
// packages/core/tofu/resolve.go.

import { describe, expect, it } from "vitest";
import { EXTERNAL_TOOLS } from "@/lib/ai/mcp/surface";
import { auditedWarningCodes, parseIacEngine, planIacEngine } from "@/lib/iac-engine/metadata";

/** An EOL warning exactly as the resolver words it. */
const EOL = {
	code: "engine_eol",
	level: "warning",
	message:
		"OpenTofu 1.9.0 is past upstream support: the 1.9 line ended on 2026-01-01. It runs, but it no longer gets fixes. Alethia's default is 1.13.11.",
};
const RAISED = {
	code: "engine_raised",
	level: "notice",
	message:
		"Asked for OpenTofu 1.12.13; running 1.13.11, the engine that last applied this environment. Alethia never applies an environment with an older engine.",
};

/** A P2 engine on a pinned, out-of-support version. */
const P2 = {
	requested: "1.9.0",
	resolved: "1.9.0",
	ran: "1.9.0",
	source: "download",
	step: "pin",
	reason: "pinned on this environment",
	warnings: [EOL],
};

describe("parseIacEngine", () => {
	it("reads a resolved engine with its step, reason and warnings", () => {
		expect(parseIacEngine({ iac_engine: P2 })).toEqual({
			requested: "1.9.0",
			resolved: "1.9.0",
			ran: "1.9.0",
			source: "download",
			step: "pin",
			reason: "pinned on this environment",
			raised: false,
			warnings: [EOL],
		});
	});

	it("maps a pre-P2 engine's resolved from ran and its step to null", () => {
		const view = parseIacEngine({
			iac_engine: {
				requested: "1.13.11",
				ran: "1.9.0",
				source: "path",
				reason: "the PATH engine reports 1.9.0, not the requested 1.13.11",
			},
		});
		expect(view).toMatchObject({ requested: "1.13.11", resolved: "1.9.0", ran: "1.9.0", step: null, raised: false });
		expect(view?.reason).toBe("the PATH engine reports 1.9.0, not the requested 1.13.11");
		expect(view?.warnings).toEqual([]);
	});

	it("is null for a job that recorded no engine, or one that names no version", () => {
		expect(parseIacEngine(null)).toBeNull();
		expect(parseIacEngine(undefined)).toBeNull();
		expect(parseIacEngine({})).toBeNull();
		expect(parseIacEngine({ iac_engine: null })).toBeNull();
		expect(parseIacEngine({ iac_engine: "1.13.11" })).toBeNull();
		expect(parseIacEngine({ iac_engine: { source: "path" } })).toBeNull();
		expect(parseIacEngine({ iac_engine: { requested: 13 } })).toBeNull();
	});

	it("drops a malformed finding on its own, and reads an unknown step as null", () => {
		const view = parseIacEngine({
			iac_engine: { ...P2, step: "something_new", warnings: [EOL, { code: "x" }, "nope", RAISED] },
		});
		expect(view?.step).toBeNull();
		expect(view?.warnings).toEqual([EOL, RAISED]);
	});

	it("keeps the ratchet's raise", () => {
		const view = parseIacEngine({
			iac_engine: { ...P2, requested: "1.12.13", resolved: "1.13.11", ran: "1.13.11", raised: true, warnings: [RAISED] },
		});
		expect(view).toMatchObject({ requested: "1.12.13", resolved: "1.13.11", raised: true });
	});
});

describe("auditedWarningCodes", () => {
	it("names each warning-level code once and leaves notices out", () => {
		const flagged = { code: "engine_flagged", level: "warning", message: "OpenTofu 1.9.0 is flagged: x It runs. Use 1.9.1 or later." };
		const view = parseIacEngine({ iac_engine: { ...P2, warnings: [EOL, RAISED, flagged, EOL] } });
		expect(view && auditedWarningCodes(view)).toEqual(["engine_eol", "engine_flagged"]);
	});

	it("is empty for a notice alone, and for a warning code this console does not audit", () => {
		const notice = parseIacEngine({ iac_engine: { ...P2, warnings: [RAISED] } });
		expect(notice && auditedWarningCodes(notice)).toEqual([]);
		const unknown = parseIacEngine({ iac_engine: { ...P2, warnings: [{ code: "engine_new", level: "warning", message: "m" }] } });
		expect(unknown && auditedWarningCodes(unknown)).toEqual([]);
	});

	it("audits engine_unlisted", () => {
		const unlisted = {
			code: "engine_unlisted",
			level: "warning",
			message: "Alethia has not tested OpenTofu 1.14.0. It runs, and its release signature was verified.",
		};
		const view = parseIacEngine({ iac_engine: { ...P2, requested: "1.14.0", resolved: "1.14.0", warnings: [unlisted] } });
		expect(view && auditedWarningCodes(view)).toEqual(["engine_unlisted"]);
	});
});

describe("get_plan_result iac_engine", () => {
	const schema = EXTERNAL_TOOLS.get_plan_result.outputSchema.shape.iac_engine;

	it("returns requested, resolved, ran, step, reason, raised and the warnings, and no source", () => {
		const out = planIacEngine({ iac_engine: P2 });
		expect(out).toEqual({
			requested: "1.9.0",
			resolved: "1.9.0",
			ran: "1.9.0",
			step: "pin",
			reason: "pinned on this environment",
			raised: false,
			warnings: [EOL],
		});
		expect(schema.parse(out)).toEqual(out);
	});

	it("is null for a plan that recorded no engine, which the schema accepts", () => {
		const recorded: { iac_engine?: unknown; plan_result: object } = { plan_result: {} };
		const out = planIacEngine(recorded);
		expect(out).toBeNull();
		expect(schema.parse(out)).toBeNull();
	});

	it("answers a pre-P2 plan within the schema, with step null", () => {
		const out = planIacEngine({ iac_engine: { requested: "1.13.11", ran: "1.13.11", source: "path" } });
		expect(out).toMatchObject({ resolved: "1.13.11", step: null, reason: "", raised: false, warnings: [] });
		expect(schema.safeParse(out).success).toBe(true);
	});

	it("the schema refuses a step the resolver does not have", () => {
		expect(schema.safeParse({ ...planIacEngine({ iac_engine: P2 }), step: "terraform" }).success).toBe(false);
	});
});
