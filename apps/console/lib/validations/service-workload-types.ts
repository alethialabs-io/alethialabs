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
// RENDERED is not the same as DESIGNABLE. A cron job renders, but it needs a schedule, and a design
// cannot store one yet: `project_services` has no schedule column, and the contract keeps `schedule`
// un-offered until it does. So the console still refuses a cron job, with a reason that says exactly
// that; the lane that adds the column removes "cronjob" from AWAITING_STORAGE. A job needs nothing
// the design cannot store (its retries default to Kubernetes' 6), so it is designable now.

import type { serviceWorkloadType } from "@/lib/db/schema/enums";

/** One value of the `service_workload_type` enum. */
type ServiceWorkloadType = (typeof serviceWorkloadType.enumValues)[number];

/** The workload types the renderer has a template for. Mirrors Go's RenderedServiceWorkloadTypes. */
export const RENDERED_SERVICE_WORKLOAD_TYPES = ["deployment", "job", "cronjob"] as const satisfies readonly ServiceWorkloadType[];

/** Rendered types a design cannot hold yet, because a field they require has no column. */
const AWAITING_STORAGE: readonly ServiceWorkloadType[] = ["cronjob"];

/** What each type is called where a person reads it. */
const TYPE_LABEL: Record<ServiceWorkloadType, string> = {
	deployment: "Deployment",
	job: "Job",
	cronjob: "CronJob",
	statefulset: "StatefulSet",
};

/**
 * Why a service of `type` cannot be designed today, or null when it can. One sentence, shared by
 * the inspector's disabled option and the validator's refusal.
 */
export function serviceWorkloadTypeUnavailableReason(type: string): string | null {
	if (AWAITING_STORAGE.some((t) => t === type)) {
		return "CronJob workloads need a schedule, and a design cannot store one yet. Use a Job or a Deployment for now.";
	}
	if (RENDERED_SERVICE_WORKLOAD_TYPES.some((t) => t === type)) return null;
	const label = Object.entries(TYPE_LABEL).find(([value]) => value === type)?.[1] ?? type;
	return `${label} workloads are not deployed yet. Change the type to Deployment or Job.`;
}
