// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { authorizeCli } from "@/lib/authz/guard";
import { deploymentMode } from "@/lib/billing/config";
import { withCliIdempotency } from "@/lib/cli/idempotency";
import { cliJson } from "@/lib/cli/respond";
import { getInstanceEdition } from "@/lib/edition/instance-edition";
import { checkPastedLicense } from "@/lib/license/check";
import { licenseManagementFor } from "@/lib/license/manage";
import type { LicenseCheckResult } from "@/lib/license/types";
import { cliLicenseCheckResponse, licenseCheckBody, licenseCheckWireOf } from "@/lib/validations/cli-contract";
import { cannotManage, notOnHosted, thrownResponse } from "../license-wire";

export const dynamic = "force-dynamic";
// The enterprise module verifies with node:crypto.
export const runtime = "nodejs";

/** The answer for text that is empty or too long: it is not a license, and is never checked. */
const NOT_A_LICENSE: LicenseCheckResult = { kind: "not-a-license" };

/**
 * `alethia license check` (#8937): verifies a license on this instance and answers what installing it
 * would do, through the same check the console's Check a license runs (`checkPastedLicense`). A read:
 * it stores nothing, writes no environment and sends nothing to Alethia Labs, so it has no
 * destructive-actions entry. It is still a POST, so it is exported through withCliIdempotency like
 * every mutating CLI route (a replayed key answers the first result).
 *
 * The gate is the console route's: the caller must hold `license:manage` at instance scope
 * (`licenseManagementFor`), as a person — a device login, never a service token. Every refusal of the
 * license itself is one answer, `unusable`; its reason stays in the instance log. Text that is empty
 * or too long is answered `not-a-license`, not as a bad request. The hosted service has no license: 404.
 */
async function handlePost(req: Request) {
	if (deploymentMode() === "hosted") return notOnHosted();
	const auth = await authorizeCli(req, "view", { type: "org" });
	if ("error" in auth) return auth.error;
	try {
		if (auth.actor.credential !== "session" || !(await licenseManagementFor(auth.actor)).canManage) return cannotManage();
		const parsed = licenseCheckBody.safeParse(await req.json().catch(() => null));
		const result = parsed.success
			? await checkPastedLicense(parsed.data.license, await getInstanceEdition())
			: NOT_A_LICENSE;
		return cliJson(cliLicenseCheckResponse, { result: licenseCheckWireOf(result) });
	} catch (err: unknown) {
		return thrownResponse(err, "check");
	}
}

// Exported through withCliIdempotency, so an `Idempotency-Key` on these requests is honoured
// (lib/cli/idempotency.ts).
export const POST = withCliIdempotency(handlePost);
