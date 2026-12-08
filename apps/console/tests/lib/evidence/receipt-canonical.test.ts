// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { canonicalReceiptJson } from "@/lib/evidence/receipt-canonical";
import type { VerifyReceiptBody } from "@/types/jsonb.types";
import { describe, expect, it } from "vitest";

/** A receipt body whose report is minimal, so the golden bytes stay readable. */
function body(extra: Partial<VerifyReceiptBody> = {}): VerifyReceiptBody {
	return {
		version: "elench-receipt-1",
		plan_sha256: "abc123",
		tofu_version: "1.9.0",
		provider_versions: { b: "2", a: "1" },
		catalog_version: "c",
		provider: "aws",
		verdict: "pass",
		report: {
			verdict: "pass",
			catalog_version: "c",
			provider: "aws",
			controls: [],
			summary: { pass: 1, fail: 0, warn: 0, not_evaluable: 0 },
		},
		evaluated_at: "2026-12-08T00:00:00Z",
		...extra,
	};
}

describe("canonicalReceiptJson — the requested engine (#9053)", () => {
	it("byte-matches Go's encoding/json for a receipt that records requested and ran engines", () => {
		// Golden produced by `json.Marshal(verify.Receipt{…})` in packages/core/verify for the
		// same values. A drift here breaks the Rekor anchor digest for every receipt that
		// carries the requested engine.
		const golden =
			'{"version":"elench-receipt-1","plan_sha256":"abc123","tofu_version":"1.9.0",' +
			'"tofu_version_requested":"1.11.4","tofu_version_note":"requested 1.11.4, ran 1.9.0",' +
			'"provider_versions":{"a":"1","b":"2"},"catalog_version":"c","provider":"aws","verdict":"pass",' +
			'"report":{"verdict":"pass","catalog_version":"c","provider":"aws","controls":[],' +
			'"summary":{"pass":1,"fail":0,"warn":0,"not_evaluable":0}},"evaluated_at":"2026-12-08T00:00:00Z"}';
		const got = canonicalReceiptJson(
			body({ tofu_version_requested: "1.11.4", tofu_version_note: "requested 1.11.4, ran 1.9.0" }),
		);
		expect(got).toBe(golden);
	});

	it("omits both fields when the receipt records no request, keeping older receipts' bytes", () => {
		const got = canonicalReceiptJson(body());
		expect(got).not.toContain("tofu_version_requested");
		expect(got).not.toContain("tofu_version_note");
	});
});
