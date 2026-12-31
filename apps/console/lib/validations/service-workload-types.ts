// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which service workload types actually run. The `service_workload_type` enum holds deployment,
// job, cronjob and statefulset, but manifests.FromServices (packages/core/manifests/generate.go)
// has a template for deployment alone: every other type is skipped at render time ("has no manifest
// template yet"), so a service holding one deployed nothing while the deploy reported success.
//
// The enum keeps its values — designs that already hold one must stay readable, and fail with this
// sentence rather than vanish. The design validator refuses them (`serviceItemSchema`), the
// inspector offers them disabled with the same reason, and the deploy refuses them in
// `validateServiceTypes` (packages/core/cloud/validate.go). `TestRenderedServiceWorkloadTypesMirror`
// fails when this list and the Go one differ.

import type { serviceWorkloadType } from "@/lib/db/schema/enums";

/** One value of the `service_workload_type` enum. */
type ServiceWorkloadType = (typeof serviceWorkloadType.enumValues)[number];

/** The workload types the renderer has a template for. */
export const RENDERED_SERVICE_WORKLOAD_TYPES = ["deployment"] as const satisfies readonly ServiceWorkloadType[];

/** What each type is called where a person reads it. */
const TYPE_LABEL: Record<ServiceWorkloadType, string> = {
	deployment: "Deployment",
	job: "Job",
	cronjob: "CronJob",
	statefulset: "StatefulSet",
};

/**
 * Why a service of `type` cannot be deployed today, or null when it can. One sentence, shared by
 * the inspector's disabled option and the validator's refusal.
 */
export function serviceWorkloadTypeUnavailableReason(type: string): string | null {
	if (RENDERED_SERVICE_WORKLOAD_TYPES.some((t) => t === type)) return null;
	const label = Object.entries(TYPE_LABEL).find(([value]) => value === type)?.[1] ?? type;
	return `${label} workloads are not deployed yet — only Deployment runs today. Change the type to Deployment.`;
}
