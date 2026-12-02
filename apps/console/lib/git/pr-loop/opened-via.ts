// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// HOW A PULL REQUEST WAS OPENED, AND FOR WHOM (#8482, founder ruling on #6937).
//
// Alethia tells agent-opened pull requests apart by convention, and records the answer on the pull
// request row (`git_pull_requests.opened_via`, `opened_for_user_id`):
//
//   board         Alethia's change writer opened it, asked from the console's board.
//   cli           …asked by `alethia changes open-pr`.
//   mcp:<client>  …asked over MCP by OAuth client <client> (the token's `azp`/`client_id`).
//   rescan        a re-scan's pull request (GIT-G12, branch `alethia/rescan-*`).
//   push          a person opened it from a branch they pushed; it stays attributed to them.
//
// WHERE EACH VALUE COMES FROM. board/cli/mcp are recorded by OUR writer at open time, from the actor
// that called it (lib/git/change-pr/change-pr.ts) — that is the authoritative source, and the first
// value recorded on a row is kept. `rescan` and `push` are what the webhook derives for a pull request
// it sees, from the head branch alone; for one of Alethia's own `alethia/change-*` or
// `alethia/proposal-*` branches it records nothing and leaves the row to the writer.
//
// THE MARKER. A commit the writer makes for the CLI or an MCP client carries an `Alethia-Agent:
// <client>` trailer, and the pull request body a hidden `<!-- alethia-agent: <client> -->` line. Both
// fit the GitHub App's existing `contents: write` and `pull_requests: write`; a label would need the
// repository's labels to exist, which is not a permission the App asks for. The marker is for people
// and tools READING the repository. A marker found in a pull request Alethia did not open is recorded
// as `agent_hint` and shown as ADVISORY: anyone who can edit a pull request body can write one.
//
// NONE OF THIS IS AN AUTHORIZATION INPUT. Who may plan, approve or apply is decided by the PDP and the
// approval engine on the actor; nothing here is read by them, and nothing may start reading it.

import { type AgentApp, AGENT_APPS, agentAppFor } from "@/lib/agents/catalog";

/** How a pull request was opened. See the file header. */
export type PullRequestOpenedVia = "board" | "cli" | "push" | "rescan" | `mcp:${string}`;

/** The surface that asked Alethia's writer for a change pull request, when it was not the board. */
export type RequestedVia = "cli" | `mcp:${string}`;

/** The longest OAuth client id an `mcp:` value carries; the database's CHECK holds the same bound. */
const MAX_CLIENT_ID = 512;

/** The longest marker value written or read. The `agent_hint` CHECK holds the same bound. */
const MAX_MARKER = 128;

/** True when `value` contains a control character (a newline would end a trailer early). */
function hasControl(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/** True when `value` is `mcp:` and a client id the database accepts. */
function isMcp(value: string): value is `mcp:${string}` {
	const client = value.slice(4);
	return value.startsWith("mcp:") && client.length > 0 && client.length <= MAX_CLIENT_ID && !hasControl(client);
}

/** `value` as a recorded `opened_via`, or null when it is absent or not one. */
export function parseOpenedVia(value: string | null | undefined): PullRequestOpenedVia | null {
	if (value === "board" || value === "cli" || value === "push" || value === "rescan") return value;
	if (typeof value === "string" && isMcp(value)) return value;
	return null;
}

/** `value` as a recorded `jobs.requested_via`, or null when it is absent or not one. */
export function parseRequestedVia(value: string | null | undefined): RequestedVia | null {
	if (value === "cli") return value;
	if (typeof value === "string" && isMcp(value)) return value;
	return null;
}

/**
 * What the webhook records for a pull request it sees, from its head branch: `rescan` for a re-scan's
 * branch, nothing for Alethia's own change and proposal branches (their writer records them), and
 * `push` for every other branch — a person's.
 */
export function openedViaForHeadRef(headRef: string): PullRequestOpenedVia | null {
	if (headRef.startsWith("alethia/rescan-")) return "rescan";
	if (headRef.startsWith("alethia/change-") || headRef.startsWith("alethia/proposal-")) return null;
	return "push";
}

// ── the marker ─────────────────────────────────────────────────────────────────────────────────

/** The commit trailer key of the marker. */
export const AGENT_TRAILER = "Alethia-Agent";

/** The characters a marker value keeps; anything else becomes `-`. */
const MARKER_UNSAFE = /[^A-Za-z0-9._~:/@+-]/g;

/** The marker's hidden line in a pull request body. */
const BODY_MARKER = /<!--\s*alethia-agent:\s*([A-Za-z0-9._~:/@+-]{1,128})\s*-->/i;

/**
 * The client a marker names for `via`: `alethia-cli` for the CLI, the catalogue's slug for a known MCP
 * app (`claude-code`, `codex`, …), and otherwise the client id itself, reduced to characters that
 * cannot break out of a trailer or an HTML comment.
 */
export function agentMarkerClient(via: RequestedVia): string {
	if (via === "cli") return "alethia-cli";
	const clientId = via.slice(4);
	const app = agentAppFor(clientId);
	if (app) return app.slug;
	return clientId.replace(MARKER_UNSAFE, "-").slice(0, MAX_MARKER);
}

/** The `Alethia-Agent: <client>` trailer block appended to a commit message the writer makes for `via`. */
export function agentTrailer(via: RequestedVia): string {
	return `${AGENT_TRAILER}: ${agentMarkerClient(via)}`;
}

/** The hidden body line of a pull request the writer opens for `via`. */
export function agentBodyMarker(via: RequestedVia): string {
	return `<!-- alethia-agent: ${agentMarkerClient(via)} -->`;
}

/**
 * The client a pull request body's `alethia-agent` marker names, or null when it carries none.
 * ADVISORY: whoever can edit the body can write it.
 */
export function parseAgentMarker(body: string | null | undefined): string | null {
	if (!body) return null;
	return BODY_MARKER.exec(body)?.[1] ?? null;
}

// ── what the board reads ──────────────────────────────────────────────────────────────────────

/** An agent, named for display. */
export interface AgentName {
	/** The OAuth client id, or the marker value for an advisory marker. */
	clientId: string;
	/** The catalogue's name for a known app; otherwise the raw id, unchanged. */
	name: string;
	/** True when the name came from the fixed catalogue (lib/agents/catalog.ts). */
	known: boolean;
}

/**
 * How the board says who opened a pull request: "opened by Claude Code for <person>". Display only —
 * never an authorization input.
 */
export interface PullRequestAttribution {
	/** The recorded value, or null on a row nobody has attributed (shown as a person's push). */
	openedVia: PullRequestOpenedVia | null;
	/** Where it came from, with the client id stripped. */
	source: "board" | "cli" | "mcp" | "push" | "rescan" | null;
	/** The MCP client that asked, named through the catalogue; null for every other source. */
	agent: AgentName | null;
	/** The Alethia user the writer acted for; the board names them from the org's members. */
	actedForUserId: string | null;
	/**
	 * The marker in the body of a pull request Alethia's writer did NOT open. ADVISORY: anyone who can
	 * edit the body can write it; never trusted, never an authorization input. Null for one we opened.
	 */
	advisoryAgent: AgentName | null;
}

/** The catalogue entry whose slug is `slug`, for an advisory marker. */
function appBySlug(slug: string): AgentApp | null {
	return AGENT_APPS.find((app) => app.slug === slug) ?? null;
}

/** The display name of MCP client `clientId`: the catalogue's name, or the raw id. */
export function agentName(clientId: string): AgentName {
	const app = agentAppFor(clientId);
	return app ? { clientId, name: app.name, known: true } : { clientId, name: clientId, known: false };
}

/** The attribution of a pull request row, from its recorded columns. */
export function describeAttribution(row: {
	openedVia: string | null;
	openedForUserId: string | null;
	agentHint: string | null;
}): PullRequestAttribution {
	const openedVia = parseOpenedVia(row.openedVia);
	const ours = openedVia === "board" || openedVia === "cli" || (openedVia !== null && isMcp(openedVia));
	const source = openedVia === null ? null : isMcp(openedVia) ? "mcp" : openedVia;
	const agent = openedVia !== null && isMcp(openedVia) ? agentName(openedVia.slice(4)) : null;
	let advisoryAgent: AgentName | null = null;
	if (!ours && row.agentHint) {
		const app = appBySlug(row.agentHint);
		advisoryAgent = app
			? { clientId: row.agentHint, name: app.name, known: true }
			: { clientId: row.agentHint, name: row.agentHint, known: false };
	}
	return {
		openedVia,
		source,
		agent,
		actedForUserId: ours ? row.openedForUserId : null,
		advisoryAgent,
	};
}
