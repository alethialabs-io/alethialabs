// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The platform operator's alert for a billing finding that needs a person, with the caller's own
// title and summary (ADR 0004 D6, advisory 10). `alertPaymentNeedsSupport` (payment-alert.ts) always
// says the subscription is one "which the purchase flow cancelled or was replacing"; this one says what
// the caller passes, so a finding that is not that (two live org plans, ADR 0004 D6) is not mislabelled.
//
// It is a `server-only` module and deliberately carries no "use server" directive. An exported function
// of a "use server" file is a server action that any client can call, and calling this one pages the
// operator.

import "server-only";
import { emitAlertEvent } from "@/lib/alerts/emit";
import { log } from "@/lib/observability/log";
import type { AlertEventContext } from "@/types/jsonb.types";

/** The event the platform operator's alert rules route (`alertPaymentNeedsSupport` raises the same one). */
export const OPERATOR_ALERT_EVENT = "system.platform.payment_needs_support";

/**
 * What an operator alert is about: its resource, so a rule's throttle collapses repeats for the same one.
 * `tax_threshold` is a turnover threshold and period (lib/billing/invoice-facts.ts), keyed on the
 * threshold rather than a customer so it is never collapsed with that customer's other alerts.
 * `catalog_version` is a plan and catalog version this build does not know (catalog-version-alert.ts).
 * `price` is a Stripe Price id: a sell-now Price that does not match the catalog (sale-prices.ts).
 */
interface OperatorAlertSubject {
	type:
		| "stripe_subscription"
		| "stripe_customer"
		| "paddle_subscription"
		| "paddle_transaction"
		| "user"
		| "tax_threshold"
		| "catalog_version"
		| "price";
	id: string;
}

/** One operator alert: a title, the resource it is about, and the summary a person reads. */
export interface OperatorAlert {
	title: string;
	subject: OperatorAlertSubject;
	summary: string;
	/**
	 * A once-only identity (`EmitOptions.once`, lib/alerts/emit.ts): each rule and channel delivers an alert
	 * with this key at most once, ever, whatever the rule's throttle. The log line is still written each time.
	 */
	once?: string;
}

/**
 * Logs the alert, and raises it on the platform operator's org (`ALETHIA_PLATFORM_ALERT_ORG_ID`); with
 * that variable unset only the log line is written. Resolves true only when a delivery was queued to a
 * channel (`emitAlertEvent` > 0), and false when the variable is unset, when no rule or channel matched,
 * when a throttle dropped it, or when emitting failed. Never throws.
 */
export async function alertOperator(input: OperatorAlert): Promise<boolean> {
	console.error(`[billing] operator alert — ${input.summary}`);
	const orgId = process.env.ALETHIA_PLATFORM_ALERT_ORG_ID;
	if (!orgId) return false;
	try {
		const context: AlertEventContext = {
			title: input.title,
			summary: input.summary,
			severity: "critical",
			resource_type: input.subject.type,
			resource_id: input.subject.id,
		};
		const queued = input.once
			? await emitAlertEvent(orgId, OPERATOR_ALERT_EVENT, context, { once: input.once })
			: await emitAlertEvent(orgId, OPERATOR_ALERT_EVENT, context);
		return queued > 0;
	} catch (err) {
		log.error(`[alerts] emit failed (${OPERATOR_ALERT_EVENT})`, { err });
		return false;
	}
}
