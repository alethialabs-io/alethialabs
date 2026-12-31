// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who changed a drifted resource, as far as its cloud records it (Alerts beta addition, ruled
// 2026-12-29: "a drift alert says who made the change and when, as far as the cloud records it").
//
// What the console can say today, from what a drift scan already stores (the resources' types):
//   - every changed resource is a Hetzner one → Hetzner keeps no record of who changes a resource, so
//     the alert says that, rather than guessing or leaving the question open;
//   - anything else → nothing yet. AWS records the IAM user in CloudTrail, but reading it needs the
//     runner (which holds the cloud credentials) to look the change up and report it with the scan.
//     Until a scan carries that, the alert says nothing about an author — it never invents one.
//
// The cloud is read from each resource's type prefix (`hcloud_firewall`), the provider's own name,
// so a mixed design is never called a Hetzner one. Client-safe: no React, no server imports.

import type { DriftDetail } from "@/types/jsonb.types";

/** What the alert says about who made a drift: that the cloud records no author, or nothing. */
export type DriftAuthorNote = { kind: "not-recorded"; cloud: "hetzner" } | null;

/** The OpenTofu provider prefix of Hetzner Cloud's resource types. */
const HETZNER_PREFIX = "hcloud_";

/** What to say about the author of the changes `details` lists. */
export function driftAuthorNote(details: readonly Pick<DriftDetail, "type">[]): DriftAuthorNote {
	if (details.length === 0) return null;
	return details.every((d) => d.type.startsWith(HETZNER_PREFIX)) ? { kind: "not-recorded", cloud: "hetzner" } : null;
}
