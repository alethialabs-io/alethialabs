// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which service workload types actually run. The `service_workload_type` enum holds deployment,
// job, cronjob and statefulset. manifests.FromServices (packages/core/manifests/workloads.go) has a
// template for deployment, job and cronjob (#10681); a statefulset is skipped at render time ("has
// no manifest template yet") until volumes land (wave 3).
//
// The enum keeps its values — designs that already hold one must stay readable, and fail with this
// sentence rather than vanish. The design validator refuses them (`serviceItemSchema`), the
// inspector offers them disabled with the same reason, and the deploy refuses them in
// `validateServiceTypes` (packages/core/cloud/gate_service_types.go).
// `TestRenderedServiceWorkloadTypesMirror` fails when RENDERED_SERVICE_WORKLOAD_TYPES and the Go list
// differ.
//
// DESIGNABLE is not the same as CHOOSABLE ON THE BOARD. A cron job renders and, since #10799 stored
// `schedule` and #10808 offered it, a design may hold one: the validator, MCP `apply_design_patch`
// and `alethia project design apply` all accept a cron job that carries a schedule. The board's
// inspector has no schedule control yet, though, so a person who picked CronJob there could never
// save the service (the validator refuses a cron job with no schedule). The inspector therefore keeps
// CronJob un-selectable, with {@link serviceWorkloadTypeBoardReason}, until the control lands — the
// lane that builds it removes "cronjob" from AWAITING_BOARD_CONTROL.

import type { serviceWorkloadType } from "@/lib/db/schema/enums";

/** One value of the `service_workload_type` enum. */
type ServiceWorkloadType = (typeof serviceWorkloadType.enumValues)[number];

/** The workload types the renderer has a template for. Mirrors Go's RenderedServiceWorkloadTypes. */
export const RENDERED_SERVICE_WORKLOAD_TYPES = ["deployment", "job", "cronjob"] as const satisfies readonly ServiceWorkloadType[];

/** Designable types the board cannot create yet, because a field they require has no control there. */
const AWAITING_BOARD_CONTROL: readonly ServiceWorkloadType[] = ["cronjob"];

/** What each type is called where a person reads it. */
const TYPE_LABEL: Record<ServiceWorkloadType, string> = {
	deployment: "Deployment",
	job: "Job",
	cronjob: "CronJob",
	statefulset: "StatefulSet",
};

/**
 * Why a service of `type` cannot be designed today, or null when it can. The validator's refusal, and
 * the inspector's disabled option through {@link serviceWorkloadTypeBoardReason}.
 */
export function serviceWorkloadTypeUnavailableReason(type: string): string | null {
	if (RENDERED_SERVICE_WORKLOAD_TYPES.some((t) => t === type)) return null;
	const label = Object.entries(TYPE_LABEL).find(([value]) => value === type)?.[1] ?? type;
	return `${label} workloads are not deployed yet. Change the type to Deployment or Job.`;
}

/**
 * Why the board's inspector cannot create a service of `type`, or null when it can: the design
 * refusal above, plus the designable types the board has no control for yet. The validator does NOT
 * use this — a cron job with a schedule set by the CLI or an agent is a valid design.
 */
export function serviceWorkloadTypeBoardReason(type: string): string | null {
	if (AWAITING_BOARD_CONTROL.some((t) => t === type)) {
		return "The board cannot set a schedule yet. Create a cron job with the CLI or an agent, which can set its schedule, or use a Job or a Deployment here.";
	}
	return serviceWorkloadTypeUnavailableReason(type);
}
