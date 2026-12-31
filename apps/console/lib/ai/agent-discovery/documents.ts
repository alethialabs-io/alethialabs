// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The public documents an AI agent probes a site for, served by the console without a session:
//
//   /llms.txt              an index (https://llmstxt.org) pointing at the docs, MCP, CLI, API and pricing
//   /AGENTS.md             how an agent works with this deployment
//   /.well-known/mcp.json  the MCP server card (server-card.ts)
//
// Before these existed the three paths fell through to the console's `/{org}` wildcard and
// redirected to /login, so an agent probing the hosted site found nothing.
//
// Nothing here is typed twice. The tools come from the declared MCP contract (`lib/ai/mcp/surface.ts`),
// the agent rules from the server's own `instructions` (`lib/ai/mcp/server.ts`), the scopes from
// `AGENT_SCOPES`, and the clouds from what this deployment offers (`lib/cloud-providers/availability.ts`)
// less the ones a newcomer cannot connect (`lib/connectors/listing.ts`): a PARKED cloud such as
// Alibaba Cloud since 2026-12-26 stays offered for the organizations already on it, but an agent
// reading these documents is a newcomer, so it is not promised here.

import "server-only";
import { serverInstructions } from "@/lib/ai/mcp/server";
import { AGENT_SCOPES, listExternalTools, type NamedExternalTool, type ToolKind } from "@/lib/ai/mcp/surface";
import { protectedResourceMetadataPath } from "@/lib/auth/mcp-resource";
import { offeredClouds } from "@/lib/cloud-providers/availability";
import { PROVIDERS } from "@/lib/cloud-providers/generated/catalog";
import { isConnectorListed } from "@/lib/connectors/listing";
import { REGISTRY_LISTING } from "./registry-listing";

/**
 * The public product site. The docs and pricing are published there for every installation,
 * hosted or self-hosted, so links to them are absolute.
 */
const PUBLIC_SITE = "https://alethialabs.io";

/** The public docs, under the site's `/docs` base path. */
const DOCS = `${PUBLIC_SITE}/docs`;

/** Where this control plane serves the documents and endpoints an agent needs. */
export interface DiscoveryOrigins {
	/** The console origin, e.g. `https://alethialabs.io`. */
	origin: string;
	/** The MCP endpoint, or null when this deployment cannot serve MCP (no absolute base URL). */
	mcpUrl: string | null;
}

/**
 * The display names of the clouds a newcomer can connect on this deployment, in catalog order: every
 * cloud it offers whose connector is listed for a new connection (or re-enabled by the operator). A
 * parked cloud (`listed: false` in packages/core/categories/catalog.json) is left out.
 */
export function offeredCloudNames(): string[] {
	return offeredClouds()
		.filter((slug) => isConnectorListed(slug))
		.map((slug) => PROVIDERS[slug].name);
}

/**
 * Clouds a newcomer can connect that public product copy does not name (founder ruling: the copy
 * names AWS, Azure and Hetzner). Google Cloud keeps working, and the product's own output, such as
 * the `catalog` tool's result, still lists it.
 */
const UNNAMED_IN_PUBLIC_COPY: ReadonlySet<string> = new Set([PROVIDERS.gcp.name]);

/** The clouds these documents name: the offered ones, less those public copy does not name. */
export function publicCopyCloudNames(): string[] {
	return offeredCloudNames().filter((name) => !UNNAMED_IN_PUBLIC_COPY.has(name));
}

/** `a`, `a and b`, `a, b and c`. */
function inProse(items: readonly string[]): string {
	if (items.length <= 1) return items.join("");
	return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** The declared MCP tools of one kind, in declaration order. */
function toolsOfKind(tools: readonly NamedExternalTool[], kind: ToolKind): NamedExternalTool[] {
	return tools.filter((tool) => tool.kind === kind);
}

/** The MCP lines shared by both documents: where the server is and how it authenticates. */
function mcpLines({ origin, mcpUrl }: DiscoveryOrigins): string[] {
	if (mcpUrl === null) {
		return ["- MCP: this deployment does not serve the MCP endpoint (its base URL is not absolute)."];
	}
	return [
		`- MCP server (Streamable HTTP, OAuth 2.1): ${mcpUrl}`,
		`- MCP server card: ${origin}/.well-known/mcp.json`,
		`- OAuth protected-resource metadata: ${origin}${protectedResourceMetadataPath(mcpUrl)}`,
	];
}

/** Renders `/llms.txt`: a short index of where an agent reads about and talks to this control plane. */
export function renderRootLlmsTxt(origins: DiscoveryOrigins): string {
	const tools = listExternalTools();
	const writes = toolsOfKind(tools, "write").length;
	return `${[
		"# Alethia",
		"",
		"> Let your coding agent build your cloud. You approve every apply. Kubernetes in your own cloud account, from your repo. Only a person can apply. Each apply leaves a signed receipt.",
		"",
		`Alethia is a software product made by Alethia Labs, a software company. It is sold by subscription, with a free plan: Hobby is free, Pro is priced per seat, and Enterprise is sold by contract. Its core is open source under AGPL-3.0, and you can run it yourself. It works with ${inProse(publicCopyCloudNames())}.`,
		"",
		`- [Plans and pricing](${PUBLIC_SITE}/pricing)`,
		`- [Sign up](${PUBLIC_SITE}/signup)`,
		`- [Documentation](${DOCS})`,
		`- [Source code on GitHub](${REGISTRY_LISTING.repository.url})`,
		"",
		`Read ${origins.origin}/AGENTS.md first: it says how an agent should work here.`,
		"",
		"## Docs",
		"",
		`- [Docs index for agents](${DOCS}/llms.txt): every docs page as Markdown`,
		`- [All docs in one file](${DOCS}/llms-full.txt)`,
		`- [Alethia for agents](${DOCS}/agents.md)`,
		"",
		"## MCP",
		"",
		...mcpLines(origins),
		`- [MCP tool reference](${DOCS}/agents/tools.md): ${tools.length} tools, ${writes} of which change something; \`?readonly\` lists only the others`,
		"",
		"## CLI",
		"",
		`- [Install the CLI](${DOCS}/get-started/install-the-cli.md)`,
		`- [The CLI for agents](${DOCS}/agents/cli.md): agent mode, JSON output, exit codes`,
		"",
		"## API",
		"",
		`- OpenAPI 3.1 document: ${origins.origin}/api/openapi.json`,
	].join("\n")}\n`;
}

/** One tool as a list item: `` - `name` (scope): title ``. */
function toolLine(tool: NamedExternalTool): string {
	const scope = tool.scope === null ? "no scope" : `scope \`${tool.scope}\``;
	return `- \`${tool.name}\` (${scope}): ${tool.title}`;
}

/** Renders `/AGENTS.md`: how an agent connects, what it may do, and the rules it follows. */
export function renderAgentsMd(origins: DiscoveryOrigins): string {
	const tools = listExternalTools();
	const instructions = serverInstructions(new Set(tools.map((tool) => tool.name)));
	return `${[
		"# Alethia for AI agents",
		"",
		`Alethia is a software product from Alethia Labs, sold by subscription with a free plan. It designs, plans and runs cloud infrastructure on ${inProse(publicCopyCloudNames())}; the \`catalog\` tool lists every cloud this deployment offers. An agent works with it in two ways, and in both it acts as the person who signed it in: it reaches only what that person's role allows.`,
		"",
		"## Connect",
		"",
		...mcpLines(origins),
		"- The client registers itself (Client ID Metadata Document or Dynamic Client Registration), so it needs no client ID or secret. The person signs in and approves the scopes in the browser.",
		`- Scopes, narrowest first: ${AGENT_SCOPES.map((scope) => `\`${scope}\``).join(", ")}. Each only narrows what the person's role allows. \`apply\` and \`destroy\` unlock only the request for an approval.`,
		"- URL options: `?readonly` lists only the tools that change nothing; `?project=<id>` pins every call to one project; `?features=<groups>` lists only those tool groups.",
		`- The \`alethia\` CLI does everything the console does. Run it with \`ALETHIA_AGENT=yes\` (or \`--agent yes\`): it never prompts and prints JSON. See ${DOCS}/agents/cli.md.`,
		"",
		"## Rules",
		"",
		instructions,
		"",
		"- Run `alethia plan` and show the person the result before any apply or destroy. Never pass `--yes` to `alethia apply` or a destroy without the person's explicit go-ahead.",
		"",
		"## Tools",
		"",
		`The MCP server declares ${tools.length} tools. A token is listed only the tools its scopes can call. Full reference: ${DOCS}/agents/tools.md.`,
		"",
		"### Read",
		"",
		...toolsOfKind(tools, "read").map(toolLine),
		"",
		"### Change (each needs a scope; an apply or a destroy also needs a person's approval)",
		"",
		...toolsOfKind(tools, "write").map(toolLine),
		"",
		"### Other",
		"",
		...toolsOfKind(tools, "meta").map(toolLine),
		"",
		"## More",
		"",
		`- Docs for agents: ${DOCS}/llms.txt`,
		`- OpenAPI 3.1: ${origins.origin}/api/openapi.json`,
		`- MCP Registry: ${REGISTRY_LISTING.name}`,
	].join("\n")}\n`;
}
