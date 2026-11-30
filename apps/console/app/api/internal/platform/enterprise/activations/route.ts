// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Platform-internal (#8081): Enterprise activations. POST creates a contract or a pilot for one named
// admin contact and sends its link (an outbox row); GET lists them, newest first, keyset-paged. Gate and
// authority: ../shared.ts. The logic is lib/enterprise-plan/activations.ts.

import type { NextResponse } from "next/server";
import { createActivation, createActivationInput, listActivations, listActivationsInput } from "@/lib/enterprise-plan/activations";
import { badRequest, enterpriseStaffCaller, fresh } from "../shared";

export const dynamic = "force-dynamic";

/** Refusal → HTTP status: a missing referent is 404, everything else a conflict with the request. */
const REFUSAL_STATUS = {
	lead_not_found: 404,
	org_not_found: 404,
	source_contract_not_found: 404,
	order_form_not_found: 404,
	org_differs_from_source_contract: 409,
	org_differs_from_pilot: 409,
	term_not_in_future: 400,
	term_out_of_order: 400,
	order_form_not_pdf: 415,
	org_on_enterprise: 409,
} as const;

/**
 * Creates an activation. Body (contract): `{ kind: "contract", contactEmail, contactName?, seats,
 * termStart, termEnd, orderForm: { key, reference, countersignedAt }, leadId?, organizationId?,
 * sourceContractId?, salesOwnerEmail? }`; (pilot): `{ kind: "pilot", contactEmail, contactName?, seats,
 * pilotDays: 14–30, leadId?, organizationId?, salesOwnerEmail? }`. Answers 201 `{ activation }` — never
 * the link, which only the admin contact's email carries — or `{ error }`.
 */
export async function POST(req: Request): Promise<NextResponse> {
	const body: unknown = await req.json().catch(() => null);
	const caller = await enterpriseStaffCaller(req, body, "mutate");
	if (caller.refused) return caller.refused;
	const parsed = createActivationInput.safeParse(body);
	if (!parsed.success) return badRequest(parsed.error.issues, "invalid request body");
	const result = await createActivation(caller.email, parsed.data);
	if (!result.ok) return fresh({ error: result.reason }, REFUSAL_STATUS[result.reason]);
	return fresh({ activation: result.activation }, 201);
}

/**
 * Lists activations. Query: `kind`, `state`, `leadId`, `organizationId`, `queue` (`pro_still_active`:
 * contracts whose org's Pro subscription has not been ended yet), `cursor`, `limit`.
 */
export async function GET(req: Request): Promise<NextResponse> {
	const caller = await enterpriseStaffCaller(req, undefined, "read");
	if (caller.refused) return caller.refused;
	const url = new URL(req.url);
	const q = (k: string) => url.searchParams.get(k) ?? undefined;
	const limit = url.searchParams.get("limit");
	const parsed = listActivationsInput.safeParse({
		kind: q("kind"),
		state: q("state"),
		leadId: q("leadId"),
		organizationId: q("organizationId"),
		queue: q("queue"),
		cursor: q("cursor"),
		limit: limit === null ? undefined : Number(limit),
	});
	if (!parsed.success) return badRequest(parsed.error.issues, "invalid query");
	return fresh(await listActivations(parsed.data));
}
