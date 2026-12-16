// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #9466: what "Mark as destroyed" may record about an environment's data services depends on where they
// ran. Only a compute-only cloud runs them inside the cluster; everything else, and anything unknown,
// is a managed service that may outlive it.

import { describe, expect, it } from "vitest";
import {
	BYO_MODULE_MAY_STILL_EXIST,
	dataServicesRunInCluster,
	MANAGED_MAY_STILL_EXIST,
	PRESENT_COMPONENT_STATUSES,
} from "@/lib/clusters/mark-destroyed-components";
import { cloudProvider, componentStatus } from "@/lib/db/schema/enums";

describe("dataServicesRunInCluster", () => {
	it("is true only for Hetzner, whose deploy charts every data service into the cluster", () => {
		const inCluster = cloudProvider.enumValues.filter((p) => dataServicesRunInCluster(p));
		expect(inCluster).toEqual(["hetzner"]);
	});

	it("treats an unreadable cloud account as managed: nothing unplaced is recorded gone", () => {
		expect(dataServicesRunInCluster(null)).toBe(false);
	});
});

describe("PRESENT_COMPONENT_STATUSES", () => {
	it("names every status that claims the resource exists, and none that does not", () => {
		const left = componentStatus.enumValues.filter((s) => !PRESENT_COMPONENT_STATUSES.includes(s));
		expect(left).toEqual(["PENDING", "FAILED", "DESTROYED"]);
		expect(PRESENT_COMPONENT_STATUSES).toContain("ACTIVE");
	});
});

describe("the messages", () => {
	it.each([
		["a managed service", MANAGED_MAY_STILL_EXIST],
		["a BYO module", BYO_MODULE_MAY_STILL_EXIST],
	])("on %s say it was not checked, may still exist and bill, and how to resolve it", (_, message) => {
		expect(message).toMatch(/^Not checked:/);
		expect(message).toMatch(/may still exist and bill in your cloud account/);
		expect(message).toMatch(/deploy the environment again/);
	});
});
