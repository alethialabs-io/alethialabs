// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal: put a flagged TEST organization on a plan, an AI tier and a usage preset
// (#7985) — what the staff-only console switcher does, for an operator script (the seed,
// apps/console/scripts/seed-test-orgs.mjs). Refused (409) when the organization is not flagged or
// has a live paid subscription. Written to platform_audit with the verified staff email. The gate
// is in ../shared.ts; the write is lib/test-org/operations.ts `switchTestOrg`.

import { NextResponse } from "next/server";
import { z } from "zod";
import { AI_TIER_IDS } from "@/lib/test-org/options";
import { switchTestOrg } from "@/lib/test-org/operations";
import { acceptLegacyProId } from "@/lib/billing/legacy-plan-id";
import { billingPlan } from "@/lib/db/schema/enums";
import { TEST_ORG_USAGE_PRESETS } from "@/lib/db/schema/test-org";
import { actingOperator, namesOneOrg, ONE_ORG, operationRefusal, orgRefFields, resolveOrg } from "../shared";

const body = z
	.object({
		...orgRefFields,
		// The pre-#7989 `team` reads as `pro` for one release (lib/billing/legacy-plan-id.ts).
		plan: z.preprocess(acceptLegacyProId, z.enum(billingPlan.enumValues)),
		aiTier: z.enum(AI_TIER_IDS),
		usage: z.enum(TEST_ORG_USAGE_PRESETS),
	})
	.refine(namesOneOrg, ONE_ORG);

/** Switches the organization; answers what was written. */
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
		const result = await switchTestOrg(
			org.orgId,
			{ plan: parsed.data.plan, aiTier: parsed.data.aiTier, usage: parsed.data.usage },
			{ email: operator.email, reason: parsed.data.reason },
		);
		return NextResponse.json({ ok: true, orgId: org.orgId, ...result });
	} catch (err) {
		return operationRefusal(err);
	}
}
