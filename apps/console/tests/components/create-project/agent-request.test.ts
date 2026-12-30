// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Do this from your agent": the MCP call the disclosure shows is parsed with create_project's own
// input schema, so the page cannot offer a call the tool refuses; and the call carries the form's own
// key and scans, never a placeholder.

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { agentGap, cliLine, mcpCallText, toAgentRequest } from "@/components/create-project/agent-request";
import { buildCreate } from "@/components/create-project/build-create";
import { planShorthandCreate, shorthandOfCliBody, shorthandOfMcpArgs, type ShorthandDeps } from "@/lib/projects/create-shorthand";
import { createProjectBody } from "@/lib/validations/cli-request-bodies";
import type { CreateProjectOutput } from "@/components/create-project/create-project.wizard";
import { EXTERNAL_TOOLS } from "@/lib/ai/mcp/surface";

const ACCOUNT = "660e8400-e29b-41d4-a716-446655440000";
const KEY = "7b1f0c9e-4a51-4d0e-9a5e-2f6f0f6f8a11";
const BASE: CreateProjectOutput = {
	source: "standard",
	name: " billing ",
	provider: "aws",
	identityId: ACCOUNT,
	region: "eu-west-1",
	repos: [],
	attemptId: KEY,
	description: "",
	proposalId: "",
};
const WORDS = { account: "prod-aws", repos: [] };
const schema = EXTERNAL_TOOLS.create_project.inputSchema;

describe("toAgentRequest", () => {
	it("says a template create on an account, and the tool accepts the call", () => {
		const r = toAgentRequest(BASE, WORDS);
		expect(r?.sentence).toBe("Create the Alethia project billing from the standard template on prod-aws in eu-west-1.");
		expect(r?.mcp).toEqual({ name: "billing", region: "eu-west-1", cloud_account: ACCOUNT, template: "standard", idempotency_key: KEY });
		expect(schema.safeParse(r?.mcp).success).toBe(true);
	});

	it("carries the scans the form ran, and the repositories by name", () => {
		const values: CreateProjectOutput = {
			...BASE,
			source: "import",
			repos: [
				{ repoUrl: "https://github.com/acme/api", ref: "main", scanJobId: "job-1" },
				{ repoUrl: "https://github.com/acme/web", ref: "main", scanJobId: "job-2" },
			],
		};
		const r = toAgentRequest(values, { account: null, repos: ["acme/api", "acme/web"] });
		expect(r?.mcp.from_scans).toEqual(["job-1", "job-2"]);
		expect(r?.sentence).toBe("Create the Alethia project billing from acme/api and acme/web in eu-west-1.");
		expect(schema.safeParse(r?.mcp).success).toBe(true);
	});

	it("leaves the account out of a blank create without one", () => {
		const r = toAgentRequest({ ...BASE, source: "blank", identityId: "" }, { account: null, repos: [] });
		expect(r?.mcp).toEqual({ name: "billing", region: "eu-west-1", idempotency_key: KEY });
		expect(schema.safeParse(r?.mcp).success).toBe(true);
	});

	it.each([
		["no name", { ...BASE, name: "  " }, "name"],
		["no region", { ...BASE, region: "" }, "region"],
		["no draft key yet", { ...BASE, attemptId: "" }, "draft"],
		["a template without an account", { ...BASE, identityId: "" }, "account"],
		["an import with no repositories", { ...BASE, source: "import" as const }, "repository"],
		["a chart to bring", { ...BASE, source: "byo-helm" as const }, "attach"],
		["a described project, even once filled in", { ...BASE, source: "describe" as const, description: "a queue", proposalId: KEY }, "describe"],
	])("says nothing for %s, and names what is missing", (_what, values, gap) => {
		expect(toAgentRequest(values, WORDS)).toBeNull();
		expect(agentGap(values)).toBe(gap);
	});

	it("names no gap when it can say the create", () => {
		expect(agentGap(BASE)).toBeNull();
	});

	it("prints the call as JSON an agent can read back", () => {
		const r = toAgentRequest(BASE, WORDS);
		expect(r).not.toBeNull();
		if (!r) return;
		const text = mcpCallText(r.mcp);
		expect(text.startsWith("create_project(")).toBe(true);
		expect(JSON.parse(text.slice("create_project(".length, -1))).toEqual(r.mcp);
	});
});

describe("cliLine", () => {
	it("says the same create as `alethia project create`, with the form's key", () => {
		const r = toAgentRequest(BASE, WORDS);
		expect(r?.cli).toBe(
			`alethia project create billing --region eu-west-1 --cloud-account ${ACCOUNT} --template standard --no-manifest --idempotency-key ${KEY}`,
		);
	});

	it("repeats --from-scan per scan, and quotes a name a shell would split", () => {
		expect(
			cliLine({ name: "my app's api", region: "eu-west-1", from_scans: ["job-1", "job-2"], idempotency_key: KEY }),
		).toBe(`alethia project create 'my app'\\''s api' --region eu-west-1 --from-scan job-1 --from-scan job-2 --no-manifest --idempotency-key ${KEY}`);
	});
});

// The disclosure promises that the call and the line make the project the page makes. Each start
// goes through each surface's own reading of it — the page's buildCreate, MCP's mapping of
// create_project's arguments, and the CLI route's mapping of the body `alethia project create`
// sends for the line (flag for key, as TestProjectCreate_Shorthand pins in Go) — and the three
// create requests must be the same.
describe("the page, the MCP call and the CLI line make the same create", () => {
	const SCAN_A = "33333333-3333-4333-8333-333333333333";
	const SCAN_B = "44444444-4444-4444-8444-444444444444";
	const deps: ShorthandDeps = {
		cloudAccountProvider: async () => "aws",
		scansProposal: async () => ({ state: "ready", proposalId: "p-1" }),
	};

	/** The body the Go CLI sends for `line`: each flag as its key, stage production for the shorthand. */
	function cliBody(line: string): Record<string, unknown> {
		const words = line.split(" ");
		const body: Record<string, unknown> = { project_name: words[3], stage: "production" };
		const scans: string[] = [];
		for (let i = 4; i < words.length; i++) {
			const flag = words[i];
			const value = words[i + 1];
			if (flag === "--region") body.region = value;
			else if (flag === "--cloud-account") body.cloud_identity_id = value;
			else if (flag === "--template") body.template = value;
			else if (flag === "--from-scan") scans.push(value ?? "");
			else continue;
			i++;
		}
		if (scans.length > 0) body.from_scans = scans;
		return body;
	}

	it.each<[string, CreateProjectOutput]>([
		["standard", { ...BASE, name: "billing" }],
		["ai", { ...BASE, name: "billing", source: "ai" }],
		["custom", { ...BASE, name: "billing", source: "custom" }],
		["blank on an account", { ...BASE, name: "billing", source: "blank" }],
		["blank with no account", { ...BASE, name: "billing", source: "blank", identityId: "" }],
		[
			"scans",
			{
				...BASE,
				name: "billing",
				source: "import",
				repos: [
					{ repoUrl: "https://github.com/acme/web", ref: "main", scanJobId: SCAN_B },
					{ repoUrl: "https://github.com/acme/api", ref: "main", scanJobId: SCAN_A },
				],
			},
		],
	])("%s", async (_start, values) => {
		const page = buildCreate(values);
		const request = toAgentRequest(values, WORDS);
		if (!request) throw new Error("the panel says nothing for this start");

		const viaMcp = await planShorthandCreate(shorthandOfMcpArgs(request.mcp, false), deps);
		const body = createProjectBody.parse(cliBody(request.cli));
		const cliInput = shorthandOfCliBody(body, false);
		if (!cliInput) throw new Error("the CLI line is not a shorthand create");
		const viaCli = await planShorthandCreate(cliInput, deps);
		if (!viaMcp.ok || !viaCli.ok) throw new Error("a surface refused the start");

		expect(viaMcp.design).toEqual(page.input);
		expect(viaCli.design).toEqual(page.input);
		const pageScans = page.attach?.kind === "scans" ? [...page.attach.scanJobIds].sort() : null;
		for (const plan of [viaMcp, viaCli]) {
			expect(plan.attach ? [...plan.attach.jobIds] : null).toEqual(pageScans);
		}
	});
});
