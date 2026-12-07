// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { forbidden, type OpenApiOperation, type OperationResponse, ok, serverError } from "@/lib/openapi/operation-kit";
import { cliLicenseCheckResponse, cliLicenseStatusResponse, licenseCheckBody } from "@/lib/validations/cli-contract";

/** The 404 both routes answer on the hosted service, which has no instance license. */
const notOnHosted: OperationResponse = {
	status: 404,
	description: "The hosted service has no instance license, so the route does not exist there.",
};

/**
 * The `/api/cli/license` operations: the instance license of a self-managed instance (#8937). The
 * routes call the same server-side code as the console's License page (`readLicensePage`) and Check a
 * license (`checkPastedLicense`, behind `licenseManagementFor`); there is no second implementation.
 * Spread into `OPERATIONS` by lib/openapi/operations.ts.
 */
export const LICENSE_OPERATIONS: readonly OpenApiOperation[] = [
	{
		method: "get",
		path: "/api/cli/license",
		operationId: "getLicenseStatus",
		tag: "Account",
		summary: "Get the instance license",
		description:
			"The license of this self-managed instance, which applies to every organization on it: the build, the license's state, tier and expiry, and the features it unlocks now. Any member may read it (`org:view`). `licensed_to` is carried only to a caller who holds `license:manage` at instance scope (an instance admin, or on an instance with one organization, a role that carries it — owners by default); for anyone else it is `null`.",
		permission: { action: "view", resource: "org" },
		responses: [ok(cliLicenseStatusResponse, "The instance license."), forbidden, notOnHosted, serverError],
	},
	{
		method: "post",
		path: "/api/cli/license/check",
		operationId: "checkLicense",
		tag: "Account",
		summary: "Check a license",
		description:
			"Verifies a license on this instance and answers what installing it would do. It stores nothing, writes no environment and sends nothing to Alethia Labs; installing stays the operator's step (`ALETHIA_LICENSE_KEY`, then a restart). The caller must hold `license:manage` at instance scope, signed in as a person (a service token is refused with 403). Every way a license cannot be used is one answer, `unusable`, and its reason is written to the instance log only. Text that is empty or longer than 16384 characters is answered `not-a-license`.",
		permission: { action: "view", resource: "org" },
		body: licenseCheckBody,
		responses: [ok(cliLicenseCheckResponse, "What installing the license would do."), forbidden, notOnHosted, serverError],
	},
];
