// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Release emails are Alethia's own announcements: only the hosted service offers the switch, and only
// once both Resend settings are present (lib/release-emails/config.ts).

import { afterEach, describe, expect, it, vi } from "vitest";
import { releaseEmailsConfig } from "@/lib/release-emails/config";

const FULL = { RESEND_RELEASES_API_KEY: "re_test", RESEND_RELEASES_SEGMENT_ID: "seg_releases" };

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("releaseEmailsConfig", () => {
	it("is off on a self-managed instance, whatever is set", () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "self-managed");
		expect(releaseEmailsConfig(FULL)).toBeNull();
	});

	it("is on for the hosted service with both settings", () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		expect(releaseEmailsConfig(FULL)).toEqual({ apiKey: "re_test", segmentId: "seg_releases" });
	});

	it("is off for the hosted service while either setting is missing or blank", () => {
		vi.stubEnv("ALETHIA_DEPLOYMENT_MODE", "hosted");
		expect(releaseEmailsConfig({ ...FULL, RESEND_RELEASES_API_KEY: "" })).toBeNull();
		expect(releaseEmailsConfig({ ...FULL, RESEND_RELEASES_SEGMENT_ID: "  " })).toBeNull();
	});
});
