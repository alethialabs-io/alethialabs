// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// How a service's workload type reads, and what it implies — one answer for the inspector (its
// Type radio, its header summary and which fields show) and the canvas card's facts. Before this,
// the inspector hid Replicas on a Job while its header and the card still said "job · 2 replicas"
// (#10855, the r5 look).

/** Each workload type as a person reads it. */
const SERVICE_TYPE_LABELS: Readonly<Record<string, string>> = {
	deployment: "Deployment",
	job: "Job",
	cronjob: "Cron job",
	statefulset: "StatefulSet",
};

/** A workload type's name for a person; a type with no entry reads as Deployment, the default. */
export function serviceTypeLabel(type: string | null | undefined): string {
	return SERVICE_TYPE_LABELS[type ?? "deployment"] ?? SERVICE_TYPE_LABELS.deployment ?? "Deployment";
}

/**
 * Whether a service of this type keeps running (a deployment, or no type yet). Replicas and the health
 * check apply only then: a job or cron job renders neither (packages/core/manifests/workloads.go), so
 * no surface shows a replica count for one.
 */
export function serviceKeepsRunning(type: string | null | undefined): boolean {
	return type !== "job" && type !== "cronjob";
}
