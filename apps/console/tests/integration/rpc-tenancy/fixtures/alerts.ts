// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `alerts.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { RULE_NOISY_KEY } from "@/lib/alerts/signals";
import { alerts } from "@/lib/db/schema";
import { type Org, type TenancyFeature, field, hasElement, hasItem, hasRow } from "../kit";

/**
 * The rule each org's routing read names as noisy: a `Rule sending too much` alert per org, whose
 * subject is a rule id that exists nowhere else, so finding it in an output can only mean that org.
 */
const noisyRule: Record<Org, string> = { x: randomUUID(), y: randomUUID() };

/** Whether a routing output names `ruleId` among its noisy rules. */
function namesNoisy(out: unknown, ruleId: string): boolean {
	const ids = field(out, "noisyRuleIds");
	return Array.isArray(ids) && ids.includes(ruleId);
}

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
		// The one live page's reads (#10087): Open now's list, the routing map's facts, and the two
		// detail dialogs, each addressed by a row id and revealing only the addressed org's row.
		"alerts.open": {
			kind: "org-scoped",
			input: { view: "open" },
			markers: (out, s) => ({ x: hasRow(out, s.alertX), y: hasRow(out, s.alertY) }),
		},
		"alerts.routing": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({ x: namesNoisy(out, noisyRule.x), y: namesNoisy(out, noisyRule.y) }),
		},
		"alerts.alert": {
			kind: "by-id",
			input: (s, org) => ({ id: org === "x" ? s.alertX : s.alertY }),
			reveals: (out, s, org) => field(field(out, "alert"), "id") === (org === "x" ? s.alertX : s.alertY),
		},
		"alerts.delivery": {
			kind: "by-id",
			input: (s, org) => ({ id: org === "x" ? s.deliveryX : s.deliveryY }),
			reveals: (out, s, org) => field(out, "id") === (org === "x" ? s.deliveryX : s.deliveryY),
		},
	},
	// One unresolved `Rule sending too much` alert per org, the routing read's marker.
	async seed({ db, orgs }) {
		for (const org of ["x", "y"] as const) {
			await db.insert(alerts).values({
				org_id: orgs[org],
				rule_key: "builtin:problems-with-alerting",
				signal: RULE_NOISY_KEY,
				subject_key: `rule:${noisyRule[org]}`,
				severity: "warning",
				title: `it-10087 noisy ${org}`,
				context: { title: `it-10087 noisy ${org}` },
			});
		}
	},
	async cleanup({ db, orgs }) {
		await db.delete(alerts).where(inArray(alerts.org_id, [orgs.x, orgs.y]));
	},
};
