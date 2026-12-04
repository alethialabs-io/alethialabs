// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { OpenApiOperation } from "@/lib/openapi/operation-kit";

/**
 * The `/api/cli/sign-in-policy` operations: the sign-in, second-factor and session policy.
 *
 * Empty on purpose (EDN-P0, #8649): `lib/openapi/operations.ts` spreads this list into
 * `OPERATIONS`, so EDN-P-sign-in-policy (#8661) adds its operations here and never edits the shared
 * table. The routes call the same server-side code as the console's `sign-in-policy` actions; there
 * is no second implementation.
 */
export const SIGN_IN_POLICY_OPERATIONS: readonly OpenApiOperation[] = [];
