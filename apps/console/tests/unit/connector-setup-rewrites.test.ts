// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The short cloud-connector setup URLs: `curl -fsSL https://get.alethialabs.io/<cloud> | bash -s -- …`.
// Each must reach the setup script this deploy ships in public/, before the `/{org}` wildcard can
// claim the path (an afterFiles rewrite loses to a page route), and the checksum file published beside
// them must list exactly the scripts it serves.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import config, { type NextConfigInput } from "../../next.config";

const PUBLIC = join(__dirname, "../../public");
const CLOUDS = ["aws", "azure", "gcp", "alibaba"] as const;

interface HostRewrite {
	source: string;
	destination: string;
	has?: { type: string; value: string }[];
}

/** Narrows the resolved config to one that declares rewrites(). */
function hasRewrites(value: unknown): value is { rewrites: () => Promise<unknown> } {
	return typeof value === "object" && value !== null && "rewrites" in value && typeof value.rewrites === "function";
}

/** Narrows a rewrites() result to the grouped form. */
function hasBeforeFiles(value: unknown): value is { beforeFiles: HostRewrite[] } {
	return typeof value === "object" && value !== null && "beforeFiles" in value && Array.isArray(value.beforeFiles);
}

/** Resolves a config the way Next does: invoke it if it is a function, else use it as-is. */
async function resolveLikeNext(input: NextConfigInput): Promise<unknown> {
	return typeof input === "function"
		? await input("phase-production-build", { defaultConfig: {} })
		: input;
}

/** The console's beforeFiles rewrites, resolved the way Next resolves the config. */
async function beforeFiles(): Promise<HostRewrite[]> {
	const resolved = await resolveLikeNext(config);
	if (!hasRewrites(resolved)) throw new Error("the console config declares no rewrites()");
	const rewrites = await resolved.rewrites();
	if (!hasBeforeFiles(rewrites)) throw new Error("rewrites() no longer returns the beforeFiles form");
	return rewrites.beforeFiles;
}

describe("get.alethialabs.io/<cloud>", () => {
	it.each(CLOUDS)("/%s serves this deploy's setup script, before any page route", async (cloud) => {
		const rule = (await beforeFiles()).find(
			(r) => r.source === `/${cloud}` && r.has?.some((h) => h.type === "host" && h.value === "get.alethialabs.io"),
		);
		expect(rule?.destination).toBe(`/alethia-${cloud}-setup.sh`);
		expect(existsSync(join(PUBLIC, `alethia-${cloud}-setup.sh`))).toBe(true);
	});

	it.each(CLOUDS)("the %s script runs nothing until its last line calls main", (cloud) => {
		const lines = readFileSync(join(PUBLIC, `alethia-${cloud}-setup.sh`), "utf8").trimEnd().split("\n");
		expect(lines.at(-1)).toBe('main "$@"');
		expect(lines).toContain("main() {");
	});

	it("connector-setup.sha256 lists every script with its current digest", () => {
		const listed = readFileSync(join(PUBLIC, "connector-setup.sha256"), "utf8");
		for (const cloud of CLOUDS) {
			const file = `alethia-${cloud}-setup.sh`;
			const hex = createHash("sha256").update(readFileSync(join(PUBLIC, file))).digest("hex");
			expect(listed).toContain(`${hex}  ${file}\n`);
		}
	});
});
