// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { OpenApiOperation } from "@/lib/openapi/operation-kit";

/**
 * The `/api/cli/group-mapping` operations: IdP group mappings.
 *
 * Empty on purpose (EDN-P0, #8649): `lib/openapi/operations.ts` spreads this list into
 * `OPERATIONS`, so EDN-P-group-mapping (#8658) adds its operations here and never edits the shared
 * table. The routes call the same server-side code as the console's `sso-group-mapping` actions;
 * there is no second implementation.
 */
export const GROUP_MAPPING_OPERATIONS: readonly OpenApiOperation[] = [];
