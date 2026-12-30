// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The cloud event ingestion endpoint is retired until each forwarder can authenticate as one
// connection: it answers 410 Gone, whatever is sent, and reaches nothing else.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { POST } from "@/app/api/cloud-events/[provider]/route";

const ROUTE = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../../app/api/cloud-events/[provider]/route.ts",
);

describe("POST /api/cloud-events/[provider]", () => {
	it("answers 410 Gone", async () => {
		const res = await POST();
		expect(res.status).toBe(410);
		const body: unknown = await res.json();
		expect(body).toEqual({ error: expect.stringContaining("not available") });
	});

	it("exports no other method", async () => {
		const mod: Record<string, unknown> = { ...(await import("@/app/api/cloud-events/[provider]/route")) };
		expect(Object.keys(mod).sort()).toEqual(["POST"]);
	});

	it("reads no credential, no request and no database", () => {
		const source = readFileSync(ROUTE, "utf8");
		const code = source
			.split("\n")
			.filter((line) => !line.trimStart().startsWith("//"))
			.join("\n");
		expect(code).not.toMatch(/process\.env/);
		expect(code).not.toMatch(/isInternalAuthorized|bearerMatches/);
		expect(code).not.toMatch(/getServiceDb|@\/lib\/db/);
		expect(code).not.toMatch(/req\.json|request\.json/);
	});
});
