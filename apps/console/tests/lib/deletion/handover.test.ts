// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The handover bundle (lib/deletion/handover.ts, #6927): a byte-deterministic .tar.gz, because a
// release is bound to the bundle by its digest and the server must be able to rebuild the same bytes.
// Round-tripped through the system's own `tar`, so the format is checked by a reader we did not write.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { handoverBundle, handoverReadme, type HandoverFile, runnerHandoverReadme, tarArchive } from "@/lib/deletion/handover";

/** A file whose content is `body`. */
function file(path: string, body: string): HandoverFile {
	return { path, content: new TextEncoder().encode(body) };
}

const FILES: HandoverFile[] = [
	file("tofu.tfstate", JSON.stringify({ version: 4, resources: [] })),
	file("module/main.tf", 'resource "null_resource" "x" {}\n'),
	file(".terraform.lock.hcl", "# lock\n"),
	file("README.md", "# Handover\n"),
];

describe("handoverBundle", () => {
	it("is byte-deterministic: the same files give the same digest, in any order", () => {
		const a = handoverBundle(FILES);
		const b = handoverBundle([...FILES].reverse());
		expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(b.sha256).toBe(a.sha256);
	});

	it("a changed byte changes the digest", () => {
		const changed = FILES.map((f) => (f.path === "tofu.tfstate" ? file(f.path, '{"version":4,"serial":2}') : f));
		expect(handoverBundle(changed).sha256).not.toBe(handoverBundle(FILES).sha256);
	});

	it("writes a gzip header that does not depend on the host: mtime 0, OS byte 255", () => {
		const { bytes } = handoverBundle(FILES);
		expect([...bytes.slice(4, 8)]).toEqual([0, 0, 0, 0]);
		expect(bytes[9]).toBe(255);
	});

	it("is a tar archive the system's tar reads back, file for file", () => {
		const dir = mkdtempSync(join(tmpdir(), "handover-"));
		const archive = join(dir, "bundle.tar");
		writeFileSync(archive, gunzipSync(handoverBundle(FILES).bytes));
		const listed = execFileSync("tar", ["-tf", archive], { encoding: "utf8" }).trim().split("\n");
		expect(listed).toEqual([".terraform.lock.hcl", "README.md", "module/main.tf", "tofu.tfstate"]);
		const out = join(dir, "out");
		execFileSync("mkdir", [out]);
		execFileSync("tar", ["-xf", archive, "-C", out]);
		expect(readFileSync(join(out, "module/main.tf"), "utf8")).toBe('resource "null_resource" "x" {}\n');
	});

	it("carries a path longer than 100 bytes through the USTAR prefix", () => {
		const deep = `module/${"d".repeat(60)}/${"e".repeat(60)}/main.tf`;
		const dir = mkdtempSync(join(tmpdir(), "handover-"));
		const archive = join(dir, "deep.tar");
		writeFileSync(archive, tarArchive([file(deep, "x")]));
		expect(execFileSync("tar", ["-tf", archive], { encoding: "utf8" }).trim()).toBe(deep);
	});

	it("refuses a path that escapes the bundle, and a duplicate", () => {
		expect(() => tarArchive([file("../etc/passwd", "x")])).toThrow(/not a relative path/);
		expect(() => tarArchive([file("/abs", "x")])).toThrow(/not a relative path/);
		expect(() => tarArchive([file("a", "x"), file("a", "y")])).toThrow(/appears twice/);
	});
});

describe("handoverReadme", () => {
	it("says it keeps running and billing, names the account, and how to migrate the state", () => {
		const readme = handoverReadme({ ref: "shop/prod", cloud: "AWS", account: "123456789012", resources: 47, iacVersion: "1.4.0", moduleIncluded: true });
		expect(readme).toContain("# Handover: shop/prod");
		expect(readme).toContain("Its 47 resources keep\nrunning in AWS 123456789012, and AWS keeps billing you for them.");
		expect(readme).toContain("tofu init -migrate-state");
		expect(readme).toContain("template version 1.4.0");
	});

	it("says when the module source is not included", () => {
		const readme = handoverReadme({ ref: "shop/prod", cloud: "Civo", account: null, resources: 3, iacVersion: "1.4.0", moduleIncluded: false });
		expect(readme).toContain("The module source is not in this bundle");
		expect(readme).not.toContain("| `module/` |");
		expect(readme).toContain("running in Civo, and Civo keeps billing you");
	});
});

describe("runnerHandoverReadme (#9932)", () => {
	it("says the infrastructure keeps running and billing, the runner keeps working, and how to take it over or remove it", () => {
		const readme = runnerHandoverReadme({ ref: "eu-runner", cloud: "AWS", account: "123456789012", resources: 3 });
		expect(readme).toContain("# Handover: runner eu-runner");
		expect(readme).toContain("Its 3\nresources keep running in AWS 123456789012, and AWS keeps billing you for them.");
		expect(readme).toContain("now listed as a runner\nyou registered");
		expect(readme).toContain("tofu init -migrate-state");
		expect(readme).toContain("Remove the runner from the Runners page");
		expect(readme).not.toContain("| `module/` |");
	});
});
