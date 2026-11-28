// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal: set or clear an organization's TEST-ORGANIZATION flag (#7985). This route is
// the ONLY way the flag is written: the console switcher can switch a flagged organization, never
// flag one. Setting is refused (409) while the organization has a live paid subscription at any
// provider. Clearing first puts the organization back on Hobby with AI Free and no phantom usage, in
// the same transaction (lib/test-org/operations.ts `setTestOrgFlag`). Every set and clear is
// written to platform_audit with the verified staff email.
// The gate is in ./shared.ts.

import { NextResponse } from "next/server";
import { z } from "zod";
import { setTestOrgFlag } from "@/lib/test-org/operations";
import { actingOperator, namesOneOrg, ONE_ORG, operationRefusal, orgRefFields, resolveOrg } from "./shared";

const body = z
	.object({
		...orgRefFields,
		/** true sets the flag, false clears it. */
		isTestOrg: z.boolean(),
	})
	.refine(namesOneOrg, ONE_ORG);

/** Sets or clears the flag; answers `{ ok, orgId, isTestOrg }`. */
export async function POST(req: Request): Promise<NextResponse> {
	const operator = await actingOperator(req);
	if (operator.refused) return operator.refused;

	const parsed = body.safeParse(await req.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json({ error: "invalid request body" }, { status: 400 });
	}
	const org = await resolveOrg(parsed.data);
	if (org.refused) return org.refused;

	try {
		await setTestOrgFlag(org.orgId, parsed.data.isTestOrg, {
			email: operator.email,
			reason: parsed.data.reason,
		});
		return NextResponse.json({ ok: true, orgId: org.orgId, isTestOrg: parsed.data.isTestOrg });
	} catch (err) {
		return operationRefusal(err);
	}
}
