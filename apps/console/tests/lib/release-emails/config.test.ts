// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Release emails are Alethia's own announcements: only the hosted service offers the switch, and only
// once the SES contact list and the SES region are set (lib/release-emails/config.ts). The region is
// ALETHIA_SES_REGION and never AWS_REGION, which on the box names another region.

import { afterEach, describe, expect, it, vi } from "vitest";
import { releaseEmailsConfig } from "@/lib/release-emails/config";

const FULL = { ALETHIA_SES_CONTACT_LIST: "alethia", ALETHIA_SES_REGION: "eu-central-1" };

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("releaseEmailsConfig", () => {
	it("is off on a self-managed instance, whatever is set", () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		expect(releaseEmailsConfig(FULL)).toBeNull();
	});

	it("is on for the hosted service with the contact list and the SES region", () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		expect(releaseEmailsConfig(FULL)).toEqual({ contactList: "alethia", region: "eu-central-1" });
		expect(
			releaseEmailsConfig({ ...FULL, ALETHIA_SES_ACCESS_KEY_ID: "AKIAEXAMPLE", ALETHIA_SES_SECRET_ACCESS_KEY: "example" }),
		).toEqual({ contactList: "alethia", region: "eu-central-1", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "example" });
	});

	it("is off while the contact list or the SES region is missing, and never falls back to AWS_REGION", () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		expect(releaseEmailsConfig({ ...FULL, ALETHIA_SES_CONTACT_LIST: " " })).toBeNull();
		expect(releaseEmailsConfig({ ALETHIA_SES_CONTACT_LIST: "alethia", AWS_REGION: "us-east-1" })).toBeNull();
	});
});
