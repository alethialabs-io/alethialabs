// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a connected agent is told when a call fails (lib/ai/mcp/tool-error.ts): a refusal keeps its
// code and its sentence, a validation of the arguments names what to fix, and an internal failure —
// a database error, a programming error, a Node system error, a result the output schema refused —
// answers `internal_error` with nothing from the error's own message. Every answer carries a next step
// (A-23), and the code is always snake_case, never a class name.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ActionRefusal } from "@/lib/actions/result";
import { type Actor, ForbiddenError } from "@/lib/authz/types";
import { type HandlerContext, McpOutputContractError, McpToolRefusal, served } from "@/lib/ai/mcp/served";
import { REFUSALS } from "@/lib/ai/mcp/domains/core/refusals";
import { INTERNAL_ERROR, INTERNAL_ERROR_MESSAGE, toolErrorAnswer, toolErrorOutcome } from "@/lib/ai/mcp/tool-error";

const INTERNAL = { error: INTERNAL_ERROR, message: INTERNAL_ERROR_MESSAGE, next_step: REFUSALS.internal_error.nextStep };

describe("toolErrorAnswer — refusals", () => {
	it("answers a tool refusal with its own code and sentence", () => {
		expect(toolErrorAnswer(new McpToolRefusal("not_found", "No job with that id."))).toEqual({
			error: "not_found",
			message: "No job with that id.",
			next_step: REFUSALS.not_found.nextStep,
		});
	});

	it("adds when to retry only where the refusal knows it, and prefers the refusal's own next step", () => {
		const err = new McpToolRefusal("ai_paused", "Paused.", { retryAt: null, nextStep: "Ask an admin." });
		expect(toolErrorAnswer(err)).toEqual({ error: "ai_paused", message: "Paused.", retry_at: null, next_step: "Ask an admin." });
		expect(Object.keys(toolErrorAnswer(new McpToolRefusal("not_found", "No job.")))).toEqual(["error", "message", "next_step"]);
	});

	it("falls back to the refusal's family, then to `refused`, so no answer goes out without a next step", () => {
		const err = new ActionRefusal("conflict", "Something still runs.", undefined, "some_new_code");
		expect(toolErrorAnswer(err)).toMatchObject({ error: "some_new_code", next_step: REFUSALS.conflict.nextStep });
		expect(toolErrorAnswer(new McpToolRefusal("never_listed", "No."))).toMatchObject({ next_step: REFUSALS.refused.nextStep });
	});

	it("names the console page only where a person must act", () => {
		expect(toolErrorOutcome(new McpToolRefusal("no_cloud_account", "None.")).page).toBe("connectors");
		expect(toolErrorOutcome(new McpToolRefusal("not_found", "None.")).page).toBeNull();
	});

	it("answers a server action's refusal by its kind, in snake_case, not by its class name", () => {
		expect(toolErrorAnswer(new ActionRefusal("not-found", "Job not found."))).toEqual({
			error: "not_found",
			message: "Job not found.",
			next_step: REFUSALS.not_found.nextStep,
		});
	});

	it("prefers a server action refusal's domain code over its kind", () => {
		const err = new ActionRefusal("conflict", "Something still runs.", undefined, "delete_blocked");
		expect(toolErrorAnswer(err).error).toBe("delete_blocked");
	});

	it("answers a PDP denial as forbidden without the resource id or the PDP's reason", () => {
		const answer = toolErrorAnswer(new ForbiddenError("view", { type: "job", id: "job-7f3a" }, "tuple missing: viewer"));
		expect(answer.error).toBe("forbidden");
		expect(answer.message).toContain("may not view this job");
		expect(answer.message).not.toContain("job-7f3a");
		expect(answer.message).not.toContain("tuple");
	});

	it("names each refused argument of a validation error, not the issue array as JSON", () => {
		const parsed = z.object({ job_id: z.string().min(1) }).safeParse({ job_id: "" });
		if (parsed.success) throw new Error("the fixture must fail");
		const answer = toolErrorAnswer(parsed.error);
		expect(answer.error).toBe("invalid_input");
		expect(answer.message).toMatch(/^Invalid arguments\. job_id: /);
		expect(answer.message).not.toContain("[{");
	});
});

describe("toolErrorAnswer — internal failures", () => {
	it("hides a programming error's message", () => {
		expect(toolErrorAnswer(new TypeError("Cannot read properties of undefined (reading 'id')"))).toEqual(INTERNAL);
	});

	it("hides a database error's message", () => {
		const err = new Error('relation "secret_table" does not exist');
		err.name = "PostgresError";
		expect(toolErrorAnswer(err)).toEqual(INTERNAL);
	});

	it("hides a Node system error, whose message and code name a host and an errno", () => {
		const err = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), {
			code: "ECONNREFUSED",
			errno: -61,
			syscall: "connect",
		});
		const answer = toolErrorAnswer(err);
		expect(answer).toEqual(INTERNAL);
		expect(JSON.stringify(answer)).not.toContain("10.0.0.5");
	});

	it("hides a result the tool's own output schema refused", () => {
		expect(toolErrorAnswer(new McpOutputContractError(new Error("resource.cluster.endpoint: expected string")))).toEqual(
			INTERNAL,
		);
	});

	it("answers a thrown non-Error as internal", () => {
		expect(toolErrorAnswer("a string")).toEqual(INTERNAL);
	});

	it("keeps a deliberate server-action sentence, under a snake_case code and never its class name (A-23)", () => {
		expect(toolErrorAnswer(new Error("Environment not found for this project"))).toEqual({
			error: "refused",
			message: "Environment not found for this project",
			next_step: REFUSALS.refused.nextStep,
		});
		const coded = Object.assign(new Error("Stale revision."), { code: "stale_revision" });
		expect(toolErrorAnswer(coded).error).toBe("stale_revision");
		const kebab = Object.assign(new Error("Stale revision."), { code: "stale-revision" });
		expect(toolErrorAnswer(kebab).error).toBe("stale_revision");
		const shouting = Object.assign(new Error("Stale revision."), { code: "STALE" });
		expect(toolErrorAnswer(shouting).error).toBe("refused");
		const refusedJob = new Error("A job is already running for this environment.");
		refusedJob.name = "JobRefusalError";
		expect(toolErrorAnswer(refusedJob)).toMatchObject({ error: "job_refused", next_step: REFUSALS.job_refused.nextStep });
	});

	it("answers Next's notFound() as not_found, never its digest", () => {
		const err = Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
		const answer = toolErrorAnswer(err);
		expect(answer.error).toBe("not_found");
		expect(answer.message).not.toContain("NEXT_");
	});

	it("logs an internal failure's class after its code, for diagnosis", () => {
		expect(toolErrorOutcome(new TypeError("x")).logged).toBe("internal_error:TypeError");
		expect(toolErrorOutcome(new McpToolRefusal("not_found", "x")).logged).toBe("not_found");
	});
});

describe("served — the output schema", () => {
	const tool = served(
		{ scope: "read", inputSchema: z.object({ id: z.string().min(1) }), outputSchema: z.object({ n: z.number() }) },
		async (input) => ({ n: input.id === "bad" ? Number.NaN : 1 }),
	);
	const actor: Actor = {
		userId: "user-1",
		orgId: "org-1",
		credential: "agent_oauth",
		credentialRef: "client-1",
		ceiling: { scopes: ["read"], projectIds: null },
	};
	const ctx: HandlerContext = { actor, appOrigin: "https://console.example" };

	it("throws a validation error for refused arguments, which the answer names", async () => {
		const err = await tool.call({ id: "" }, ctx).catch((e: unknown) => e);
		expect(toolErrorAnswer(err).error).toBe("invalid_input");
	});

	it("throws an output-contract error for a result its schema refuses, which the answer hides", async () => {
		const err = await tool.call({ id: "bad" }, ctx).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(McpOutputContractError);
		expect(toolErrorAnswer(err)).toEqual(INTERNAL);
	});
});
