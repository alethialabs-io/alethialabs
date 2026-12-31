// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `/.well-known/security.txt` as the console serves it. The file's own fields (contact, expiry,
// canonical address) are checked where it is registered: packages/legal/src/pages/security-txt.test.ts.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ mcpResourceUrl: null }));
vi.mock("@/lib/ai/mcp/server", () => ({ serverInstructions: () => "" }));

import { securityTxtResponse } from "@/lib/ai/agent-discovery/responses";

const REGISTERED = readFileSync(
	join(__dirname, "../../../../../../packages/legal/static/.well-known/security.txt"),
	"utf8",
);

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("/.well-known/security.txt", () => {
	it("serves the registered file byte for byte as plain text on the hosted service", async () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		const response = securityTxtResponse();
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(await response.text()).toBe(REGISTERED);
	});

	it("is a 404 on a self-hosted deployment, whose reports go to its own operator", () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "");
		expect(securityTxtResponse().status).toBe(404);
	});
});
