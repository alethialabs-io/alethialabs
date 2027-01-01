// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The design contract's six stored service fields (#10680, columns added by #10798), read off a
// project_services row in the one shape every reader wants: a key per field that is SET, and no key
// at all for a NULL column.
//
// WHY ABSENT, NOT NULL. Two readers depend on it, for two different reasons:
//   - the design (getProjectAsFormData → the canvas, MCP `apply_design_patch`, the CLI): the contract
//     schema takes each field as `.optional()`, and the gate in refineServiceContract counts any value
//     other than `undefined` as set. A `null` read back from an untouched column would be refused as
//     "not built yet" on the next save — every existing service would become unsavable.
//   - the config snapshot the runner reads: each Go field is `omitempty`, so an absent key is what Go
//     writes for "not set", and a project that sets none of them freezes the same snapshot bytes it
//     did before the columns existed.

import type { projectServices } from "@/lib/db/schema";
import type { ServiceAutoscale, ServiceContractProbe, ServiceDisruptionBudget } from "@/types/jsonb.types";

/**
 * The six contract columns of a project_services row. Partial, so a value that has already been
 * through {@link serviceContractFields} (absent rather than NULL) is accepted too.
 */
export type ServiceContractColumns = Partial<
	Pick<
		typeof projectServices.$inferSelect,
		"schedule" | "retries" | "readiness_probe" | "liveness_probe" | "disruption_budget" | "autoscale"
	>
>;

/** The same fields with NULL read as absent. Keys are the Go json names (ProjectServiceConfig). */
export interface ServiceContractValues {
	schedule?: string;
	retries?: number;
	readiness_probe?: ServiceContractProbe;
	liveness_probe?: ServiceContractProbe;
	disruption_budget?: ServiceDisruptionBudget;
	autoscale?: ServiceAutoscale;
}

/** The contract fields a service row sets, each under its design/wire key; NULL columns are left out. */
export function serviceContractFields(row: ServiceContractColumns): ServiceContractValues {
	return {
		...(row.schedule != null ? { schedule: row.schedule } : {}),
		...(row.retries != null ? { retries: row.retries } : {}),
		...(row.readiness_probe != null ? { readiness_probe: row.readiness_probe } : {}),
		...(row.liveness_probe != null ? { liveness_probe: row.liveness_probe } : {}),
		...(row.disruption_budget != null ? { disruption_budget: row.disruption_budget } : {}),
		...(row.autoscale != null ? { autoscale: row.autoscale } : {}),
	};
}

/** A service row with its six contract columns replaced by {@link serviceContractFields}. */
export function withServiceContractFields<T extends ServiceContractColumns>(
	row: T,
): Omit<T, keyof ServiceContractColumns> & ServiceContractValues {
	const {
		schedule: _schedule,
		retries: _retries,
		readiness_probe: _readiness,
		liveness_probe: _liveness,
		disruption_budget: _budget,
		autoscale: _autoscale,
		...rest
	} = row;
	return { ...rest, ...serviceContractFields(row) };
}
