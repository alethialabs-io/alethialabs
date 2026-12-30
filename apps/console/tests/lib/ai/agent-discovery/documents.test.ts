// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The public agent documents (lib/ai/agent-discovery): built from the tool contract, the offered
// clouds and the registry listing, and served without a session.

import { beforeEach, describe, expect, it, vi } from "vitest";

const authState = vi.hoisted((): { mcpResourceUrl: string | null } => ({
	mcpResourceUrl: "https://console.example.com/api/mcp",
}));

vi.mock("@/lib/auth", () => ({
	get mcpResourceUrl() {
		return authState.mcpResourceUrl;
	},
}));
// The real instructions are covered by tests/lib/ai/mcp/server.test.ts; importing server.ts here
// would load every tool handler. The stub states which tools it was told about.
vi.mock("@/lib/ai/mcp/server", () => ({
	serverInstructions: (listed: ReadonlySet<string>) => `INSTRUCTIONS FOR ${listed.size} TOOLS`,
}));

import { offeredCloudNames, renderAgentsMd, renderRootLlmsTxt } from "@/lib/ai/agent-discovery/documents";
import { REGISTRY_LISTING } from "@/lib/ai/agent-discovery/registry-listing";
import {
	discoveryOrigins,
	publicPreflight,
	serverCardResponse,
} from "@/lib/ai/agent-discovery/responses";
import { buildServerCard, SERVER_CARD_MEDIA_TYPE, SERVER_CARD_SCHEMA } from "@/lib/ai/agent-discovery/server-card";
import { AGENT_SCOPES, listExternalTools } from "@/lib/ai/mcp/surface";
import { withHiddenClouds } from "@/lib/cloud-providers/availability";
import { withHiddenConnectors } from "@/lib/connectors/listing";

const ORIGINS = { origin: "https://console.example.com", mcpUrl: "https://console.example.com/api/mcp" };

beforeEach(() => {
	authState.mcpResourceUrl = "https://console.example.com/api/mcp";
});

describe("/llms.txt", () => {
	it("points at the docs, MCP, the CLI, the API and pricing", () => {
		const text = renderRootLlmsTxt(ORIGINS);
		expect(text).toContain("https://alethialabs.io/docs/llms.txt");
		expect(text).toContain("MCP server (Streamable HTTP, OAuth 2.1): https://console.example.com/api/mcp");
		expect(text).toContain("https://console.example.com/.well-known/mcp.json");
		expect(text).toContain("https://console.example.com/.well-known/oauth-protected-resource/api/mcp");
		expect(text).toContain("install-the-cli.md");
		expect(text).toContain("https://console.example.com/api/openapi.json");
		expect(text).toContain("https://alethialabs.io/pricing");
		expect(text).toContain("https://console.example.com/AGENTS.md");
	});

	it("counts the declared tools and the writes among them", () => {
		const tools = listExternalTools();
		const writes = tools.filter((tool) => tool.kind === "write").length;
		expect(renderRootLlmsTxt(ORIGINS)).toContain(`${tools.length} tools, ${writes} of which change something`);
	});

	it("names the clouds this deployment offers, including one an operator re-enabled", async () => {
		expect(renderRootLlmsTxt(ORIGINS)).not.toContain("Civo");
		await withHiddenClouds(["civo"], () => {
			expect(offeredCloudNames()).toContain("Civo");
			expect(renderRootLlmsTxt(ORIGINS)).toContain("Civo");
		});
	});

	it("leaves out a parked cloud, which a newcomer cannot connect, unless the operator lists it again", async () => {
		// Alibaba Cloud is offered (an organization already on it keeps working) but parked: its
		// connector is unlisted, so neither document promises it to an agent arriving now.
		expect(offeredCloudNames()).toEqual(["Amazon Web Services", "Google Cloud Platform", "Microsoft Azure", "Hetzner Cloud"]);
		expect(renderRootLlmsTxt(ORIGINS)).not.toContain("Alibaba");
		expect(renderAgentsMd(ORIGINS)).not.toContain("Alibaba");
		await withHiddenConnectors(["alibaba"], () => {
			expect(renderRootLlmsTxt(ORIGINS)).toContain("Alibaba Cloud");
		});
	});

	it("says so when the deployment serves no MCP endpoint", () => {
		const text = renderRootLlmsTxt({ origin: "http://intranet", mcpUrl: null });
		expect(text).toContain("does not serve the MCP endpoint");
		expect(text).not.toContain("/api/mcp");
	});
});

describe("/AGENTS.md", () => {
	it("lists every declared tool once, with the server's instructions for all of them", () => {
		const text = renderAgentsMd(ORIGINS);
		const tools = listExternalTools();
		for (const tool of tools) {
			expect(text.split(`- \`${tool.name}\` (`).length - 1).toBe(1);
		}
		expect(text).toContain(`INSTRUCTIONS FOR ${tools.length} TOOLS`);
	});

	it("names every scope and the registry entry", () => {
		const text = renderAgentsMd(ORIGINS);
		for (const scope of AGENT_SCOPES) expect(text).toContain(`\`${scope}\``);
		expect(text).toContain(REGISTRY_LISTING.name);
	});
});

describe("the MCP server card", () => {
	it("carries the registry identity and this deployment's endpoint", () => {
		const card = buildServerCard("https://self.example/api/mcp");
		expect(card.$schema).toBe(SERVER_CARD_SCHEMA);
		expect(card.name).toBe(REGISTRY_LISTING.name);
		expect(card.version).toBe(REGISTRY_LISTING.version);
		expect(card.description).toBe(REGISTRY_LISTING.description);
		expect(card.remotes).toEqual([{ type: "streamable-http", url: "https://self.example/api/mcp" }]);
	});

	it("is served publicly as JSON, or as the card media type when asked", async () => {
		const plain = serverCardResponse(new Request("https://console.example.com/.well-known/mcp.json"));
		expect(plain.status).toBe(200);
		expect(plain.headers.get("content-type")).toBe("application/json");
		expect(plain.headers.get("access-control-allow-origin")).toBe("*");
		const body: unknown = await plain.json();
		expect(body).toEqual(buildServerCard("https://console.example.com/api/mcp"));

		const typed = serverCardResponse(
			new Request("https://console.example.com/api/mcp/server-card", { headers: { accept: SERVER_CARD_MEDIA_TYPE } }),
		);
		expect(typed.headers.get("content-type")).toBe(SERVER_CARD_MEDIA_TYPE);
	});

	it("is a 404 when the deployment serves no MCP endpoint", () => {
		authState.mcpResourceUrl = null;
		expect(serverCardResponse(new Request("http://intranet/.well-known/mcp.json")).status).toBe(404);
	});
});

describe("origins and preflight", () => {
	it("prefers the configured MCP resource's origin over the request's", () => {
		expect(discoveryOrigins("http://internal:3000/llms.txt")).toEqual(ORIGINS);
		authState.mcpResourceUrl = null;
		expect(discoveryOrigins("http://internal:3000/llms.txt")).toEqual({ origin: "http://internal:3000", mcpUrl: null });
	});

	it("answers a preflight with open CORS", () => {
		const response = publicPreflight();
		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-origin")).toBe("*");
	});
});
