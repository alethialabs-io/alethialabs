"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The staff-only test-organization switcher (#7985): put the organization the staff member is
// looking at on a plan, an AI tier and a usage preset.
//
// THREE THINGS MUST HOLD, and each is checked here rather than trusted from the toolbar having
// rendered: the caller is platform staff (a verified cookie session on PLATFORM_ADMIN_EMAILS,
// lib/test-org/staff.ts); the organization is the one the ADDRESS names and the caller is a member
// of it (currentActor), never a client-supplied id; and it is flagged as a test organization —
// which `switchTestOrg` refuses otherwise. This action cannot set or clear the flag; only the
// internal platform route can.
//
// A non-staff caller is answered with the same `forbidden` a member gets for any other refusal,
// so the action does not announce that a staff surface exists.

import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { currentActor } from "@/lib/authz/guard";
import { ForbiddenError } from "@/lib/authz/types";
import { TEST_ORG_USAGE_PRESETS } from "@/lib/db/schema/test-org";
import { ProvisionError } from "@/lib/platform/provision";
import { type TestOrgSwitchResult, switchTestOrg, TestOrgRefusal } from "@/lib/test-org/operations";
import { AI_TIER_IDS, PLAN_IDS } from "@/lib/test-org/options";
import { sessionPlatformStaff } from "@/lib/test-org/staff";
import { sentence } from "@/i18n/sentences";

const switchInput = z.object({
	plan: z.enum(PLAN_IDS),
	aiTier: z.enum(AI_TIER_IDS),
	usage: z.enum(TEST_ORG_USAGE_PRESETS),
});

/** Switches the active test organization's plan, AI tier and usage preset. Staff only. */
export async function switchTestOrgPlan(
	raw: z.input<typeof switchInput>,
): Promise<ActionResult<TestOrgSwitchResult>> {
	return defineAction({
		input: switchInput,
		run: async ({ input }) => {
			const staff = await sessionPlatformStaff();
			if (!staff) throw new ForbiddenError("edit", { type: "org" }, "platform staff only");
			const actor = await currentActor();
			// The personal scope is not an organization and is never a test organization.
			if (actor.orgId === actor.userId) {
				throw new ActionRefusal("not-found", sentence("notTestOrganization"));
			}
			try {
				return await switchTestOrg(actor.orgId, input, {
					email: staff.email,
					reason: `Staff switcher: ${input.plan}, ${input.aiTier}, usage ${input.usage}`,
				});
			} catch (err) {
				if (err instanceof TestOrgRefusal || err instanceof ProvisionError) {
					throw new ActionRefusal("conflict", err.message);
				}
				throw err;
			}
		},
	})(raw);
}
