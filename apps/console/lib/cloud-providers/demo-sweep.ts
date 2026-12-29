// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The cloud-account sweeps (lib/cloud-providers/sweep.ts, reverify-sweep.ts) re-probe every account
// whose last test is older than their TTL. The demo seed (scripts/seed-demo.ts) writes accounts whose
// credentials are not real, so a probe would mark each one failed within minutes and the demo would
// show a broken Connectors page. On a sandbox env only, the sweeps leave alone the accounts of a
// demo-marked organization, which lets the seed record honest, past test times.
//
// It needs BOTH conditions, as packages/email's sandbox carve-out does: ALETHIA_SANDBOX=1, which only
// the harness's env script writes and no deploy path sets, AND a process that is not a production
// build. A real deployment satisfies neither, so every account there is swept as before, demo-marked
// or not.

import { sql } from "drizzle-orm";
import { cloudIdentities, organization } from "@/lib/db/schema";

/** Whether this process is a sandbox env, where the sweeps skip demo-seeded accounts. */
export function sweepsSkipDemoAccounts(env: { ALETHIA_SANDBOX?: string; NODE_ENV?: string } = process.env): boolean {
	return env.ALETHIA_SANDBOX === "1" && env.NODE_ENV !== "production";
}

/**
 * The sweep predicate that leaves out accounts of a demo-marked organization on a sandbox env, or
 * undefined (no extra condition) anywhere else.
 */
export function notDemoAccount(skip: boolean = sweepsSkipDemoAccounts()) {
	if (!skip) return undefined;
	return sql`not exists (select 1 from ${organization} where ${organization.id} = ${cloudIdentities.org_id} and coalesce(${organization.metadata}, '') like '%"demo":true%')`;
}
