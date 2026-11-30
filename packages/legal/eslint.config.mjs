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
		files: [
			"src/pages/consumer-rights.tsx",
			"src/pages/cookies.tsx",
			"src/pages/imprint.tsx",
			"src/pages/privacy.tsx",
			"src/pages/terms.tsx",
		],
		rules: { "@typescript-eslint/no-unused-vars": "off" },
	},
	{
		// The source offer names the commit the RENDERING site was deployed from. Those variables are
		// set by that site's deploy, not by any task of this package, so turbo cannot declare them here.
		files: ["src/pages/source-offer.tsx"],
		rules: { "turbo/no-undeclared-env-vars": "off" },
	},
];
