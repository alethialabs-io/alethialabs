// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Where a prepared Evidence export lives (lib/storage/evidence-export.ts): the token says which format
// it is, the object key is rebuilt from the session's org and user plus the token's base, and a token
// prepared before the formats existed (a bare bundle token) still resolves to its .zip.

import { describe, expect, it } from "vitest";
import { exportFileName, exportObjectKey, newExportToken, parseExportToken } from "@/lib/storage/evidence-export";

const UUID = "00000000-0000-4000-8000-000000000002";
const EXPIRES = new Date("2026-12-31T12:00:00.000Z");

describe("evidence export tokens", () => {
	it("marks a PDF or a CSV in the token and leaves a bundle's token bare", () => {
		expect(newExportToken(EXPIRES, UUID)).toBe(`1798718400-${UUID}`);
		expect(newExportToken(EXPIRES, UUID, "bundle")).toBe(`1798718400-${UUID}`);
		expect(newExportToken(EXPIRES, UUID, "pdf")).toBe(`1798718400-${UUID}.pdf`);
		expect(newExportToken(EXPIRES, UUID, "csv")).toBe(`1798718400-${UUID}.csv`);
	});

	it("reads the format and expiry back, and refuses anything else", () => {
		expect(parseExportToken(`1798718400-${UUID}.pdf`)).toEqual({ expiry: EXPIRES.getTime(), base: `1798718400-${UUID}`, format: "pdf" });
		expect(parseExportToken(`1798718400-${UUID}`)?.format).toBe("bundle");
		expect(parseExportToken(`1798718400-${UUID}.zip`)).toBeNull();
		expect(parseExportToken(`1798718400-${UUID}.pdf/../x`)).toBeNull();
		expect(parseExportToken("../../other-org/user/1798718400")).toBeNull();
	});

	it("keys each format under the session's org and user, with its own extension", () => {
		expect(exportObjectKey("org", "user", `1798718400-${UUID}`)).toBe(`org/user/1798718400-${UUID}.zip`);
		expect(exportObjectKey("org", "user", `1798718400-${UUID}.pdf`)).toBe(`org/user/1798718400-${UUID}.pdf`);
		expect(exportObjectKey("org", "user", `1798718400-${UUID}.csv`)).toBe(`org/user/1798718400-${UUID}.csv`);
	});

	it("names the download by format and day", () => {
		expect(exportFileName("pdf", "2026-12-30")).toBe("alethia-evidence-summary-2026-12-30.pdf");
		expect(exportFileName("csv", "2026-12-30")).toBe("alethia-evidence-checks-2026-12-30.csv");
		expect(exportFileName("bundle", "2026-12-30")).toBe("alethia-evidence-2026-12-30.zip");
	});
});
