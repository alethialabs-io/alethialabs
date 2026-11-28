// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one way an Enterprise contract record is built. Two writers record contracts in
// `enterprise_contract`: the staff app's Enterprise grant (apps/admin `orgs/actions.ts`, Flow A and
// Flow B) and the console's contract activation (apps/console lib/enterprise-plan/, #8081), where the
// customer's admin contact activates a contract staff sent. Both build the row here, so the contract
// history the staff app shows reads the same fields the same way whichever path wrote it.

import type { PlatformCollectionMethod } from "./enums";
import type { NewEnterpriseContract } from "./schema";

/** What a contract record says. Everything the row holds except its id and timestamps. */
export interface EnterpriseContractInput {
	organizationId: string;
	seats: number | null;
	termStart: Date;
	/** null = open-ended (never lapses). */
	termEnd: Date | null;
	collectionMethod: PlatformCollectionMethod;
	amountCents?: number | null;
	currency?: string;
	contractRef?: string | null;
	invoiceRef?: string | null;
	notes?: string | null;
	stripeCustomerId?: string | null;
	stripeSubscriptionId?: string | null;
	/** The staff member who recorded it — or, for an activation, who sent the activation. */
	createdByEmail: string;
}

/** Thrown for a contract that cannot be recorded as given. */
export class EnterpriseContractError extends Error {
	/** Builds the error; the message is written for the operator. */
	constructor(message: string) {
		super(message);
		this.name = "EnterpriseContractError";
	}
}

/**
 * The `enterprise_contract` row for `input`, on the `enterprise` plan. Refuses a term that ends at or
 * before it starts, and a seat count that is not a positive whole number.
 */
export function enterpriseContractRow(input: EnterpriseContractInput): NewEnterpriseContract {
	if (input.termEnd !== null && input.termEnd.getTime() <= input.termStart.getTime()) {
		throw new EnterpriseContractError("A contract's term must end after it starts.");
	}
	if (input.seats !== null && (!Number.isInteger(input.seats) || input.seats <= 0)) {
		throw new EnterpriseContractError("A contract's seats must be a positive whole number.");
	}
	return {
		organizationId: input.organizationId,
		plan: "enterprise",
		seats: input.seats,
		termStart: input.termStart,
		termEnd: input.termEnd,
		collectionMethod: input.collectionMethod,
		amountCents: input.amountCents ?? null,
		currency: input.currency ?? "usd",
		contractRef: input.contractRef ?? null,
		invoiceRef: input.invoiceRef ?? null,
		notes: input.notes ?? null,
		stripeCustomerId: input.stripeCustomerId ?? null,
		stripeSubscriptionId: input.stripeSubscriptionId ?? null,
		createdByEmail: input.createdByEmail,
	};
}
