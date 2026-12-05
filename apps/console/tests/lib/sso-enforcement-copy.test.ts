// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment node

// THE CONSOLE'S COPIES OF THE ENTERPRISE MODULE'S SENTENCES (EDN-E5-UI, #8650). The open-core
// boundary keeps the console from importing ee/, so lib/validations/sso-enforcement.ts repeats the
// few constants it shows ahead of a refusal. This reads ee's SOURCE (as text, never as a module) and
// fails when a copy no longer says what ee says, so the step-up screen and the removal dialog cannot
// drift from the refusals the server sends.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE,
	OWNER_BYPASS_RESOURCE,
	SSO_REQUIRED_MESSAGE,
} from "@/lib/validations/sso-enforcement";

/** The repo's ee/src/enforced-sso directory, from apps/console. */
const EE = join(process.cwd(), "..", "..", "ee", "src", "enforced-sso");

/**
 * The string value of `export const <name> = "…" + "…";` in ee module `file`: its string literals
 * concatenated. Throws when the constant is not there, so a rename fails here rather than passing.
 */
function eeConstant(file: string, name: string): string {
	const source = readFileSync(join(EE, file), "utf8");
	const match = new RegExp(`export const ${name}\\s*=\\s*([^;]+);`).exec(source);
	if (!match?.[1]) throw new Error(`${file} no longer exports ${name}`);
	return [...match[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)]
		.map((m): unknown => JSON.parse(`"${m[1]}"`))
		.map((part) => (typeof part === "string" ? part : ""))
		.join("");
}

describe("the console's copies of ee/src/enforced-sso's sentences", () => {
	it.each([
		["evaluator.ts", "SSO_REQUIRED_MESSAGE", SSO_REQUIRED_MESSAGE],
		["provider-guard.ts", "LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE", LAST_VERIFIED_PROVIDER_REMOVAL_MESSAGE],
		["owner-bypass.ts", "OWNER_BYPASS_RESOURCE", OWNER_BYPASS_RESOURCE],
	])("%s %s", (file, name, copy) => {
		expect(copy).toBe(eeConstant(file, name));
	});
});
