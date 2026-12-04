// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { OpenApiOperation } from "@/lib/openapi/operation-kit";

/**
 * The `/api/cli/sso-policy` operations: the enforced SSO policy.
 *
 * Empty on purpose (EDN-P0, #8649): `lib/openapi/operations.ts` spreads this list into
 * `OPERATIONS`, so EDN-P-sso-policy (#8657) adds its operations here and never edits the shared
 * table. The routes call the same server-side code as the console's `sso-enforcement` actions;
 * there is no second implementation.
 */
export const SSO_POLICY_OPERATIONS: readonly OpenApiOperation[] = [];
