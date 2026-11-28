// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the per-activation platform routes (#8081) share: the id parameter and the refusal statuses.

import { z } from "zod";

/** The route's path parameter. */
export const activationIdParam = z.uuid();

/** A resend, revoke or extension refusal → HTTP status. */
export const ACT_REFUSAL_STATUS = {
	not_found: 404,
	already_used: 409,
	revoked: 409,
	not_a_running_pilot: 409,
	pilot_too_long: 409,
	plan_moved: 409,
} as const;
