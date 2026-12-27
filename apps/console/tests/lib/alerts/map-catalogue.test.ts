// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { MAP_GROUPS, MAP_SIGNALS, signalsRoutedBy } from "@/lib/alerts/map-catalogue";
import { ALERT_SIGNALS, NOTICE_KEYS } from "@/lib/alerts/signals";
import { EN_MESSAGES } from "@/i18n/messages";

describe("the routing map's catalogue", () => {
	it("draws exactly the signals that open an alert, plus the notices", () => {
		const drawn = MAP_SIGNALS.map((s) => s.key).sort();
		expect(drawn).toEqual([...ALERT_SIGNALS.keys(), ...NOTICE_KEYS].sort());
		const notices = MAP_SIGNALS.filter((sig) => sig.kind === "notice").map((sig) => sig.key);
		expect(notices).toEqual([...NOTICE_KEYS]);
	});

	// The approved catalogue (17 + 1 + 2) plus "Alerts paused by the plan", the built-in SPEC D5 needs to
	// tell the owners once that a lapsed plan stopped sending.
	it("has 17 alert signals, 1 notice and 3 built-ins, each id once", () => {
		const count = (kind: string) => MAP_SIGNALS.filter((s) => s.kind === kind).length;
		expect([count("alert"), count("notice"), count("builtin")]).toEqual([17, 1, 3]);
		expect(new Set(MAP_SIGNALS.map((s) => s.id)).size).toBe(MAP_SIGNALS.length);
	});

	it("only the built-in group holds built-in signals", () => {
		const misplaced = MAP_GROUPS.flatMap((g) => g.signals.filter((s) => (s.kind === "builtin") !== g.builtin).map((s) => s.id));
		expect(misplaced).toEqual([]);
	});

	it("every group and signal has an English label", () => {
		const map = EN_MESSAGES.alerts.map;
		expect(MAP_GROUPS.filter((g) => !map.group[g.id]).map((g) => g.id)).toEqual([]);
		expect(MAP_SIGNALS.filter((s) => !Reflect.get(map.signal, s.id)).map((s) => s.id)).toEqual([]);
	});

	it("a rule routes what its patterns match, globs included, and never a built-in", () => {
		expect(signalsRoutedBy(["system.deploy.failed"]).map((s) => s.id)).toEqual(["deployFailed"]);
		expect(signalsRoutedBy(["system.project.*"]).map((s) => s.id)).toEqual([
			"orphanRisk",
			"driftDetected",
			"clusterUnreachable",
			"clusterMissing",
			"teardownGaveUp",
		]);
		expect(signalsRoutedBy(["system.alerts.*"])).toEqual([]);
	});
});
