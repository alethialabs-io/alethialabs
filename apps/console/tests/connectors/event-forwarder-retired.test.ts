// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The cloud event forwarders are unsupported until each can authenticate as one connection. These
// tests pin what that means, at both ends:
//
//   * the console's ingestion endpoint answers 410 Gone, whatever is sent, and reaches nothing else;
//   * no file a customer can run from `infra/connector/` names a platform secret or asks for an
//     ingestion secret: neither the templates nor the forwarder sources, nor the copies the console
//     serves and the CLI embeds;
//   * each forwarder lives in its own `events/` directory with a "not supported yet" README, apart
//     from the connector module, so applying the connector never prompts for any forwarder input.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { POST } from "@/app/api/cloud-events/[provider]/route";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

/** The retired endpoint's source, read to prove what it does not touch. */
const ROUTE = "apps/console/app/api/cloud-events/[provider]/route.ts";

/** Directories never walked: tool output and dependency caches, not repository content. */
const SKIP_DIRS = new Set(["node_modules", ".terraform", ".build"]);

/** Every file under `dir` (repository-relative), recursively. */
function filesUnder(dir: string): string[] {
	const out: string[] = [];
	const walk = (abs: string): void => {
		for (const name of readdirSync(abs)) {
			if (SKIP_DIRS.has(name)) continue;
			const path = join(abs, name);
			if (statSync(path).isDirectory()) walk(path);
			else out.push(relative(REPO, path));
		}
	};
	walk(join(REPO, dir));
	return out;
}

/** Reads a repository file. */
function read(path: string): string {
	return readFileSync(join(REPO, path), "utf8");
}

/** The platform-wide secret name, and every spelling the forwarders used for their ingestion secret. */
const FORBIDDEN = [/ALETHIA_CRON_SECRET/, /INGESTION_SECRET/, /ingestion_secret/, /IngestionSecret/];

/** The clouds whose connector directory carried a forwarder. */
const FORWARDER_CLOUDS = ["aws", "gcp", "azure", "alibaba"] as const;

describe("the connector templates name no platform or ingestion secret", () => {
	const roots = ["infra/connector", "apps/console/public/connector-terraform", "apps/cli/internal/connector"];

	for (const root of roots) {
		it(`no file under ${root} names one`, () => {
			const files = filesUnder(root);
			expect(files.length).toBeGreaterThan(0);
			const hits = files.flatMap((file) => {
				const text = read(file);
				return FORBIDDEN.filter((re) => re.test(text)).map((re) => `${file}: ${re.source}`);
			});
			expect(hits).toEqual([]);
		});
	}

	it("the served setup copies name none either", () => {
		const served = readdirSync(join(REPO, "apps/console/public"))
			.filter((name) => /^alethia-.*\.(sh|yaml)$/.test(name))
			.map((name) => `apps/console/public/${name}`);
		expect(served.length).toBeGreaterThan(0);
		const hits = served.flatMap((file) => FORBIDDEN.filter((re) => re.test(read(file))).map((re) => `${file}: ${re.source}`));
		expect(hits).toEqual([]);
	});
});

describe("each forwarder lives apart from its connector module", () => {
	for (const cloud of FORWARDER_CLOUDS) {
		it(`${cloud}: nothing of the forwarder sits in the connector module directory`, () => {
			const moduleDir = join(REPO, "infra/connector", cloud);
			expect(existsSync(join(moduleDir, "events.tf"))).toBe(false);
			expect(existsSync(join(moduleDir, "forwarder"))).toBe(false);
			expect(existsSync(join(moduleDir, "alethia-events.yaml"))).toBe(false);
			const topLevelTf = readdirSync(moduleDir).filter((name) => name.endsWith(".tf"));
			const hits = topLevelTf.filter((name) => /ingestion_url|archive_file/.test(read(`infra/connector/${cloud}/${name}`)));
			expect(hits).toEqual([]);
		});

		it(`${cloud}: the events directory says it is not supported yet`, () => {
			expect(read(`infra/connector/${cloud}/events/README.md`)).toMatch(/Not supported yet/);
		});
	}
});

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
		const source = read(ROUTE);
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
