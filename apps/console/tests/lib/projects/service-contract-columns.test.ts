// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The stored shapes of the contract's service fields (#10798) are the contract's own schemas: each
// column interface in types/jsonb.types.ts is held EQUAL to its zod schema's output type, so a field
// added to the schema (which the contract fixture holds equal to Go) and not to the column, or the
// reverse, fails the type-check here. And the one reader rule: NULL is absent, every value is kept.

import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { serviceContractFields, type ServiceContractValues, withServiceContractFields } from "@/lib/projects/service-contract-columns";
import { serviceContractSchema } from "@/lib/validations/design-contract";
import type { ServiceAutoscale, ServiceContractProbe, ServiceDisruptionBudget } from "@/types/jsonb.types";

type Contract = z.output<typeof serviceContractSchema>;

describe("service contract columns (#10798)", () => {
	it("each stored shape is the contract schema's output type", () => {
		expectTypeOf<ServiceContractProbe>().toEqualTypeOf<NonNullable<Contract["readiness_probe"]>>();
		expectTypeOf<ServiceContractProbe>().toEqualTypeOf<NonNullable<Contract["liveness_probe"]>>();
		expectTypeOf<ServiceDisruptionBudget>().toEqualTypeOf<NonNullable<Contract["disruption_budget"]>>();
		expectTypeOf<ServiceAutoscale>().toEqualTypeOf<NonNullable<Contract["autoscale"]>>();
		expectTypeOf<NonNullable<ServiceContractValues["schedule"]>>().toEqualTypeOf<NonNullable<Contract["schedule"]>>();
		expectTypeOf<NonNullable<ServiceContractValues["retries"]>>().toEqualTypeOf<NonNullable<Contract["retries"]>>();

		// And at runtime: a fully populated stored value is exactly what the contract schema accepts.
		const probe: ServiceContractProbe = { type: "http", path: "/ready", port: 8080, initial_delay_seconds: 5, period_seconds: 10, failure_threshold: 3 };
		const budget: ServiceDisruptionBudget = { max_unavailable: 2 };
		const autoscale: ServiceAutoscale = { min_replicas: 2, max_replicas: 6, cpu_target_percent: 70 };
		const parsed = serviceContractSchema.partial().parse({ readiness_probe: probe, disruption_budget: budget, autoscale });
		expect(parsed).toEqual({ readiness_probe: probe, disruption_budget: budget, autoscale });
	});

	it("reads NULL as absent and keeps every set value, including 0", () => {
		expect(
			serviceContractFields({
				schedule: null,
				retries: 0,
				readiness_probe: null,
				liveness_probe: { type: "tcp", port: 5432 },
				disruption_budget: null,
				autoscale: { min_replicas: 1, max_replicas: 3, cpu_target_percent: 80 },
			}),
		).toEqual({ retries: 0, liveness_probe: { type: "tcp", port: 5432 }, autoscale: { min_replicas: 1, max_replicas: 3, cpu_target_percent: 80 } });
	});

	it("replaces the six columns on a row and leaves every other key alone", () => {
		const row = { name: "api", replicas: 2, schedule: null, retries: null, readiness_probe: null, liveness_probe: null, disruption_budget: null, autoscale: null };
		expect(withServiceContractFields(row)).toEqual({ name: "api", replicas: 2 });
	});
});
