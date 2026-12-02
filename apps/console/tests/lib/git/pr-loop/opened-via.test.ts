// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8482: how a pull request was opened, and for whom.
//   - The webhook records `rescan` for a re-scan branch, `push` for a person's branch, and nothing for
//     Alethia's own change and proposal branches (their writer records them).
//   - A marker in the body of a pull request is read as an ADVISORY hint, and never as the source.
//   - A client id is named only through the fixed catalogue; an unknown one is shown as itself.
//   - The marker a CLI or MCP commit carries cannot break out of a trailer or an HTML comment.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));

import {
	agentBodyMarker,
	agentMarkerClient,
	agentName,
	agentTrailer,
	describeAttribution,
	openedViaForHeadRef,
	parseAgentMarker,
	parseOpenedVia,
	parseRequestedVia,
} from "@/lib/git/pr-loop/opened-via";
import { handlePullRequestEvent, type PullRequestEventDeps } from "@/lib/git/pr-loop/pull-request-event";
import type { WebhookContext } from "@/lib/git/webhooks/dispatch";

const CLAUDE_CODE = "https://claude.ai/code/oauth/client-metadata.json";
const HEAD = "a".repeat(40);

describe("the webhook's own attribution", () => {
	it("is `rescan` for a re-scan branch, `push` for a person's branch, and left to the writer for Alethia's own", () => {
		expect(openedViaForHeadRef("alethia/rescan-p1")).toBe("rescan");
		expect(openedViaForHeadRef("feature/more-replicas")).toBe("push");
		expect(openedViaForHeadRef("alethia/change-p1-abc")).toBeNull();
		expect(openedViaForHeadRef("alethia/proposal-p1")).toBeNull();
	});

	/** A closed `pull_request` delivery on head branch `ref` with `body`. */
	function closed(ref: string, body: string | null): WebhookContext {
		return {
			delivery: {
				provider: "github",
				deliveryId: "d-1",
				event: "pull_request",
				action: "closed",
				installationId: "100",
				payload: {
					action: "closed",
					pull_request: {
						number: 7,
						state: "closed",
						merged: false,
						body,
						user: { id: 1, login: "dev" },
						head: { sha: HEAD, ref, repo: { id: 4242 } },
						base: { ref: "main", repo: { id: 4242 } },
					},
				},
			},
			registrationId: null,
			installation: { gitInstallationId: "gi-a", orgId: "org-a", status: "active" },
			repository: { id: "repo-row", providerRepoId: "4242", fullName: "acme/shop" },
		};
	}

	/** Dependencies that record the upsert and touch nothing else. */
	function deps() {
		return {
			findManagedProject: vi.fn(async () => ({ projectId: "p1", orgId: "org-a", designBranch: "main", designPath: "alethia.yaml" })),
			upsertPullRequest: vi.fn<PullRequestEventDeps["upsertPullRequest"]>(async () => ({ id: "pr-row", checkRunId: null })),
			supersedeOtherHeads: vi.fn(async () => {}),
			recordCheckRun: vi.fn(async () => {}),
			loadApp: vi.fn(async () => null),
			host: vi.fn(async () => null),
			loopActor: vi.fn(async () => null),
			installedBy: vi.fn(async () => null),
			enqueueDesignFilePlan: vi.fn(async () => null),
		} satisfies PullRequestEventDeps;
	}

	it("records a person's push as `push`, with nobody acted for, and the body's marker only as a hint", async () => {
		const d = deps();
		await handlePullRequestEvent(closed("feature/x", "Fixes it.\n\n<!-- alethia-agent: claude-code -->"), d);
		expect(d.upsertPullRequest).toHaveBeenCalledWith(
			expect.objectContaining({ origin: { openedVia: "push", openedForUserId: null }, agentHint: "claude-code" }),
		);
	});

	it("records a re-scan as `rescan`, and leaves a change branch to its writer", async () => {
		const rescan = deps();
		await handlePullRequestEvent(closed("alethia/rescan-p1", null), rescan);
		expect(rescan.upsertPullRequest).toHaveBeenCalledWith(
			expect.objectContaining({ origin: { openedVia: "rescan", openedForUserId: null }, agentHint: null }),
		);
		const change = deps();
		await handlePullRequestEvent(closed("alethia/change-p1-abc", null), change);
		expect(change.upsertPullRequest).toHaveBeenCalledWith(expect.objectContaining({ origin: { openedVia: null, openedForUserId: null } }));
	});
});

describe("the marker", () => {
	it("names the CLI, a catalogued agent by its slug, and an unknown client by its id", () => {
		expect(agentTrailer("cli")).toBe("Alethia-Agent: alethia-cli");
		expect(agentTrailer(`mcp:${CLAUDE_CODE}`)).toBe("Alethia-Agent: claude-code");
		expect(agentMarkerClient("mcp:client-42")).toBe("client-42");
		expect(agentBodyMarker(`mcp:${CLAUDE_CODE}`)).toBe("<!-- alethia-agent: claude-code -->");
	});

	it("cannot break out of a trailer or an HTML comment, whatever the client id holds", () => {
		const hostile = agentMarkerClient("mcp:evil -->\nSigned-off-by: someone <x@y>");
		expect(hostile).not.toMatch(/[\s<>]/);
		expect(agentBodyMarker("mcp:a-->b")).toBe("<!-- alethia-agent: a---b -->");
		expect(agentMarkerClient(`mcp:${"x".repeat(400)}`)).toHaveLength(128);
	});

	it("is read back from a body, and absent from one without it", () => {
		expect(parseAgentMarker(`Body.\n\n${agentBodyMarker("cli")}`)).toBe("alethia-cli");
		expect(parseAgentMarker("no marker here")).toBeNull();
		expect(parseAgentMarker(null)).toBeNull();
	});
});

describe("parsing what was recorded", () => {
	it("accepts each source and rejects anything else", () => {
		for (const v of ["board", "cli", "push", "rescan", "mcp:c1"]) expect(parseOpenedVia(v)).toBe(v);
		for (const v of ["", "mcp:", "agent", "mcp:a\nb", null]) expect(parseOpenedVia(v)).toBeNull();
		expect(parseRequestedVia("cli")).toBe("cli");
		expect(parseRequestedVia("mcp:c1")).toBe("mcp:c1");
		expect(parseRequestedVia("board")).toBeNull();
	});
});

describe("what the board reads", () => {
	it("names a catalogued MCP client and the person it acted for", () => {
		expect(describeAttribution({ openedVia: `mcp:${CLAUDE_CODE}`, openedForUserId: "u1", agentHint: "claude-code" })).toEqual({
			openedVia: `mcp:${CLAUDE_CODE}`,
			source: "mcp",
			agent: { clientId: CLAUDE_CODE, name: "Claude Code", known: true },
			actedForUserId: "u1",
			advisoryAgent: null,
		});
	});

	it("shows an unknown client by its raw id, never a guessed name", () => {
		expect(agentName("client-42")).toEqual({ clientId: "client-42", name: "client-42", known: false });
		expect(describeAttribution({ openedVia: "mcp:client-42", openedForUserId: "u1", agentHint: null }).agent).toEqual({
			clientId: "client-42",
			name: "client-42",
			known: false,
		});
	});

	it("attributes the CLI and the board to the person, with no agent", () => {
		expect(describeAttribution({ openedVia: "cli", openedForUserId: "u1", agentHint: null })).toMatchObject({
			source: "cli",
			agent: null,
			actedForUserId: "u1",
		});
		expect(describeAttribution({ openedVia: "board", openedForUserId: "u2", agentHint: null })).toMatchObject({
			source: "board",
			actedForUserId: "u2",
		});
	});

	it("keeps a person's push theirs: a marker in its body is advisory, and nobody is acted for", () => {
		expect(describeAttribution({ openedVia: "push", openedForUserId: "u1", agentHint: "codex" })).toEqual({
			openedVia: "push",
			source: "push",
			agent: null,
			actedForUserId: null,
			advisoryAgent: { clientId: "codex", name: "OpenAI Codex", known: true },
		});
		expect(describeAttribution({ openedVia: null, openedForUserId: null, agentHint: "made-up" }).advisoryAgent).toEqual({
			clientId: "made-up",
			name: "made-up",
			known: false,
		});
	});

	it("attributes a re-scan to nobody", () => {
		expect(describeAttribution({ openedVia: "rescan", openedForUserId: null, agentHint: null })).toMatchObject({
			source: "rescan",
			agent: null,
			actedForUserId: null,
		});
	});
});
