// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The core half of security-event (`authz.*`) alerting: the ROUTE to the advanced alerting port,
// and nothing that performs the capability (docs/legal/OPEN_CORE_FEATURE_PLACEMENT.md, #8028).
//
// Building the alert of a PDP decision and deciding whether an organization may have a security
// alert delivered both happen inside the enterprise module (ee/src/advanced-alerting/). What core
// hands the port is what core owns: the alert catalog (event keys and labels) and its own
// pipeline's two halves — "would a rule deliver this?" and "deliver it". The port asks the first
// before it reads an entitlement, so an organization with no rule for the event costs one cached
// read, as before.
//
// No enterprise module, or one without the port: a security event raises no alert — the
// community answer, the same as an organization without `advancedAlerting`.

import type {
	AdvancedAlertingPort,
	AdvancedAlertingPortContext,
	AlertCatalog,
	PortResult,
	SecurityAlert,
	SecurityAlertOutcome,
} from "@alethia/enterprise-api";
import type { Action, Resource } from "@/lib/authz/registry";
import type { ResolvedScope } from "@/lib/authz/types";
import type { AlertEventContext } from "@/types/jsonb.types";
import { authzEventKey, isSecurityKey, labelForKey } from "./catalog";

/**
 * The two halves of core's alert pipeline the port reaches, for one event of one org. Provided by
 * lib/alerts/emit.ts, which owns them.
 */
export interface AlertPipeline {
	/** Whether an enabled rule of the org matches the event (reads cached rules only). */
	matches(orgId: string, eventKey: string, context: AlertEventContext): Promise<boolean>;
	/** Writes and dispatches the deliveries of the event, and answers how many it wrote. */
	deliver(orgId: string, eventKey: string, context: AlertEventContext): Promise<number>;
}

/** Core's alert catalog, as the port reads it. */
const CATALOG: AlertCatalog = {
	decisionKey: authzEventKey,
	isSecurityKey,
	label: labelForKey,
};

/** The context every port operation is given: the catalog, and `pipeline` for the alert's org. */
function portContext(pipeline: AlertPipeline): AdvancedAlertingPortContext {
	return {
		catalog: CATALOG,
		matches: (alert: SecurityAlert) =>
			pipeline.matches(alert.organizationId, alert.eventKey, alert.fields),
		deliver: (alert: SecurityAlert) =>
			pipeline.deliver(alert.organizationId, alert.eventKey, alert.fields),
	};
}

/**
 * The advanced alerting port, or null when none is registered. Imported at call time because
 * lib/enterprise.ts imports lib/alerts/emit.ts, which imports this module.
 */
async function advancedAlertingPort(): Promise<AdvancedAlertingPort | null> {
	const { getAdvancedAlertingPort } = await import("@/lib/enterprise");
	return getAdvancedAlertingPort();
}

/** The deliveries a port answer created: none when it refused. */
function deliveries(result: PortResult<SecurityAlertOutcome>): number {
	return result.ok ? result.value.deliveries : 0;
}

/**
 * Raises a security event a core surface produced (a grant, role or SSO change). Answers the
 * number of deliveries created: 0 without the port, and 0 when the port refuses.
 */
export async function emitSecurityEvent(
	orgId: string,
	eventKey: string,
	context: AlertEventContext,
	pipeline: AlertPipeline,
): Promise<number> {
	const port = await advancedAlertingPort();
	if (!port) return 0;
	return deliveries(
		await port.securityEvent(
			{ organizationId: orgId, eventKey, fields: context },
			portContext(pipeline),
		),
	);
}

/**
 * Raises the security alert of one PDP decision. The port builds the alert. Answers the number of
 * deliveries created: 0 without the port, and 0 when the port refuses.
 */
export async function emitDecisionAlert(
	actor: ResolvedScope,
	action: Action,
	resource: { type: Resource; id?: string },
	allowed: boolean,
	pipeline: AlertPipeline,
): Promise<number> {
	const port = await advancedAlertingPort();
	if (!port) return 0;
	return deliveries(
		await port.decision(
			{
				organizationId: actor.orgId,
				actorId: actor.userId,
				action,
				resourceType: resource.type,
				resourceId: resource.id,
				allowed,
			},
			portContext(pipeline),
		),
	);
}
