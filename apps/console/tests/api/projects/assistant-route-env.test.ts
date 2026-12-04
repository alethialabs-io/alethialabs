// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Pins the environment scoping of POST /api/projects/[projectId]/assistant. Before this the
// route never learned which environment the user was looking at: the prompt had no scope, the
// tools had no scope, and the approval card planned/deployed the project's DEFAULT environment
// whatever the topbar switcher said. Every collaborator is mocked; what is asserted is the
// wiring — the body's id goes through `resolveActiveEnvironmentId` (org-scoped, falls back to
// the default), the resolved id reaches the prompt, the knowledge readers and the tool builder.
// Since ADR 0003 slice 6 the turn is accepted through `reserveTurn` (stubbed here to accept) and runs
// as the actor `resolveTurnActor` resolved for the body's org, so that actor is what the knowledge
// readers are handed.

import { beforeEach, describe, expect, it, vi } from "vitest";

// A build with no sign-in policy gate: this suite is not about the gate (tests/lib/sign-in-policy-coverage/ is).
// Partial: the route's other reads of the edition stay real; only the gate's lookup answers "none".
vi.mock("@/lib/enterprise", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/enterprise")>()),
	getEnterprise: () => null,
}));
vi.mock("server-only", () => ({}));

/**
 * The argument type is declared, not inferred. `vi.fn(() => …)` infers a ZERO-argument signature, so
 * the mock forwards below fail to type-check and `streamText.mock.calls[0][0]` is an index into an
 * empty tuple — which is what `systemPrompt()` reads to make every assertion in this file.
 */
const streamText = vi.fn((_args: StreamTextArgs) => ({
	toUIMessageStream: () => ({}),
}));

/** Only the shape this file reads back: the messages the route composed. */
interface StreamTextArgs {
	messages?: Array<{ role: string; content: string }>;
	[key: string]: unknown;
}
vi.mock("ai", () => ({
	convertToModelMessages: vi.fn(async (m: unknown) => m),
	createUIMessageStream: vi.fn(
		({ execute }: { execute: (o: { writer: unknown }) => Promise<void> | void }) => {
			// The streamText call is synchronous at the top of `execute`; what follows it reads a real
			// stream, which this stub does not produce, so its rejection is expected and swallowed.
			void Promise.resolve()
				.then(() => execute({ writer: { write: vi.fn(), merge: vi.fn() } }))
				.catch(() => undefined);
			return {};
		},
	),
	createUIMessageStreamResponse: vi.fn(() => new Response("ok")),
	generateId: () => "answer-1",
	isToolUIPart: () => false,
	readUIMessageStream: vi.fn(),
	stepCountIs: vi.fn(() => () => false),
	streamText: (args: StreamTextArgs) => streamText(args),
}));

vi.mock("@/app/server/actions/resolve", () => ({
	resolveActiveEnvironmentId: vi.fn(),
}));
vi.mock("@/lib/ai/project-knowledge", () => ({
	buildProjectKnowledge: vi.fn(),
	formatContextBlock: vi.fn(() => ""),
	readAgentContext: vi.fn(async () => null),
}));
vi.mock("@/lib/ai/environment-knowledge", () => ({
	buildEnvironmentKnowledge: vi.fn(),
}));
vi.mock("@/lib/ai/tools", () => ({ buildProjectAgentTools: vi.fn(() => ({})) }));
vi.mock("@/lib/auth/owner", () => ({ getOwner: vi.fn(async () => "user-1") }));
vi.mock("@/lib/authz/guard", () => ({
	currentActor: vi.fn(async () => ({ userId: "user-1", orgId: "session-org" })),
	resolveTurnActor: vi.fn(async (userId: string, orgId: string) => ({ userId, orgId })),
}));
vi.mock("@/lib/authz", () => ({ getPdp: () => ({ can: async () => ({ allowed: true }) }) }));
// The thread's pin (none) and the project check (the project is in the org).
vi.mock("@/lib/approvals/context", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/approvals/context")>()),
	readAgentPolicy: async () => ({ agentAccessEnabled: true }),
}));
vi.mock("@/lib/db", () => ({
	// The kill switch's read (lib/agent/kill-switch.ts); readAgentPolicy is faked below as on.
	withActorScope: async (_actor: unknown, fn: (t: object) => Promise<unknown>) => fn({}),
	getServiceDb: () => ({
		select: () => ({ from: () => ({ where: async () => [{ billingOrgId: null, id: "p" }] }) }),
	}),
}));
vi.mock("@/lib/agent/turn-claims", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/agent/turn-claims")>()),
	reserveTurn: vi.fn(async () => ({
		outcome: "accepted",
		turn: {
			claimId: "c1",
			token: "t1",
			userId: "user-1",
			threadId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
			threadKind: "agent",
			projectId: "2b6c0d1e-7a3c-4b5d-8f0a-1c2d3e4f5a6b",
			billingOrgId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			aiKind: "agent",
			turnId: "u1",
			attemptKey: "answer",
			attemptNo: 1,
			kind: "answer",
			acceptedRevision: 2,
			charge: { source: "included", credits: 0 },
			modelInput: [],
		},
	})),
	heartbeatTurn: vi.fn(async () => true),
	finalizeTurn: vi.fn(async () => ({ outcome: "won", state: "failed" })),
}));
vi.mock("@/lib/billing/agent-metering", () => ({ recordAgentTurnUsage: vi.fn() }));
vi.mock("@/lib/billing/ai-quota", () => ({
	meteringFailed: vi.fn(() => () => undefined),
	recordAiUsage: vi.fn(),
}));
vi.mock("@/lib/billing/ai-guard", () => ({
	AiBudgetError: class AiBudgetError extends Error {},
	assertAiAllowed: vi.fn(async () => ({ source: "included", credits: 1 })),
	releaseAiHold: vi.fn(),
}));
vi.mock("@/lib/billing/ai-plan", () => ({ resolveAiTier: vi.fn(async () => "ai_free") }));
vi.mock("@/lib/config/ai", () => ({
	isAiConfigured: () => true,
	getExecutorModel: () => ({ key: "haiku", model: {} }),
	getAdvisorModel: () => ({ key: "haiku", model: {} }),
}));

import { resolveActiveEnvironmentId } from "@/app/server/actions/resolve";
import { buildEnvironmentKnowledge } from "@/lib/ai/environment-knowledge";
import { buildProjectKnowledge } from "@/lib/ai/project-knowledge";
import { buildProjectAgentTools } from "@/lib/ai/tools";

const PROJECT = "2b6c0d1e-7a3c-4b5d-8f0a-1c2d3e4f5a6b";
const REQUESTED_ENV = "3f7c1a2e-8b4d-4c6e-9a1b-2d3e4f5a6b7c";
const DEFAULT_ENV = "4a8d2b3f-9c5e-4d7f-8b2c-3e4f5a6b7c8d";
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACTOR = { userId: "user-1", orgId: ORG };

/** POST the route with a body; only `environmentId` / `view` vary per test. */
async function post(body: Record<string, unknown>) {
	const { POST } = await import("@/app/api/projects/[projectId]/assistant/route");
	return POST(
		new Request(`https://console.local/api/projects/${PROJECT}/assistant`, {
			method: "POST",
			body: JSON.stringify({
				messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "what is here" }] }],
				threadId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
				orgId: ORG,
				turn: { trigger: "submit-message", turnId: "u1", baseRevision: 1 },
				mentions: [],
				deepReasoning: false,
				...body,
			}),
		}),
		{ params: Promise.resolve({ projectId: PROJECT }) },
	);
}

/** The system prompt the route handed to streamText. */
function systemPrompt(): string {
	const call = streamText.mock.calls[0]?.[0];
	const system = call?.messages?.find((m) => m.role === "system");
	if (!system) throw new Error("streamText was not handed a system message");
	return system.content;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(resolveActiveEnvironmentId).mockResolvedValue(REQUESTED_ENV);
	vi.mocked(buildProjectKnowledge).mockResolvedValue("## Project knowledge\n- Name: checkout");
	vi.mocked(buildEnvironmentKnowledge).mockResolvedValue({
		name: "prod-eu",
		block: `## Environment knowledge (live)\n- Name: prod-eu · id: ${REQUESTED_ENV}`,
	});
});

describe("POST /api/projects/[projectId]/assistant — environment scope", () => {
	it("resolves the body's environment id under the caller's org", async () => {
		const res = await post({ environmentId: REQUESTED_ENV });
		expect(res.status).toBe(200);
		expect(resolveActiveEnvironmentId).toHaveBeenCalledWith(PROJECT, REQUESTED_ENV);
	});

	it("puts the Environment block and the scope rule on the system prompt", async () => {
		await post({
			environmentId: REQUESTED_ENV,
			view: {
				path: "/acme/checkout/prod-eu",
				surface: "architecture",
				openCard: { kind: "database", name: "orders" },
			},
		});
		const system = systemPrompt();
		expect(system).toContain("## Environment knowledge (live)");
		expect(system).toContain(`- Name: prod-eu · id: ${REQUESTED_ENV}`);
		expect(system).toContain(
			`This conversation is scoped to environment "prod-eu" (id: ${REQUESTED_ENV})`,
		);
		expect(system).toContain(
			`Every \`propose_operation\` MUST carry \`environmentId: ${REQUESTED_ENV}\``,
		);
		expect(system).toContain(
			'The user is on the architecture surface (/acme/checkout/prod-eu) with the database card "orders" open.',
		);
		expect(system).toContain("discussed a different environment, say so before acting");
		// The knowledge readers are scoped to the same id the prompt names.
		expect(buildEnvironmentKnowledge).toHaveBeenCalledWith(ACTOR, PROJECT, REQUESTED_ENV);
		expect(buildProjectKnowledge).toHaveBeenCalledWith(ACTOR, PROJECT, REQUESTED_ENV);
	});

	it("hands the resolved environment to the tool builder", async () => {
		await post({ environmentId: REQUESTED_ENV });
		expect(buildProjectAgentTools).toHaveBeenCalledWith(undefined, {
			environmentId: REQUESTED_ENV,
		});
	});

	it("scopes to the RESOLVED id, not the requested one, when a foreign id falls back to the default", async () => {
		vi.mocked(resolveActiveEnvironmentId).mockResolvedValue(DEFAULT_ENV);
		vi.mocked(buildEnvironmentKnowledge).mockResolvedValue({ name: "dev", block: "" });
		await post({ environmentId: REQUESTED_ENV });
		expect(resolveActiveEnvironmentId).toHaveBeenCalledWith(PROJECT, REQUESTED_ENV);
		expect(buildProjectAgentTools).toHaveBeenCalledWith(undefined, {
			environmentId: DEFAULT_ENV,
		});
		const system = systemPrompt();
		expect(system).toContain(`environmentId: ${DEFAULT_ENV}`);
		expect(system).not.toContain(REQUESTED_ENV);
	});

	it("resolves the default when the body carries no environment (a malformed id parses to null)", async () => {
		vi.mocked(resolveActiveEnvironmentId).mockResolvedValue(DEFAULT_ENV);
		await post({ environmentId: "not-a-uuid" });
		expect(resolveActiveEnvironmentId).toHaveBeenCalledWith(PROJECT, undefined);
	});

	it("orients the model on an unknown surface as 'other' rather than dropping the turn", async () => {
		const res = await post({
			environmentId: REQUESTED_ENV,
			view: { path: "/acme/checkout/billing", surface: "billing" },
		});
		expect(res.status).toBe(200);
		expect(systemPrompt()).toContain("The user is on the other surface (/acme/checkout/billing).");
	});

	// The resolver already falls back to the project's default and repairs a foreign id, so getting
	// here means there is NO environment. Telling the model a default will be used describes one
	// that does not exist, and it would go on to propose a deploy that cannot run and report it as
	// queued — the wrong-environment failure again, in its most confident form.
	it("says there is no environment at all, and does not promise a default", async () => {
		vi.mocked(resolveActiveEnvironmentId).mockRejectedValue(
			new Error("Project has no default environment"),
		);
		await post({});
		expect(buildEnvironmentKnowledge).not.toHaveBeenCalled();
		expect(buildProjectAgentTools).toHaveBeenCalledWith(undefined, { environmentId: null });
		const system = systemPrompt();
		expect(system).toContain("This project has NO environment yet");
		expect(system).toContain("an environment has to be created first");
		expect(system).not.toMatch(/runs against the project's DEFAULT environment/);
		expect(system).not.toContain("## Environment knowledge");
	});

	it("keeps the prompt when the environment knowledge read fails (a degraded block, not a 500)", async () => {
		vi.mocked(buildEnvironmentKnowledge).mockRejectedValue(new Error("db down"));
		const res = await post({ environmentId: REQUESTED_ENV });
		expect(res.status).toBe(200);
		const system = systemPrompt();
		// The id still scopes the proposals even when the name could not be read.
		expect(system).toContain(`(name not visible) (id: ${REQUESTED_ENV})`);
	});
});
