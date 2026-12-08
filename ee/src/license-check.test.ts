// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// EDN-E4 (#6939): checking a license pasted into the console. Every license here is signed with a
// throwaway key generated in this file and checked against that key alone, so no built-in key is
// involved. Expected values are written out by hand.

import { importSPKI } from "jose";
import { describe, expect, it, vi } from "vitest";
import { checkLicenseToken, type LicenseCheckDeps } from "./license-check";
import { generateLicenseKeypair, issueLicense } from "./license-issue";

/** A fixed clock: 2027-01-15T08:00:00Z. */
const NOW_SECONDS = 1_800_000_000;
const NOW = new Date(NOW_SECONDS * 1000);
const DAY = 86_400;

const trusted = generateLicenseKeypair();
const stranger = generateLicenseKeypair();

/** The trusted key, imported as the verifier expects it. */
async function trustedKey() {
	return importSPKI(Buffer.from(trusted.publicKeyB64, "base64").toString("utf8"), "EdDSA", { extractable: false });
}

/** Issues a license with `privateKeyB64`, ending `expiresInDays` from the fixed clock. */
function issue(privateKeyB64: string, expiresInDays: number) {
	return issueLicense({
		privateKeyB64,
		subject: "Example GmbH",
		tier: "enterprise",
		expiresInDays,
		nowSeconds: NOW_SECONDS,
	});
}

/** The deps every case starts from: the trusted key, no installed license, a log spy. */
function deps(overrides: Partial<LicenseCheckDeps> = {}): LicenseCheckDeps & { log: ReturnType<typeof vi.fn> } {
	const log = vi.fn();
	return {
		now: NOW,
		installedToken: undefined,
		capabilitiesOf: () => ["teams", "sso"],
		keys: async () => [await trustedKey()],
		...overrides,
		log,
	};
}

describe("checkLicenseToken", () => {
	it("text that is not shaped like a license is not-a-license, without verifying anything", async () => {
		const d = deps();
		expect(await checkLicenseToken("hello, this is my license", d)).toEqual({ outcome: "not-a-license" });
		expect(d.log).not.toHaveBeenCalled();
	});

	it("a license signed by another key is unusable, and the cause goes to the log only", async () => {
		const d = deps();
		const answer = await checkLicenseToken(await issue(stranger.privateKeyB64, 365), d);
		expect(answer).toEqual({ outcome: "unusable" });
		expect(JSON.stringify(answer)).not.toMatch(/signature|key/i);
		expect(d.log).toHaveBeenCalledTimes(1);
	});

	it("a build with no trusted key cannot use any license", async () => {
		expect(await checkLicenseToken(await issue(trusted.privateKeyB64, 365), deps({ keys: async () => [] }))).toEqual({
			outcome: "unusable",
		});
	});

	it("a valid license: its state now, its claims, what it would grant, and that it is not installed", async () => {
		expect(await checkLicenseToken(await issue(trusted.privateKeyB64, 365), deps())).toEqual({
			outcome: "verified",
			installed: false,
			license: {
				state: "active",
				subject: "Example GmbH",
				tier: "enterprise",
				expiresAt: new Date((NOW_SECONDS + 365 * DAY) * 1000).toISOString(),
				graceEndsAt: new Date((NOW_SECONDS + 395 * DAY) * 1000).toISOString(),
			},
			capabilities: ["teams", "sso"],
		});
	});

	it("the license the instance runs is installed, matched after trimming", async () => {
		const token = await issue(trusted.privateKeyB64, 365);
		const answer = await checkLicenseToken(`  ${token}\n`, deps({ installedToken: `${token}\n` }));
		expect(answer.outcome === "verified" && answer.installed).toBe(true);
	});
});
