// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The B3 agent-path run's OAuth client (#9247): its metadata document is one the cimd plugin accepts,
// and it agrees with what scripts/e2e/agent/b3-agent-path.mjs sends through scripts/mcp-matrix/oauth.mjs.

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	AGENT_PATH_CLIENT_PATH,
	AGENT_PATH_OFFLINE_SCOPE,
	AGENT_PATH_REDIRECT_URI,
	AGENT_PATH_SCOPES,
	agentPathClientId,
	agentPathClientMetadata,
} from "@/lib/agents/agent-path-client";
import { AGENT_SCOPES } from "@/lib/approvals/scopes";
import { MCP_PROVIDER_SCOPES } from "@/lib/auth/mcp-scopes";
import {
	AGENT_PATH_CLIENT_PATH as SCRIPT_CLIENT_PATH,
	AGENT_PATH_SCOPES as SCRIPT_SCOPES,
	documentOffersRefresh,
	loopbackRedirectUri,
	MATRIX_REDIRECT_URI,
	matrixClientId,
	OFFLINE_ACCESS_SCOPE,
	scopesToRequest,
} from "../../../../../scripts/mcp-matrix/oauth.mjs";

const auth = vi.hoisted(() => {
	const state: { mcpResourceUrl: string | null } = { mcpResourceUrl: "https://console.example.com/api/mcp" };
	return state;
});
vi.mock("@/lib/auth", () => ({
	get mcpResourceUrl() {
		return auth.mcpResourceUrl;
	},
}));

// tests/setup.ts replaces the cimd plugin with a stub for every suite; this one needs the real one.
vi.unmock("@better-auth/cimd");
const { validateCimdMetadata, validateClientIdUrl } = await vi.importActual<typeof import("@better-auth/cimd")>("@better-auth/cimd");

const ORIGIN = "https://console.example.com";

/** `uri` with its port removed: the form the provider compares loopback redirects in. */
function withoutPort(uri: string): string {
	const url = new URL(uri);
	url.port = "";
	return url.toString();
}

describe("the agent-path client's metadata document", () => {
	const doc = agentPathClientMetadata(ORIGIN);

	it("is a public native client with one loopback redirect, every agent scope and a refresh grant", () => {
		expect(doc).toEqual({
			client_id: "https://console.example.com/api/oauth/clients/agent-path.json",
			client_name: "Alethia agent-path run",
			client_uri: ORIGIN,
			redirect_uris: ["http://127.0.0.1/callback"],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			application_type: "native",
			scope: "read design plan apply destroy offline_access",
		});
	});

	it("is accepted by the cimd plugin's own validators, under the profile the console configures", () => {
		expect(validateClientIdUrl(doc.client_id)).toBeNull();
		const result = validateCimdMetadata(doc.client_id, doc, { metadataProfile: "mcp-2026-07-28" });
		expect(result.valid ? null : result.error).toBeNull();
	});

	it("names the agent scopes and offline_access, and nothing else", () => {
		const scopes = doc.scope.split(" ");
		expect(scopes.filter((s) => s !== AGENT_PATH_OFFLINE_SCOPE).every((s) => AGENT_SCOPES.some((a) => a === s))).toBe(true);
		expect(scopes).toContain("offline_access");
	});

	it("names only scopes the authorization server declares, so none is refused at sign-in", () => {
		for (const scope of doc.scope.split(" ")) expect(MCP_PROVIDER_SCOPES).toContain(scope);
	});

	it("asks for no grant a dynamically registered client could not (no client_credentials)", () => {
		expect(doc.grant_types).not.toContain("client_credentials");
		expect(doc.grant_types).toContain("authorization_code");
	});

	it("is a different client from the matrix's, so neither widens the other's ceiling", () => {
		expect(doc.client_id).not.toContain("mcp-matrix");
	});

	it("derives its id from the origin alone", () => {
		expect(agentPathClientId(`${ORIGIN}/api/mcp`)).toBe(doc.client_id);
	});
});

describe("the document agrees with what the agent-path run sends", () => {
	const doc = agentPathClientMetadata(ORIGIN);

	it("has the client id the script derives from the MCP endpoint", () => {
		expect(SCRIPT_CLIENT_PATH).toBe(AGENT_PATH_CLIENT_PATH);
		expect(matrixClientId(`${ORIGIN}/api/mcp`, SCRIPT_CLIENT_PATH)).toBe(doc.client_id);
	});

	it("registers the redirect URI the script sends, once the listener's port is removed", () => {
		expect(MATRIX_REDIRECT_URI).toBe(AGENT_PATH_REDIRECT_URI);
		expect(doc.redirect_uris).toContain(withoutPort(loopbackRedirectUri(54321)));
	});

	it("allows exactly the scopes the script asks for, offline_access included", () => {
		expect(SCRIPT_SCOPES).toEqual([...AGENT_PATH_SCOPES]);
		expect(OFFLINE_ACCESS_SCOPE).toBe(AGENT_PATH_OFFLINE_SCOPE);
		expect(doc.scope).toBe(scopesToRequest(SCRIPT_SCOPES, true, doc).join(" "));
	});

	it("offers the script a refresh token, so a run outlives its access token without a browser", () => {
		expect(documentOffersRefresh(doc)).toBe(true);
	});
});

describe("GET /api/oauth/clients/agent-path.json", () => {
	beforeEach(() => {
		auth.mcpResourceUrl = "https://console.example.com/api/mcp";
	});

	it("serves the document for this console's origin, as cacheable JSON", async () => {
		const { GET } = await import("@/app/api/oauth/clients/agent-path.json/route");
		const res = GET();
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
		expect(await res.json()).toEqual(agentPathClientMetadata(ORIGIN));
	});

	it("answers 404 when the deployment has no MCP endpoint, or on an http origin", async () => {
		const { GET } = await import("@/app/api/oauth/clients/agent-path.json/route");
		auth.mcpResourceUrl = null;
		expect(GET().status).toBe(404);
		auth.mcpResourceUrl = "http://localhost:3000/api/mcp";
		expect(GET().status).toBe(404);
	});
});
