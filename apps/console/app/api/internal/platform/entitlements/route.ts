// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal: one organization's entitlements ledger, every grant (revoked and ended ones
// included), newest first. Gate and authority: ./shared.ts. The logic is lib/entitlements/staff.ts.

import { NextResponse } from "next/server";
import { z } from "zod";
import { listOrgGrants } from "@/lib/entitlements/staff";
import { fresh, ledgerStaffCaller } from "./shared";

export const dynamic = "force-dynamic";

const query = z.object({ organizationId: z.uuid() });

/** Lists the organization's grants. Query: `organizationId`. Answers `{ grants }`, or 400. */
export async function GET(req: Request): Promise<NextResponse> {
	const caller = await ledgerStaffCaller(req);
	if (caller.refused) return caller.refused;
	const parsed = query.safeParse({ organizationId: new URL(req.url).searchParams.get("organizationId") });
	if (!parsed.success) return NextResponse.json({ error: "Not an organization id." }, { status: 400 });
	return fresh({ grants: await listOrgGrants(parsed.data.organizationId) });
}
