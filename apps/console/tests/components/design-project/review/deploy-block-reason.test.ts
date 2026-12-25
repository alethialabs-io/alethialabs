// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Why Deploy is disabled, said from the catalogue (`design.deployBlock`). `deployBlock` keeps an
// English `reason` for tests and logs; the screen says `deployBlockReason` instead, so a Bulgarian
// reader is not handed the English sentence. Two things are held here:
//   - in English the catalogue says what `reason` says, for every block `deployBlock` can return, so
//     moving the words into the catalogue changed no English sentence (one deliberate fix: "An
//     audit", where the code built "A audit");
//   - in Bulgarian no block is said in English, and the job in flight is named by a select, never
//     by the raw job type.

import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";
import { EN_MESSAGES, MESSAGES } from "@/i18n/messages";
import {
	type DeployBlock,
	type DeployFacts,
	deployBlock,
} from "@/components/design-project/canvas/review/changeset-status";
import { deployBlockReason } from "@/components/design-project/canvas/review/deploy-block-reason";
import type { DeployGate } from "@/lib/canvas/store/derive";

const en = createTranslator({ locale: "en", messages: EN_MESSAGES, namespace: "design.deployBlock" });
const bg = createTranslator({ locale: "bg", messages: MESSAGES.bg, namespace: "design.deployBlock" });

const NO_PLAN: DeployGate = { allowed: false, reason: "no-plan", planJobId: null };

/** Facts under which Deploy may be pressed; each case overrides what blocks it. */
function facts(over: Partial<DeployFacts>): DeployFacts {
	return {
		gate: { allowed: true, reason: "ok", planJobId: "plan-1" },
		refusal: null,
		activeJob: null,
		pendingDesign: 0,
		pendingOperations: 0,
		issues: 0,
		phase: "current",
		answerIsFresh: true,
		planJobId: "plan-1",
		...over,
	};
}

/** Every block `deployBlock` can return, by the facts that produce it. */
const CASES: [string, Partial<DeployFacts>][] = [
	["released", { refusal: { reason: "released", message: "This environment was released." } }],
	["cloud not offered", { refusal: { reason: "cloud-not-offered", message: "Alibaba Cloud is not available here." } }],
	["a deploy running", { activeJob: { id: "j", type: "DEPLOY", status: "PROCESSING" } }],
	["a destroy queued", { activeJob: { id: "j", type: "DESTROY", status: "QUEUED" } }],
	["a drift check running", { activeJob: { id: "j", type: "DETECT_DRIFT", status: "PROCESSING" } }],
	["one issue", { issues: 1 }],
	["three issues", { issues: 3 }],
	["one unsaved change", { gate: NO_PLAN, pendingDesign: 1 }],
	["two unsaved changes", { gate: NO_PLAN, pendingDesign: 2 }],
	["one staged add-on change", { pendingOperations: 1 }],
	["two staged add-on changes", { pendingOperations: 2 }],
	["just saved", { answerIsFresh: false }],
	["loading", { gate: NO_PLAN, phase: "loading" }],
	["unknown", { gate: NO_PLAN, phase: "unknown" }],
	["no plan", { gate: NO_PLAN, phase: "none" }],
	["plan waiting", { gate: NO_PLAN, phase: "waiting" }],
	["plan running", { gate: NO_PLAN, phase: "running" }],
	["plan failed", { gate: NO_PLAN, phase: "failed" }],
	["plan cancelled", { gate: NO_PLAN, phase: "cancelled" }],
	["design changed", { gate: NO_PLAN, phase: "design-changed" }],
	["run since plan", { gate: NO_PLAN, phase: "run-since" }],
	["plan deployed", { gate: NO_PLAN, phase: "deployed" }],
	["not reviewed", { gate: NO_PLAN, phase: "current" }],
];

/** The block for `over`, which every case above produces. */
function blockFor(over: Partial<DeployFacts>): DeployBlock {
	const block = deployBlock(facts(over));
	if (block === null) throw new Error("expected Deploy to be blocked");
	return block;
}

describe("deployBlockReason", () => {
	it.each(CASES)("%s: the English catalogue says what the code's reason says", (_name, over) => {
		const block = blockFor(over);
		expect(deployBlockReason(en, block)).toBe(block.reason);
	});

	it("an audit in flight reads 'An audit', where the code's own sentence read 'A audit'", () => {
		const block = blockFor({ activeJob: { id: "j", type: "AUDIT", status: "PROCESSING" } });
		expect(deployBlockReason(en, block)).toBe(
			"An audit is running on this environment. Deploy again when it has finished.",
		);
	});

	it.each(CASES)("%s: the Bulgarian sentence is not the English one", (_name, over) => {
		const block = blockFor(over);
		const said = deployBlockReason(bg, block);
		if (block.code === "released") {
			// The server's own sentence, said as it came: the action boundary already translated it.
			expect(said).toBe("This environment was released.");
			return;
		}
		expect(said).not.toBe(block.reason);
		expect(said).not.toMatch(/\b(?:is running|is queued|has finished|Run the plan)\b/);
	});

	it("names the job in flight through a select in Bulgarian, never as the raw job type", () => {
		const destroy = deployBlockReason(bg, blockFor({ activeJob: { id: "j", type: "DESTROY", status: "QUEUED" } }));
		expect(destroy).toContain("destroy на средата");
		expect(destroy).not.toContain("DESTROY");
		const probe = deployBlockReason(bg, blockFor({ activeJob: { id: "j", type: "PROBE_CLUSTER", status: "PROCESSING" } }));
		expect(probe).toContain("проверка на cluster-а");
		expect(probe).not.toContain("PROBE_CLUSTER");
	});
});
