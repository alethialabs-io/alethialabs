// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The operator alert for a billing record that names a catalog version this build does not know. Such
// a version can only have been written by a newer build, so this one has been rolled back past it. The
// ee/ plan ladder keeps granting the newest version this build knows for the SAME plan (never a lower
// plan); this tells a person that the roll-forward is owed.
//
// Server-only, and deliberately not a "use server" module: an exported function there is a server
// action any client could call, and calling this one pages the operator.

import "server-only";
import type { BillingPlan } from "@/lib/db/schema/enums";
import { alertOperator } from "@/lib/billing/operator-alert";

/** The plan and version pairs already reported by this process, so one rollback raises one alert each. */
const reported = new Set<string>();

/**
 * Raises the operator alert once per process for `plan` at the unknown `version`. Never throws, and
 * never waits: entitlement resolution must not block on the alert.
 */
export function reportUnknownCatalogVersion(plan: BillingPlan, version: string): void {
	const key = `${plan}@${version}`;
	if (reported.has(key)) return;
	reported.add(key);
	void alertOperator({
		title: "Unknown plan catalog version",
		subject: { type: "catalog_version", id: key },
		summary: `A billing record names ${plan} catalog version "${version}", which this build does not know. Organizations on it get the newest ${plan} version this build knows until a build that knows "${version}" is deployed.`,
	});
}

/**
 * Raises the operator alert once per process for a billing record whose plan is not a catalog line.
 * The resolution itself fails (nothing is granted); this names why. Never throws, and never waits.
 */
export function reportUnknownPlan(plan: string): void {
	const key = `plan:${plan}`;
	if (reported.has(key)) return;
	reported.add(key);
	void alertOperator({
		title: "Unknown billing plan",
		subject: { type: "catalog_version", id: key },
		summary: `A billing record names the plan "${plan}", which is not a plan this build knows. Requests for organizations on it fail until the record is corrected or a build that knows the plan is deployed.`,
	});
}

/** Forgets what was reported. For tests. */
export function forgetReportedCatalogVersions(): void {
	reported.clear();
}
