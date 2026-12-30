// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The demo seed's finished scan: what its stored proposal holds is what the create page shows on a
// box, so it is read here rather than by eye.

import { describe, expect, it } from "vitest";
import { checkoutProposal } from "@/lib/seed/create-project";

const PROPOSAL = "6f1c2a40-0000-4000-8000-000000000001";
const SCAN = "6f1c2a40-0000-4000-8000-000000000002";
const ACCOUNT = "6f1c2a40-0000-4000-8000-000000000003";

describe("checkoutProposal", () => {
	const p = checkoutProposal({ proposalId: PROPOSAL, scanJobId: SCAN, placementIdentity: ACCOUNT, scannedAt: new Date(0) });

	it("cites only evidence the digest holds, each on its line", () => {
		expect(p.evidence.map((e) => [e.path, e.line])).toEqual([
			[".env.example", 2],
			[".env.example", 3],
			["Dockerfile", 1],
		]);
		expect(p.evidence.every((e) => e.verified)).toBe(true);
	});

	it("is one scan's proposal, placed on the account in eu-west-1", () => {
		expect(p.sources.map((s) => s.scan_job_id)).toEqual([SCAN]);
		expect(p.changeset.placement).toEqual({ identity_id: ACCOUNT, provider: "aws", region: "eu-west-1" });
	});

	it("proposes the database and the cache the code needs, with the cluster they run beside", () => {
		const kinds = p.changeset.changes.map((c) => c.component_type);
		expect(kinds).toEqual(expect.arrayContaining(["network", "cluster", "database", "cache", "service"]));
	});
});
