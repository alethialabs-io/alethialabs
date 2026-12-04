// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// EDN-S4 adds `@better-auth/passkey` to the console for the passkey client the second-factor unit
// (EDN-E9) mounts in the browser auth client. This pins what that unit builds on: the package
// resolves from the console (pinned to 1.7.29 in package.json, the `ee/` server plugin's version),
// and its client plugin is the one the server plugin pairs with by id.

import { passkeyClient } from "@better-auth/passkey/client";
import { describe, expect, it } from "vitest";

describe("the passkey client dependency", () => {
	it("is the passkey plugin's client, by id", () => {
		expect(passkeyClient().id).toBe("passkey");
	});
});
