// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who made a drift, as far as the cloud records it (lib/alerts/drift-author.ts): Hetzner records no
// author, so a drift made only of Hetzner resources says so; anything else says nothing yet.

import { describe, expect, it } from "vitest";
import { driftAuthorNote } from "@/lib/alerts/drift-author";

describe("the author of a drift", () => {
	it("says Hetzner records no author when every changed resource is a Hetzner one", () => {
		expect(driftAuthorNote([{ type: "hcloud_firewall" }, { type: "hcloud_network_subnet" }])).toEqual({ kind: "not-recorded", cloud: "hetzner" });
	});

	it("says nothing for a mixed or another cloud's drift, and for a scan that listed nothing", () => {
		expect(driftAuthorNote([{ type: "hcloud_firewall" }, { type: "aws_security_group" }])).toBeNull();
		expect(driftAuthorNote([{ type: "aws_s3_bucket" }])).toBeNull();
		expect(driftAuthorNote([])).toBeNull();
	});
});
