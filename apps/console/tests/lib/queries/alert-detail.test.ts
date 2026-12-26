// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn() }));

import { messageKind } from "@/lib/queries/alert-detail";

describe("an alert's messages", () => {
	it("reads what each message said from the kind its writer put in the dedupe key", () => {
		// lib/alerts/lifecycle.ts writes the resolve; lib/alerts/reminders.ts the reminders.
		expect(messageKind("r1:c1:system.deploy.failed:env:e1:resolved:a1")).toBe("resolved");
		expect(messageKind("r1:c1:system.deploy.failed:env:e1:reminder:1798281340")).toBe("reminder");
		expect(messageKind("r1:c1:system.deploy.failed:env:e1:woke:1798281340")).toBe("reminder");
		expect(messageKind("r1:c1:system.deploy.failed:env:e1")).toBe("opened");
		expect(messageKind(null)).toBe("opened");
	});
});
