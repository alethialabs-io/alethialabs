// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence page's pure halves: which environments need attention and in what order
// (evidence-derive), what the chain of custody draws for each state (chain-model), what the address
// says is open (evidence-url), and the one plain-language map of check names (check-names). Each is
// read by the list, the chain and the windows alike, so a disagreement here is the page contradicting
// itself.

import { describe, expect, it } from "vitest";
import { chainModel, firstFailure, planReport, rejudgedAfterApply } from "@/components/evidence/chain/chain-model";
import {
	attentionOf,
	compareEnvRows,
	envExceptions,
	envSortText,
	inForceOf,
	isEnding,
	matchesSearch,
	shownReceipt,
	stateKeysOf,
} from "@/components/evidence/evidence-derive";
import { closePatch, envParam, openPatch, readView, selectPatch } from "@/components/evidence/evidence-url";
import { checkKey, controlsOf, isCheckKey, todoCloud } from "@/lib/evidence/check-names";
import type { EvidenceApplied, EvidenceVerify, EvidenceWaiver } from "@/lib/queries/evidence";
import type { EvidenceListRow } from "@/lib/queries/evidence-posture";
import type { SignedReceipt, VerifyReport, VerifyStatus } from "@/types/jsonb.types";

const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const DAY = 86_400_000;

/** A report with one control per `[id, status]`. */
function report(verdict: VerifyStatus, controls: [string, VerifyStatus][] = []): VerifyReport {
	return {
		verdict,
		catalog_version: "elench-controls-0.1.0",
		provider: "aws",
		controls: controls.map(([id, status]) => ({ id, title: id, status, severity: "high", provider: "aws", findings: [] })),
		summary: { pass: 0, fail: 0, warn: 0, not_evaluable: 0 },
	};
}

/** A signed receipt sealing `before`, with an optional post-apply re-check. */
function receipt(before: VerifyReport, post?: VerifyReport, algorithm = "ed25519"): SignedReceipt {
	return {
		receipt: {
			version: "1",
			plan_sha256: "a".repeat(64),
			catalog_version: before.catalog_version,
			provider: "aws",
			verdict: before.verdict,
			report: before,
			evaluated_at: "2026-12-20T10:00:00.000Z",
			...(post
				? { post_apply: { state_sha256: "b".repeat(64), verdict: post.verdict, evaluated_at: "2026-12-20T10:05:00.000Z", report: post } }
				: {}),
		},
		algorithm,
		...(algorithm === "none" ? {} : { signature: "sig", public_key: "key" }),
	};
}

/** An environment row; the verify posture is built from `verify` when given. */
function row(over: Partial<EvidenceListRow> = {}): EvidenceListRow {
	return {
		projectId: "p1",
		projectName: "Payments",
		projectSlug: "payments",
		environmentId: "e1",
		environmentName: "prod",
		stage: "production",
		provider: "aws",
		region: "eu-west-1",
		verify: null,
		drift: null,
		security: null,
		id: "e1",
		attention: null,
		states: [],
		exceptions: [],
		sortText: "",
		...over,
	};
}

/** A verify posture: a PLAN job judged with `r`, or a DEPLOY job that sealed `sealed`. */
function verify(r: VerifyReport, sealed: SignedReceipt | null = null): EvidenceVerify {
	return {
		jobId: sealed ? "job-d" : "job-p",
		jobType: sealed ? "DEPLOY" : "PLAN",
		verdict: r.verdict,
		evaluatedAt: "2026-12-20T10:00:00.000Z",
		hasReceipt: sealed !== null,
		summary: r.summary,
		report: r,
		receipt: sealed,
	};
}

/** An in-force exception on `environmentId` ending at `expiry`. */
function exception(environmentId: string | null, expiry: string | null, active = true): EvidenceWaiver {
	return {
		jobId: `job-${expiry ?? "open"}`,
		projectName: "Payments",
		environmentName: "prod",
		environmentId,
		controls: ["KEYLESS-001"],
		reason: "migrating",
		by: "user-1",
		expiry,
		active,
		createdAt: "2026-12-20T10:00:00.000Z",
	};
}

/** The apply in force as the read carries it (S1), optionally admitted by an approval (S5). */
function applied(sealed: SignedReceipt, approval: EvidenceApplied["approval"] = null): EvidenceApplied {
	return {
		jobId: "job-applied",
		jobType: "DEPLOY",
		verdict: sealed.receipt.verdict,
		evaluatedAt: "2026-12-01T10:00:00.000Z",
		hasReceipt: true,
		summary: sealed.receipt.report.summary,
		report: sealed.receipt.report,
		receipt: sealed,
		appliedAt: "2026-12-01T10:07:00.000Z",
		appliedBy: "Ada",
		approval,
	};
}

const drifted = { inSync: false, drifted: 2, scannedAt: "2026-12-25T10:00:00.000Z", details: [] };
const inSync = { inSync: true, drifted: 0, scannedAt: "2026-12-25T10:00:00.000Z", details: [] };

describe("evidence-derive — attention and order", () => {
	it("attention is stopped, then drifted, then an exception ending within three days, then never", () => {
		const fail = verify(report("fail", [["KEYLESS-001", "fail"]]));
		const pass = verify(report("pass"));
		const soon = [exception("e1", new Date(NOW + 2 * DAY).toISOString())];
		expect(attentionOf(row({ verify: fail, drift: drifted }), soon, NOW)).toBe("stopped");
		expect(attentionOf(row({ verify: pass, drift: drifted }), soon, NOW)).toBe("drifted");
		expect(attentionOf(row({ verify: pass }), soon, NOW)).toBe("ending");
		expect(attentionOf(row(), [], NOW)).toBe("never");
		expect(attentionOf(row({ verify: pass }), [], NOW)).toBeNull();
		expect(attentionOf(row({ destroyed: true }), [], NOW)).toBeNull();
	});

	it("a receipt whose signature doesn't match outranks drift, an ending exception and never; a stopped deploy still leads", () => {
		const fail = verify(report("fail", [["KEYLESS-001", "fail"]]));
		const pass = verify(report("pass"));
		const soon = [exception("e1", new Date(NOW + 2 * DAY).toISOString())];
		expect(attentionOf(row({ verify: pass, drift: drifted }), soon, NOW, true)).toBe("altered");
		expect(attentionOf(row({ verify: pass }), [], NOW, true)).toBe("altered");
		expect(attentionOf(row({ verify: fail, drift: drifted }), soon, NOW, true)).toBe("stopped");
		expect(attentionOf(row({ destroyed: true }), [], NOW, true)).toBeNull();
		// It is a state of its own, so the row never also reads as "In line".
		expect(stateKeysOf(row({ verify: pass, drift: drifted }), [], true)).toEqual(["altered", "drift"]);
		expect(stateKeysOf(row({ verify: pass }), [], true)).toEqual(["altered"]);
		// And it sorts ahead of every drifted row.
		const altered = envSortText(row({ projectName: "Zeta" }), "altered");
		const drift = envSortText(row({ projectName: "Alpha" }), "drifted");
		expect(altered < drift).toBe(true);
	});

	it("an exception is ending only while it is in force and inside the window", () => {
		expect(isEnding(exception("e1", new Date(NOW + 2 * DAY).toISOString()), NOW)).toBe(true);
		expect(isEnding(exception("e1", new Date(NOW + 4 * DAY).toISOString()), NOW)).toBe(false);
		expect(isEnding(exception("e1", new Date(NOW - DAY).toISOString()), NOW)).toBe(false);
		expect(isEnding(exception("e1", null), NOW)).toBe(false);
		expect(isEnding(exception("e1", new Date(NOW + DAY).toISOString(), false), NOW)).toBe(false);
	});

	it("an environment's exceptions are its own in-force ones, matched by environment id", () => {
		const mine = exception("e1", null);
		const other = exception("e2", null);
		const ended = exception("e1", null, false);
		expect(envExceptions([mine, other, ended], row())).toEqual([mine]);
	});

	it("state keys: every state that holds, and `matches` only when none does", () => {
		expect(stateKeysOf(row({ verify: verify(report("pass")) }), [])).toEqual(["matches"]);
		expect(stateKeysOf(row({ verify: verify(report("fail")), drift: drifted }), [exception("e1", null)])).toEqual([
			"stopped",
			"drift",
			"exception",
		]);
		expect(stateKeysOf(row(), [])).toEqual(["never"]);
	});

	it("the sort text ranks attention ahead of in-line, production ahead of staging, then by name", () => {
		const stopped = { sortText: envSortText(row({ projectName: "Zeta" }), "stopped"), environmentId: "e9" };
		const never = { sortText: envSortText(row(), "never"), environmentId: "e8" };
		const prod = { sortText: envSortText(row({ projectName: "Alpha" }), null), environmentId: "e3" };
		const staging = { sortText: envSortText(row({ projectName: "Alpha", stage: "staging" }), null), environmentId: "e2" };
		const sorted = [staging, prod, never, stopped].sort(compareEnvRows);
		expect(sorted).toEqual([stopped, never, prod, staging]);
	});

	it("search matches project, environment, region and cloud, case-insensitively", () => {
		expect(matchesSearch(row(), "PAY")).toBe(true);
		expect(matchesSearch(row(), "eu-west")).toBe(true);
		expect(matchesSearch(row(), "aws")).toBe(true);
		expect(matchesSearch(row(), "billing")).toBe(false);
		expect(matchesSearch(row(), "  ")).toBe(true);
	});
});

describe("evidence-derive — the apply in force", () => {
	it("is the read's `applied` when it was read; null there is not second-guessed", () => {
		const before = report("pass");
		const sealed = receipt(before);
		expect(inForceOf(row({ applied: applied(sealed) }))?.jobId).toBe("job-applied");
		// The latest verdict is a deploy with a receipt, but the read said nothing was applied in force.
		expect(inForceOf(row({ verify: verify(before, sealed), applied: null }))).toBeNull();
	});

	it("falls back to the latest verdict only when the row was read without it, and never to a failed one", () => {
		const before = report("pass");
		expect(inForceOf(row({ verify: verify(before, receipt(before)) }))?.jobId).toBe("job-d");
		expect(inForceOf(row({ verify: verify(report("fail"), receipt(report("fail"))) }))).toBeNull();
		expect(inForceOf(row({ verify: verify(before) }))).toBeNull();
	});

	it("the shown receipt is the apply in force's, else the latest verdict's own", () => {
		const plan = receipt(report("pass"));
		const deploy = receipt(report("pass"));
		expect(shownReceipt(row({ verify: verify(report("fail"), null), applied: applied(deploy) }))?.jobId).toBe("job-applied");
		expect(shownReceipt(row({ verify: { ...verify(report("pass")), receipt: plan, hasReceipt: true }, applied: null }))?.jobId).toBe(
			"job-p",
		);
		expect(shownReceipt(row())).toBeNull();
	});
});

describe("chain-model — what the chain draws", () => {
	it("never verified: no steps, and the one action is to preview a deploy", () => {
		const m = chainModel(row(), NOW);
		expect(m.truth).toBe("never");
		expect(m.primary).toBe("previewDeploy");
		expect(m.steps).toEqual([]);
	});

	it("torn down: no steps and no action", () => {
		const m = chainModel(row({ destroyed: true, verify: verify(report("pass")) }), NOW);
		expect(m.truth).toBe("destroyed");
		expect(m.primary).toBeNull();
	});

	it("a stopped deploy: planned, stopped before apply, then approval and apply said not to have happened", () => {
		const r = report("fail", [["OIDC-001", "pass"], ["KEYLESS-001", "fail"]]);
		const m = chainModel(row({ verify: verify(r) }), NOW);
		expect(m.truth).toBe("stopped");
		expect(m.primary).toBe("seeFailed");
		expect(m.failed?.id).toBe("KEYLESS-001");
		expect(m.steps.map((s) => s.kind)).toEqual(["planned", "checkedBefore", "notHappened", "notHappened"]);
		expect(m.steps[1]?.node).toBe("stop");
		expect(m.stillRuns).toEqual([]);
	});

	it("a stopped deploy over an apply in force: the attempt, then the whole chain of what still runs", () => {
		const fail = report("fail", [["KEYLESS-001", "fail"]]);
		const before = report("pass");
		const sealed = receipt(before, report("pass"));
		const approval = { approvedBy: "Grace", decidedAt: "2026-12-01T09:00:00.000Z" };
		const m = chainModel(row({ verify: verify(fail), applied: applied(sealed, approval), drift: inSync }), NOW);
		expect(m.truth).toBe("stopped");
		expect(m.stillRunsAt).toBe("2026-12-01T10:07:00.000Z");
		expect(m.stillRuns.map((s) => s.kind)).toEqual([
			"planned",
			"checkedBefore",
			"approved",
			"applied",
			"checkedAfter",
			"keptChecking",
		]);
		const approved = m.stillRuns[2];
		expect(approved?.kind === "approved" && approved.by).toBe("Grace");
	});

	it("a newer plan that passed does not replace the apply in force: the chain is the apply's, and each link without data says so", () => {
		const before = report("pass");
		const m = chainModel(row({ verify: verify(report("pass")), applied: applied(receipt(before)) }), NOW);
		expect(m.truth).toBe("appliedSigned");
		expect(m.truthAt).toBe("2026-12-01T10:07:00.000Z");
		// No approval recorded reads "No approval needed"; a receipt with no post-apply report and an
		// environment never drift-checked each draw their link as a ghost that says it (EVI-3).
		expect(m.steps.map((s) => s.kind)).toEqual(["planned", "checkedBefore", "noApproval", "applied", "afterNotRecorded", "neverChecked"]);
	});

	it("an applied, signed deploy that kept matching: all six links, signed truth, no action", () => {
		const before = report("pass", [["OIDC-001", "not_evaluable"]]);
		const after = report("pass", [["OIDC-001", "pass"]]);
		const m = chainModel(row({ verify: verify(before, receipt(before, after)), drift: inSync }), NOW);
		expect(m.truth).toBe("appliedSigned");
		expect(m.primary).toBeNull();
		expect(m.steps.map((s) => s.kind)).toEqual(["planned", "checkedBefore", "noApproval", "applied", "checkedAfter", "keptChecking"]);
		const checkedAfter = m.steps[4];
		expect(checkedAfter?.kind === "checkedAfter" && checkedAfter.rejudged).toEqual(["OIDC-001"]);
	});

	it("an unsigned receipt never reads as signed; a signature that fails to verify reads as altered", () => {
		const before = report("pass");
		expect(chainModel(row({ verify: verify(before, receipt(before, undefined, "none")) }), NOW).truth).toBe(
			"appliedUnsigned",
		);
		const altered = row({
			verify: verify(before, receipt(before)),
			signature: { ok: true, verified: false, trust: "self", keyId: null },
		});
		expect(chainModel(altered, NOW).truth).toBe("appliedAltered");
	});

	it("a signature that doesn't match leads over drift; the drift is still drawn in the chain", () => {
		const before = report("pass");
		const both = row({
			verify: verify(before, receipt(before)),
			drift: drifted,
			signature: { ok: false, verified: false, trust: "none", keyId: null },
		});
		const m = chainModel(both, NOW);
		expect(m.truth).toBe("appliedAltered");
		expect(m.steps.at(-1)?.kind).toBe("driftBreak");
		// An unsigned receipt is never called altered, even with no verified signature.
		const unsigned = row({
			verify: verify(before, receipt(before, undefined, "none")),
			drift: drifted,
			signature: { ok: false, verified: false, trust: "none", keyId: null },
		});
		expect(chainModel(unsigned, NOW).truth).toBe("drifted");
	});

	it("drift breaks the chain and leads: the truth is drifted and the action is to review the changes", () => {
		const before = report("pass");
		const m = chainModel(row({ verify: verify(before, receipt(before)), drift: drifted }), NOW);
		expect(m.truth).toBe("drifted");
		expect(m.primary).toBe("reviewChanges");
		expect(m.steps.at(-1)?.kind).toBe("driftBreak");
	});

	it("an exception ending soon leads when nothing worse holds, and names that exception", () => {
		const soon = exception("e1", new Date(NOW + DAY).toISOString());
		const m = chainModel(row({ verify: verify(report("pass")), exceptions: [soon] }), NOW);
		expect(m.truth).toBe("ending");
		expect(m.primary).toBe("reviewException");
		expect(m.exceptionJobId).toBe(soon.jobId);
	});

	it("a plan judged on the applied state is not read as the plan-time report", () => {
		const applied: VerifyReport = { ...report("pass"), phase: "applied" };
		expect(planReport(row({ verify: verify(applied) }))).toBeNull();
		expect(firstFailure(report("pass", [["A", "pass"]]))).toBeNull();
		expect(rejudgedAfterApply(null, report("pass"))).toEqual([]);
	});
});

describe("evidence-url — the address is the view", () => {
	it("reads the selection and the open window, refusing values it does not know", () => {
		const v = readView(new URLSearchParams("env=payments%2Fprod&open=controls&phase=after&check=keyless"));
		expect(v).toMatchObject({ env: "payments/prod", open: "controls", phase: "after", check: "keyless" });
		const bad = readView(new URLSearchParams("open=nope&phase=x&check=y&mode=z"));
		expect(bad).toMatchObject({ open: null, phase: "before", check: null, driftMode: "detail", fromHistory: false });
	});

	it("an environment is named by project slug (else id) and environment name", () => {
		expect(envParam(row())).toBe("payments/prod");
		expect(envParam(row({ projectSlug: null }))).toBe("p1/prod");
	});

	it("selecting and opening clear every window param first, so no stale step survives", () => {
		const closed = closePatch();
		for (const key of ["open", "phase", "check", "mode", "job", "from"]) expect(closed[key]).toBeNull();
		expect(selectPatch("billing/prod")).toMatchObject({ env: "billing/prod", open: null, phase: null });
		expect(openPatch("exception", { job: "j1" })).toMatchObject({ open: "exception", job: "j1", phase: null });
	});
});

describe("check-names — one map of plain-language checks", () => {
	it("every cloud's control maps to the same check, case-insensitively", () => {
		expect(["KEYLESS-001", "GCP-KEYLESS-001", "AZURE-KEYLESS-001", "ali-keyless-001"].map(checkKey)).toEqual([
			"keyless",
			"keyless",
			"keyless",
			"keyless",
		]);
		expect(checkKey("HCLOUD-FW-001")).toBe("fw");
		expect(checkKey("HCLOUD-NET-001")).toBe("ssh");
		expect(checkKey("UNKNOWN-1")).toBeNull();
		expect(controlsOf("fed")).toContain("OIDC-001");
	});

	it("narrows URL values and clouds", () => {
		expect(isCheckKey("lp")).toBe(true);
		expect(isCheckKey("matches")).toBe(false);
		expect(isCheckKey(null)).toBe(false);
		expect(todoCloud("hetzner")).toBe("hetzner");
		expect(todoCloud("mixed")).toBe("other");
		expect(todoCloud(null)).toBe("other");
	});
});
