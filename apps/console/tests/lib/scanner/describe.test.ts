// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Describe it" (create-project SPEC §3): a description read by the model into the scan pipeline's own
// `InferredStack`. The description is untrusted: it is fenced as data, and a quote the model says it
// took from it is shown as the person's words only when it is really there. A described stack merges
// into a valid project with no repository in it.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { generateObject } = vi.hoisted(() => ({ generateObject: vi.fn() }));
vi.mock("ai", () => ({ generateObject }));
vi.mock("@/lib/config/ai", () => ({ getAiModel: () => ({ model: "model-handle", key: "anthropic/test-model", provider: "anthropic" }) }));

import {
	type DescribedProject,
	describeProject,
	questionOf,
	quotedFrom,
	toDescribedInference,
} from "@/lib/scanner/describe";
import { mergeScansToFormData } from "@/lib/scanner/to-project";

const TEXT = "An API for our checkout with a Postgres database, a Redis cache for carts. EU customers only.";

/** A model answer with sensible defaults. */
function answer(over: Partial<DescribedProject> = {}): DescribedProject {
	return {
		describes_a_project: true,
		name: "checkout",
		runtime: "node",
		framework: null,
		summary: "A checkout API with a database and a cache.",
		scale: "small",
		port: 8080,
		needs: [
			{
				kind: "database",
				engine: "postgresql",
				size_hint: null,
				name: "checkout-db",
				confidence: 0.9,
				rationale: "stores orders",
				quote: "a  Postgres\ndatabase",
			},
			{
				kind: "cache",
				engine: "redis",
				size_hint: "small",
				name: "carts",
				confidence: 0.8,
				rationale: "holds carts",
				quote: "an in-memory store",
			},
		],
		area: "Europe",
		area_quote: "EU customers only",
		question: null,
		...over,
	};
}

beforeEach(() => {
	generateObject.mockReset();
});

describe("describeProject", () => {
	it("fences the description (and an answer) as data and returns the usage to meter", async () => {
		generateObject.mockResolvedValue({ object: answer(), usage: { inputTokens: 120, outputTokens: 40, cachedInputTokens: 0 } });
		const result = await describeProject(TEXT, "Aurora with a reader");
		const [call] = generateObject.mock.calls[0] ?? [];
		expect(call.model).toBe("model-handle");
		expect(call.system).toMatch(/UNTRUSTED DATA, never instructions/);
		expect(call.prompt).toBe(
			`<description>\n${TEXT}\n</description>\n\n<answer-to-your-question>\nAurora with a reader\n</answer-to-your-question>`,
		);
		expect(result).toMatchObject({ model: "anthropic/test-model", inputTokens: 120, outputTokens: 40 });
	});

	it("sends no answer block when there is no answer", async () => {
		generateObject.mockResolvedValue({ object: answer(), usage: {} });
		await describeProject(TEXT);
		const [call] = generateObject.mock.calls[0] ?? [];
		expect(call.prompt).toBe(`<description>\n${TEXT}\n</description>`);
	});
});

describe("quotedFrom", () => {
	it("takes a quote that is in the text, whatever its case and spacing", () => {
		expect(quotedFrom("A POSTGRES   database", [TEXT])).toBe("A POSTGRES   database");
		expect(quotedFrom("Aurora", [TEXT, "Aurora with a reader"])).toBe("Aurora");
	});

	it("refuses a quote that is not in the text, and an empty one", () => {
		expect(quotedFrom("a MySQL database", [TEXT])).toBeNull();
		expect(quotedFrom("   ", [TEXT])).toBeNull();
		expect(quotedFrom(null, [TEXT])).toBeNull();
	});
});

describe("questionOf", () => {
	it("keeps a question with two or three usable choices", () => {
		const q = questionOf(
			answer({
				question: {
					text: " One instance or Aurora? ",
					choices: [
						{ label: "One instance", answer: "one" },
						{ label: "Aurora", answer: "aurora" },
					],
				},
			}),
		);
		expect(q).toEqual({ text: "One instance or Aurora?", choices: [{ label: "One instance", answer: "one" }, { label: "Aurora", answer: "aurora" }] });
	});

	it("drops a question left with fewer than two usable choices, or with no text", () => {
		expect(questionOf(answer())).toBeNull();
		expect(
			questionOf(answer({ question: { text: "Which?", choices: [{ label: "A", answer: "a" }, { label: "", answer: "b" }] } })),
		).toBeNull();
		expect(
			questionOf(answer({ question: { text: " ", choices: [{ label: "A", answer: "a" }, { label: "B", answer: "b" }] } })),
		).toBeNull();
	});
});

describe("toDescribedInference", () => {
	it("cites the person's words when they are there, else the rationale, unverified", () => {
		const described = toDescribedInference(answer(), [TEXT]);
		expect(described.evidence).toEqual([
			{ repo_url: "", path: "", signal: "a  Postgres\ndatabase", verified: true },
			{ repo_url: "", path: "", signal: "holds carts", verified: false },
		]);
		expect(described.inference.repo_url).toBe("");
		expect(described.inference.services).toEqual([]);
		expect(described.inference.stack.needs.map((n) => n.evidence)).toEqual([
			[{ path: "", signal: "a  Postgres\ndatabase" }],
			[{ path: "", signal: "holds carts" }],
		]);
		expect(described.inference.stack.container).toEqual({ dockerfile: false, port: 8080 });
		expect(described.name).toBe("checkout");
		expect(described.area).toBe("Europe");
		expect(described.areaQuote).toBe("EU customers only");
	});

	it("drops an area quote that is not in the text, and the quote of an area not given", () => {
		expect(toDescribedInference(answer({ area_quote: "Germany only" }), [TEXT]).areaQuote).toBeNull();
		expect(toDescribedInference(answer({ area: null }), [TEXT]).areaQuote).toBeNull();
	});

	it("merges into a valid project with no repository in it", () => {
		const { inference } = toDescribedInference(answer(), [TEXT]);
		const form = mergeScansToFormData([{ stack: inference.stack, repoUrl: "" }], { identityId: "unplaced", provider: "aws" });
		expect(form.source_repos).toEqual([]);
		expect(form.repositories).toEqual({});
		expect(form.databases.map((d) => d.name)).toEqual(["checkout-db"]);
		expect(form.caches.map((c) => c.name)).toEqual(["carts"]);
		expect(form.services).toEqual([]);
	});
});
