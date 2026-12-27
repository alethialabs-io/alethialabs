// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `alerts.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, field, hasElement, hasItem, hasRow } from "../kit";

/** The `alerts.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "alerts",
	fixtures: {
		// The Alerts hub's reads (#6125). Each list's PRISTINE page is the org's whole list, so the marker
		// is that org's seeded row; the settings read's condition options list the ADDRESSED org's projects.
		"alerts.settings": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => {
				const projects = field(field(out, "conditionOptions"), "projects");
				return { x: hasElement(projects, "value", s.projectX), y: hasElement(projects, "value", s.projectY) };
			},
		},
		"alerts.policies": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: hasRow(out, s.ruleX), y: hasRow(out, s.ruleY) }),
		},
		"alerts.channels": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: hasRow(out, s.channelX), y: hasRow(out, s.channelY) }),
		},
		// The bell's open alerts and each rule's volume (P1): both answer for the ADDRESSED org only.
		"alerts.feed": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasItem(out, "items", s.alertX), y: hasItem(out, "items", s.alertY) }),
		},
		"alerts.ruleStats": {
			kind: "org-scoped",
			input: undefined,
			markers: (out, s) => ({ x: hasElement(out, "ruleId", s.ruleX), y: hasElement(out, "ruleId", s.ruleY) }),
		},
		"alerts.deliveries": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: hasRow(out, s.deliveryX), y: hasRow(out, s.deliveryY) }),
		},
	},
};
