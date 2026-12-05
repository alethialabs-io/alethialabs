// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { updateGroupMappingSettings } from "@/app/server/actions/sso-group-mapping";
import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { cliJson } from "@/lib/cli/respond";
import { readGroupMappingBootstrap } from "@/lib/rpc/procedures/sso-group-mapping";
import {
	cliGroupMappingSettingsResponse,
	cliGroupMappingSettingsUpdatedResponse,
	groupMappingSettingsBody,
	reconcileWireOf,
	settingsWireOf,
} from "@/lib/validations/cli-contract";
import { invalidBody, refusalResponse, thrownResponse } from "./group-mapping-wire";
import { withCliIdempotency } from "@/lib/cli/idempotency";

/**
 * `alethia sso groups settings`: the organization's group source and claim, whether its plan includes
 * group mapping, whether the caller may change it, and the SSO providers claim groups belong to. The
 * console page's own read (`readGroupMappingBootstrap`), gated on `member:view`.
 */
export async function GET(req: Request) {
	const auth = await authorizeCli(req, "view", { type: "member" });
	if ("error" in auth) return auth.error;
	try {
		const settings = await runWithActor(auth.actor, () => readGroupMappingBootstrap());
		return cliJson(cliGroupMappingSettingsResponse, { settings: settingsWireOf(settings) });
	} catch (err: unknown) {
		return thrownResponse(err, "settings");
	}
}

/**
 * `alethia sso groups settings set`: the organization's group source and claim, through the console's
 * own write (`updateGroupMappingSettings`): `member:manage_members`, the `groupMapping` entitlement,
 * and the claim's own rules. For a SAML provider the claim is written into its attribute mapping;
 * every active member is then reconciled.
 */
async function handlePut(req: Request) {
	const auth = await authorizeCli(req, "manage_members", { type: "member" });
	if ("error" in auth) return auth.error;
	const parsed = groupMappingSettingsBody.safeParse(await req.json().catch(() => null));
	if (!parsed.success) return invalidBody(parsed.error);
	try {
		return await runWithActor(auth.actor, async () => {
			const result = await updateGroupMappingSettings({
				groupSource: parsed.data.group_source,
				groupClaim: parsed.data.group_claim,
			});
			if (!result.ok) return refusalResponse(result.error);
			const settings = await readGroupMappingBootstrap();
			return cliJson(cliGroupMappingSettingsUpdatedResponse, {
				settings: settingsWireOf(settings),
				saml_providers_updated: result.data.samlProvidersUpdated,
				reconciled: reconcileWireOf(result.data.reconciled),
			});
		});
	} catch (err: unknown) {
		return thrownResponse(err, "settings");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const PUT = withCliIdempotency(handlePut);
