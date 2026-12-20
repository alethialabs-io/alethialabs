// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The run's ledger: every action, every human intervention, every refusal, and the verdict that is
// computed from them. Pure: no browser, no model, no network, so the self-test can hold it exactly.

/** The human interventions the beta bar plans for. Any other kind is unplanned. */
export const PLANNED_KINDS = new Set(["sign_in_code", "approval"]);

/** The bar: at most this many human interventions in one run (programme-2027 §4, "≤ 2 human clicks"). */
export const DEFAULT_MAX_HUMAN = 2;

/**
 * Replaces every secret value with a named marker. Values shorter than 8 characters are not
 * scrubbed (they would match ordinary words) and are refused at load time instead.
 * @param {string} text
 * @param {Map<string, string>} secrets name → value
 * @returns {string}
 */
export function scrub(text, secrets) {
	let out = String(text);
	for (const [name, value] of secrets) {
		if (value && value.length >= 8) out = out.split(value).join(`[REDACTED:${name}]`);
	}
	return out;
}

/** Collects what a run did; `verdict()` turns it into pass or fail with the reasons. */
export class Ledger {
	/** @param {{ maxHuman?: number }} [opts] */
	constructor(opts = {}) {
		this.maxHuman = opts.maxHuman ?? DEFAULT_MAX_HUMAN;
		/** @type {{ t: string, tool: string, ok: boolean }[]} */
		this.actions = [];
		/** @type {{ t: string, kind: string, planned: boolean, by: string, reason: string }[]} */
		this.interventions = [];
		/** @type {{ t: string, what: string }[]} */
		this.violations = [];
		/** @type {{ jobId: string, digest: string, verifyResult: string, orgSlug: string } | null} */
		this.receipt = null;
		/** @type {{ checked: boolean, matched: boolean, detail: string }} */
		this.oracle = { checked: false, matched: false, detail: "not checked" };
		/** @type {{ ran: boolean, leftover: number, deleted: number, detail: string }} */
		this.teardown = { ran: false, leftover: -1, deleted: 0, detail: "not run" };
		/** @type {string | null} */
		this.stopped = null;
	}

	/** Records one browser or harness action. @param {string} tool @param {boolean} ok */
	action(tool, ok) {
		this.actions.push({ t: new Date().toISOString(), tool, ok });
	}

	/**
	 * Records one human intervention. Every one counts toward the bar, planned or not.
	 * @param {string} kind @param {string} by who answered @param {string} reason the agent's stated reason
	 */
	human(kind, by, reason) {
		this.interventions.push({ t: new Date().toISOString(), kind, planned: PLANNED_KINDS.has(kind), by, reason });
	}

	/** Records an action the harness refused (the agent tried to approve its own request). @param {string} what */
	violation(what) {
		this.violations.push({ t: new Date().toISOString(), what });
	}

	/**
	 * The verdict. A pass needs every one of: a reported receipt, the independent oracle matching
	 * it, interventions within the bar, no refused self-approval, the run not stopped early, and a
	 * teardown that ran and left nothing standing.
	 * @returns {{ verdict: "pass" | "fail", reasons: string[] }}
	 */
	verdict() {
		const reasons = [];
		if (this.stopped) reasons.push(`stopped: ${this.stopped}`);
		if (!this.receipt) reasons.push("the agent reported no receipt");
		else if (!this.oracle.checked || !this.oracle.matched) reasons.push(`receipt not confirmed by the console: ${this.oracle.detail}`);
		if (this.interventions.length > this.maxHuman)
			reasons.push(`${this.interventions.length} human interventions, the bar is ≤ ${this.maxHuman}`);
		if (this.violations.length > 0) reasons.push(`${this.violations.length} refused self-approval attempt(s)`);
		if (!this.teardown.ran) reasons.push("teardown did not run");
		else if (this.teardown.leftover !== 0) reasons.push(`teardown left ${this.teardown.leftover} resource(s): ${this.teardown.detail}`);
		return { verdict: reasons.length === 0 ? "pass" : "fail", reasons };
	}

	/**
	 * The verdict document written as verdict.json.
	 * @param {Record<string, string | number | boolean | null>} meta run metadata (url, model, build, run id)
	 */
	toJSON(meta) {
		const { verdict, reasons } = this.verdict();
		return {
			...meta,
			verdict,
			reasons,
			receiptJobId: this.receipt?.jobId ?? null,
			receiptDigest: this.receipt?.digest ?? null,
			verifyResult: this.receipt?.verifyResult ?? null,
			orgSlug: this.receipt?.orgSlug ?? null,
			oracle: this.oracle,
			humanInterventions: this.interventions.length,
			unplannedInterventions: this.interventions.filter((i) => !i.planned).length,
			interventions: this.interventions,
			violations: this.violations,
			actions: this.actions.length,
			failedActions: this.actions.filter((a) => !a.ok).length,
			teardown: this.teardown,
		};
	}
}
