// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Drift detected" (alert catalogue #8, `system.project.drift`). Two conditions per environment,
// both under the one signal:
//   · infrastructure drift — the refresh-only plan found the cloud differs from tofu state;
//   · delivery drift — the environment's apps Application is OutOfSync in ArgoCD.
//
// Each drifted scan raises its condition; the alert row is the edge, so the first drifted scan opens
// one alert and later ones only count onto it (who hears a repeat is the rule's repeat setting). The
// next scan that reports the condition in sync resolves it. A scan that reported nothing about a
// condition (no posture, or no gitops status) leaves it as it is.

import { emitAlertEventSafe } from "./emit";
import { resolveAlertSafe } from "./lifecycle";

/** The signal's emit key. */
export const DRIFT_KEY = "system.project.drift";

/** The condition key of an environment's infrastructure drift. */
export function infraDriftSubject(environmentId: string): string {
	return `env:${environmentId}`;
}

/** The condition key of an environment's delivery (ArgoCD) drift. */
export function deliveryDriftSubject(environmentId: string): string {
	return `delivery:${environmentId}`;
}

/** What a DETECT_DRIFT scan reported about one environment. */
export interface DriftScan {
	orgId: string;
	projectId: string;
	environmentId: string;
	jobId: string;
	/** The infra posture: in sync, and how many resources drifted. Absent when the scan posted none. */
	infra?: { inSync: boolean; drifted: number };
	/** The apps Application's sync status. Absent when the scan posted no gitops status. */
	deliverySync?: string;
}

/** Raises or resolves both drift conditions from one scan. Fire-and-forget; never throws. */
export function applyDriftScan(scan: DriftScan): void {
	const base = {
		job_id: scan.jobId,
		job_type: "DETECT_DRIFT",
		project_id: scan.projectId,
		environment_id: scan.environmentId,
	};
	if (scan.infra) {
		const subject = infraDriftSubject(scan.environmentId);
		if (scan.infra.inSync) {
			resolveAlertSafe(scan.orgId, DRIFT_KEY, subject);
		} else {
			const n = scan.infra.drifted;
			emitAlertEventSafe(scan.orgId, DRIFT_KEY, {
				...base,
				title: "Infrastructure drift detected",
				summary:
					n > 0
						? `${n} resource${n === 1 ? "" : "s"} in the cloud no longer match what Alethia deployed.`
						: "The cloud no longer matches what Alethia deployed.",
				severity: "warning",
				subject_key: subject,
			});
		}
	}
	if (scan.deliverySync) {
		const subject = deliveryDriftSubject(scan.environmentId);
		if (scan.deliverySync === "OutOfSync") {
			emitAlertEventSafe(scan.orgId, DRIFT_KEY, {
				...base,
				title: "Delivery drift detected",
				summary: "The environment's applications are out of sync with their Git source in ArgoCD.",
				severity: "warning",
				subject_key: subject,
			});
		} else if (scan.deliverySync === "Synced") {
			resolveAlertSafe(scan.orgId, DRIFT_KEY, subject);
		}
	}
}
