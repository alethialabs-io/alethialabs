// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8535 / #8546: the фактура golden comparison is an explicit read of the file and a string compare,
// not `toMatchFileSnapshot`. Under a saturated merge-queue shard that API failed with
// "The snapshot state for '…test.ts' is not found", although each call was awaited inside its own
// test; a plain read has no snapshot state to lose. A missing golden fails the test, it is never
// created silently. An intended change to the document: regenerate with
//   UPDATE_GOLDEN=1 pnpm -F console exec vitest run tests/lib/billing/factura/<file>.test.ts
// and review the golden file's diff in the same PR.
//
// The calling test file must run in the node environment (`// @vitest-environment node`). Under the
// console's default jsdom environment `import.meta.url` is root-relative, so the golden path resolves
// to /tests/… and every comparison fails with ENOENT; the helper refuses up front instead.

import { readFileSync, writeFileSync } from "node:fs";
import { expect } from "vitest";

/** Asserts `actual` equals golden/<name> byte for byte; with UPDATE_GOLDEN=1 rewrites the file instead. */
export function expectGolden(actual: string, name: string): void {
	if (typeof window !== "undefined") {
		throw new Error("expectGolden needs the node test environment: add `// @vitest-environment node` to the test file");
	}
	const file = new URL(`./golden/${name}`, import.meta.url);
	if (process.env.UPDATE_GOLDEN === "1") {
		writeFileSync(file, actual);
		return;
	}
	expect(actual).toBe(readFileSync(file, "utf8"));
}
