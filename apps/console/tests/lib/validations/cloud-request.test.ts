// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Request a cloud" (the Connectors picker's footer, 2026-12-26): a request names one of the clouds
// the picker offers to ask for, or says in words which one — never neither, and never a cloud that
// is not on the list.

import { describe, expect, it, vi } from "vitest";

// The view module imports the server action it sends through; nothing here sends.
vi.mock("@/app/server/actions/feedback", () => ({ requestCloud: vi.fn() }));

import { REQUESTABLE_CLOUDS, REQUESTABLE_CLOUD_NAMES, cloudRequestSchema } from "@/lib/validations/feedback";
import { requestableCloudFor } from "@/components/connectors/request-cloud";

describe("cloudRequestSchema", () => {
	it("takes a listed cloud with no note, and a note with no cloud", () => {
		expect(cloudRequestSchema.safeParse({ cloud: "ovhcloud", note: "" }).success).toBe(true);
		expect(cloudRequestSchema.safeParse({ cloud: null, note: "Exoscale, for a Swiss customer" }).success).toBe(true);
	});

	it("refuses neither, on the note field", () => {
		const out = cloudRequestSchema.safeParse({ cloud: null, note: "   " });
		expect(out.success).toBe(false);
		expect(out.error?.issues[0]?.path).toEqual(["note"]);
	});

	it("refuses a cloud that is not on the list, and a note over 500 characters", () => {
		expect(cloudRequestSchema.safeParse({ cloud: "aws", note: "" }).success).toBe(false);
		expect(cloudRequestSchema.safeParse({ cloud: "civo", note: "x".repeat(501) }).success).toBe(false);
	});

	it("names every requestable cloud", () => {
		for (const cloud of REQUESTABLE_CLOUDS) expect(REQUESTABLE_CLOUD_NAMES[cloud]).toBeTruthy();
	});
});

describe("requestableCloudFor — a search that names a requestable cloud", () => {
	it("finds the cloud a search names, by its name or a prefix of it, case aside", () => {
		expect(requestableCloudFor("OVH")).toBe("ovhcloud");
		expect(requestableCloudFor("civo")).toBe("civo");
	});

	it("is null for a search that names none", () => {
		expect(requestableCloudFor("")).toBeNull();
		expect(requestableCloudFor("datadog")).toBeNull();
	});
});
