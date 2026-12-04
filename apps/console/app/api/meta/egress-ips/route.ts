// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { readEgressIps } from "@/lib/validations/audit-stream";

// Reads the instance's environment at request time.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `GET /api/meta/egress-ips` — the addresses audit-stream deliveries leave from (editions identity
 * spec §7.1), as stable JSON for a firewall allowlist. Public: it names no organization and carries
 * nothing a customer's receiver does not already see.
 *
 * `{ "schema_version": 1, "published": true, "addresses": ["…"] }` on the hosted service once a set is
 * published; `published: false` with no addresses on a self-managed instance (deliveries leave from
 * its own network) and while no set is published.
 */
export function GET(): Response {
	return Response.json(readEgressIps(), {
		headers: { "cache-control": "public, max-age=300" },
	});
}
