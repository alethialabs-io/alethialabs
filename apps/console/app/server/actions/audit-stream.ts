"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Audit-log streaming destination WRITES (EDN-E8). The reads are `lib/rpc/procedures/audit-stream.ts`,
// served over GET.
//
// Every mutation is a `defineAction` returning `ActionResult<T>`, gated on `member:manage_members`
// (the identity settings' permission) here, and performed through the one write path,
// lib/audit-stream/destinations.ts, which decides the `auditStream` entitlement, the three-destination
// limit, the address check and the sealing of the secret. No action returns a secret.

import type { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import type { ActionResult } from "@/lib/actions/result";
import {
	type AuditStreamDestinationView,
	createAuditStreamDestinationAs,
	deleteAuditStreamDestinationAs,
	revalidateAuditStreamDestinationAs,
	setAuditStreamDestinationEnabledAs,
	updateAuditStreamDestinationAs,
} from "@/lib/audit-stream/destinations";
import { authorizeQuiet } from "@/lib/authz/guard";
import type { Actor } from "@/lib/authz/types";
import {
	auditStreamIdInput,
	createAuditStreamInput,
	setAuditStreamEnabledInput,
	updateAuditStreamInput,
} from "@/lib/validations/audit-stream";

/** The PDP check every destination write makes first. */
function requireManager(): Promise<Actor> {
	return authorizeQuiet("manage_members", { type: "member" });
}

/** Creates a destination. Its secret is sealed and never returned. */
export async function createAuditStreamDestination(
	raw: z.input<typeof createAuditStreamInput>,
): Promise<ActionResult<AuditStreamDestinationView>> {
	return defineAction({
		input: createAuditStreamInput,
		run: async ({ input }) => createAuditStreamDestinationAs(await requireManager(), input),
	})(raw);
}

/** Edits a destination; the edit re-validates it, so a failing or invalid one becomes active. */
export async function updateAuditStreamDestination(
	raw: z.input<typeof updateAuditStreamInput>,
): Promise<ActionResult<AuditStreamDestinationView>> {
	return defineAction({
		input: updateAuditStreamInput,
		run: async ({ input }) => updateAuditStreamDestinationAs(await requireManager(), input),
	})(raw);
}

/** Re-validates a destination without changing it, once its receiving end is fixed. */
export async function revalidateAuditStreamDestination(
	raw: z.input<typeof auditStreamIdInput>,
): Promise<ActionResult<AuditStreamDestinationView>> {
	return defineAction({
		input: auditStreamIdInput,
		run: async ({ input }) => revalidateAuditStreamDestinationAs(await requireManager(), input.id),
	})(raw);
}

/** Pauses or resumes a destination. */
export async function setAuditStreamDestinationEnabled(
	raw: z.input<typeof setAuditStreamEnabledInput>,
): Promise<ActionResult<AuditStreamDestinationView>> {
	return defineAction({
		input: setAuditStreamEnabledInput,
		run: async ({ input }) => setAuditStreamDestinationEnabledAs(await requireManager(), input),
	})(raw);
}

/** Deletes a destination and its sealed secret. */
export async function deleteAuditStreamDestination(
	raw: z.input<typeof auditStreamIdInput>,
): Promise<ActionResult<{ id: string }>> {
	return defineAction({
		input: auditStreamIdInput,
		run: async ({ input }) => deleteAuditStreamDestinationAs(await requireManager(), input.id),
	})(raw);
}
