// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { runWithActor } from "@/lib/authz/actor-context";
import { authorizeCli } from "@/lib/authz/guard";
import { deploymentMode } from "@/lib/billing/config";
import { cliJson } from "@/lib/cli/respond";
import { readLicensePage } from "@/lib/license/read";
import { cliLicenseStatusResponse, licenseStatusWireOf } from "@/lib/validations/cli-contract";
import { notOnHosted, thrownResponse } from "./license-wire";

export const dynamic = "force-dynamic";

/**
 * `alethia license status` (#8937): the instance license's status, tier, expiry and what it unlocks,
 * read by the License page's own reader (`readLicensePage`) as the token's caller. Any member may
 * read it (`org:view`); who it is licensed to is carried only for a caller holding `license:manage`
 * at instance scope, exactly as the page draws it. The hosted service has no license: 404.
 */
export async function GET(req: Request) {
	if (deploymentMode() === "hosted") return notOnHosted();
	const auth = await authorizeCli(req, "view", { type: "org" });
	if ("error" in auth) return auth.error;
	try {
		const read = await runWithActor(auth.actor, () => readLicensePage());
		return cliJson(cliLicenseStatusResponse, { license: licenseStatusWireOf(read) });
	} catch (err: unknown) {
		return thrownResponse(err, "status");
	}
}
