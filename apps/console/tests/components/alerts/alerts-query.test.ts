// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Alerts page's client-side vocabulary and filter state: the drift guards keeping the
// destination type lists (components/alerts/channel-meta.ts) in lockstep with the alert_channel_type
// DB enum, and Open now's filter store (lib/stores/use-alerts-filters.ts). Open now's normalize step
// and its URL decoding are open-query.test.ts.
//
// The RESOLVE step and the facet-over-the-UNFILTERED-universe rule live in SQL (#4890) and are
// asserted there: tests/lib/queries/alerts-lists.test.ts and
// tests/lib/queries/filter-standard-facets.test.ts.

import { describe, expect, it } from "vitest";
import {
	CHANNEL_TYPE_DISPLAY_ORDER,
	CHANNEL_TYPE_ORDER,
} from "@/components/alerts/channel-meta";
import { DEFAULT_OPEN_FILTERS } from "@/components/alerts/alerts-query";
import { alertChannelType } from "@/lib/db/schema/enums";
import { useAlertOpenFilters } from "@/lib/stores/use-alerts-filters";

describe("drift guards", () => {
	it("displays every alert_channel_type from the DB enum, retired ones included", () => {
		expect([...CHANNEL_TYPE_DISPLAY_ORDER].sort()).toEqual(
			[...alertChannelType.enumValues].sort(),
		);
	});

	it("offers only the creatable types in the add gallery", () => {
		expect(CHANNEL_TYPE_ORDER).not.toContain("slack");
		expect(CHANNEL_TYPE_ORDER).not.toContain("rocketchat");
		expect(CHANNEL_TYPE_ORDER).not.toContain("discord");
	});
});

describe("Open now's filter store", () => {
	it("starts pristine and resets back to its defaults", () => {
		expect(useAlertOpenFilters.getState().filters).toEqual(DEFAULT_OPEN_FILTERS);

		useAlertOpenFilters.getState().set("severity", ["critical"]);
		expect(useAlertOpenFilters.getState().filters.severity).toEqual(["critical"]);
		useAlertOpenFilters.getState().reset();
		expect(useAlertOpenFilters.getState().filters).toEqual(DEFAULT_OPEN_FILTERS);
	});
});
