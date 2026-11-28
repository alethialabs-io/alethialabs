// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The `pnpm mcp:matrix --login` client (#7995): the metadata document the console publishes, the
// route that serves it, and the agreement between that document and what the script sends.
//
// The document is checked with the cimd plugin's OWN validators, the ones the authorization server
// runs on a fetched document, so "the shape is right" means "the server would accept it" rather than
// "it matches what this test's author expected".

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	MCP_MATRIX_CLIENT_PATH,
	MCP_MATRIX_REDIRECT_URI,
	MCP_MATRIX_SCOPES,
	mcpMatrixClientId,
	mcpMatrixClientMetadata,
} from "@/lib/agents/mcp-matrix-client";
import { AGENT_SCOPES } from "@/lib/approvals/scopes";
import {
	loopbackRedirectUri,
	MATRIX_CLIENT_PATH,
	MATRIX_REDIRECT_URI,
	MATRIX_SCOPES,
	matrixClientId,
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

describe("the matrix client's metadata document", () => {
	const doc = mcpMatrixClientMetadata(ORIGIN);

	it("is a public native client with one loopback redirect and the matrix's scope ceiling", () => {
		expect(doc).toEqual({
			client_id: "https://console.example.com/api/oauth/clients/mcp-matrix.json",
			client_name: "Alethia MCP matrix",
			client_uri: ORIGIN,
			redirect_uris: ["http://127.0.0.1/callback"],
			grant_types: ["authorization_code"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			application_type: "native",
			scope: "read plan apply",
		});
	});

	it("is accepted by the cimd plugin's own validators, under the profile the console configures", () => {
		expect(validateClientIdUrl(doc.client_id)).toBeNull();
		const result = validateCimdMetadata(doc.client_id, doc, { metadataProfile: "mcp-2026-07-28" });
		expect(result.valid ? null : result.error).toBeNull();
	});

	it("names only agent scopes, and never destroy", () => {
		for (const scope of doc.scope.split(" ")) expect(AGENT_SCOPES).toContain(scope);
		expect(doc.scope.split(" ")).not.toContain("destroy");
	});

	it("derives its id from the origin alone, whatever path the origin was given with", () => {
		expect(mcpMatrixClientId(`${ORIGIN}/api/mcp`)).toBe(doc.client_id);
		expect(mcpMatrixClientMetadata(`${ORIGIN}/some/path`).client_id).toBe(doc.client_id);
	});
});

describe("the document agrees with what `pnpm mcp:matrix --login` sends", () => {
	const doc = mcpMatrixClientMetadata(ORIGIN);

	it("has the client id the script derives from the MCP endpoint", () => {
		expect(MATRIX_CLIENT_PATH).toBe(MCP_MATRIX_CLIENT_PATH);
		expect(matrixClientId(`${ORIGIN}/api/mcp`)).toBe(doc.client_id);
	});

	it("registers the redirect URI the script sends, once the listener's port is removed", () => {
		expect(MATRIX_REDIRECT_URI).toBe(MCP_MATRIX_REDIRECT_URI);
		const sent = loopbackRedirectUri(54321);
		expect(sent).toBe("http://127.0.0.1:54321/callback");
		expect(doc.redirect_uris).toContain(withoutPort(sent));
	});

	it("allows exactly the scopes the script asks for", () => {
		expect(MATRIX_SCOPES).toEqual([...MCP_MATRIX_SCOPES]);
		expect(doc.scope).toBe(MATRIX_SCOPES.join(" "));
	});
});

describe("GET /api/oauth/clients/mcp-matrix.json", () => {
	beforeEach(() => {
		auth.mcpResourceUrl = "https://console.example.com/api/mcp";
	});

	it("serves the document for this console's origin, as cacheable JSON", async () => {
		const { GET } = await import("@/app/api/oauth/clients/mcp-matrix.json/route");
		const res = GET();
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toMatch(/^application\/json/);
		expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
		expect(await res.json()).toEqual(mcpMatrixClientMetadata(ORIGIN));
	});

	it("answers 404 when the deployment has no MCP endpoint", async () => {
		auth.mcpResourceUrl = null;
		const { GET } = await import("@/app/api/oauth/clients/mcp-matrix.json/route");
		expect(GET().status).toBe(404);
	});

	it("answers 404 on an http origin, whose client id no CIMD server would accept", async () => {
		auth.mcpResourceUrl = "http://localhost:3000/api/mcp";
		const { GET } = await import("@/app/api/oauth/clients/mcp-matrix.json/route");
		expect(GET().status).toBe(404);
	});
});
