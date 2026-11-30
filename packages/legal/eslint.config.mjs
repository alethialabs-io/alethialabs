// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { config } from "@repo/eslint-config/base";

/** @type {import("eslint").Linter.Config} */
export default [
	...config,
	{
		// The sealed legal pages are hash-pinned (LEGAL_DOCUMENTS[].contentHash): their bytes cannot
		// change without a version bump that asks every user to re-accept. cookies.tsx carries an unused
		// CONSENT_LABELS import from when it was sealed, so this one rule is off for those files only.
		// Remove the override when that page is next re-sealed with the import dropped.
		files: ["src/pages/*.tsx"],
		rules: { "@typescript-eslint/no-unused-vars": "off" },
	},
];
