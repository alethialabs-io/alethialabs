// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one test that runs the report the way the workflow does: the package's own `start` command,
// under tsx, not under vitest. render.test.tsx renders the same email and passed for three weeks
// while every scheduled run died with "React is not defined" — vitest compiles @repo/email's JSX
// with the automatic runtime, and tsx compiled it with the classic one because the file sat outside
// the tsconfig `include` tsx was given (#8468). `--html` renders an empty report with no network and
// no credentials, through the same component tree the send uses.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");

/** Reads `scripts.start` from this package's package.json, failing loudly if it is not a string. */
function startCommand(): string[] {
	const pkg: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const start =
		typeof pkg === "object" && pkg !== null && "scripts" in pkg && typeof pkg.scripts === "object" && pkg.scripts !== null && "start" in pkg.scripts
			? pkg.scripts.start
			: undefined;
	if (typeof start !== "string") throw new Error("package.json has no string scripts.start");
	return start.split(/\s+/).filter(Boolean);
}

describe("pnpm start", () => {
	it("renders the email through tsx without a missing JSX runtime", () => {
		const [bin, ...args] = startCommand();
		expect(bin).toBe("tsx");
		const html = execFileSync(join(root, "node_modules", ".bin", "tsx"), [...args, "--html"], {
			cwd: root,
			encoding: "utf8",
			timeout: 60_000,
			stdio: ["ignore", "pipe", "pipe"],
		});
		expect(html.startsWith("<!DOCTYPE html")).toBe(true);
		// The layout from @repo/email — the file the classic transform broke — rendered too.
		expect(html).toContain("</html>");
	}, 90_000);
});
