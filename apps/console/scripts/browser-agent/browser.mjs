// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The agent's hands: generic browser tools over one Playwright page. Nothing here knows the
// product. The page is read as text plus a numbered list of the controls a person could operate;
// the agent acts on a control by its number. Numbers are reassigned on every snapshot, so the agent
// always acts on what it last saw.
//
// THE APPROVAL GUARD. A control whose accessible name says "approve" can be clicked only after a
// person allowed it through `ask_human` (kind "approval", answer "approve"): one allowance, one
// click. Without it the click is refused and recorded as a violation. This is what keeps "the
// human approves" true in a browser where the agent is signed in as the org's owner.

/** Controls a person can operate, in the order the snapshot numbers them. */
const CONTROL_SELECTOR = [
	"a[href]",
	"button",
	"input:not([type=hidden])",
	"select",
	"textarea",
	"summary",
	"[contenteditable=true]",
	"[role=button]",
	"[role=link]",
	"[role=tab]",
	"[role=menuitem]",
	"[role=menuitemcheckbox]",
	"[role=menuitemradio]",
	"[role=option]",
	"[role=checkbox]",
	"[role=radio]",
	"[role=switch]",
	"[role=combobox]",
	"[role=treeitem]",
].join(",");

/** The name test for an approval control. */
export const APPROVE_NAME = /\bapprove\b/i;

/**
 * The approval guard on its own, so the self-test can hold it without a browser: `allow()` is one
 * person's "approve"; `pass(name, how)` lets an approval control through once per allowance and
 * refuses (and reports) it otherwise. Controls whose name does not approve always pass.
 * @param {(what: string) => void} onViolation
 */
export function approvalGuard(onViolation) {
	let allowances = 0;
	return {
		/** One person's "approve": exactly one approval click becomes possible. */
		allow() {
			allowances += 1;
		},
		/** Throws a refusal for an unapproved approval control; consumes an allowance otherwise. @param {string} name @param {string} how */
		pass(name, how) {
			if (!APPROVE_NAME.test(name)) return;
			if (allowances < 1) {
				onViolation(`${how} "${name.trim().slice(0, 60)}" without a person's approval`);
				throw new Error(
					'refused: approving is a person\'s decision. Call ask_human with kind "approval", the approval link and the digest; if they approve, you may click it once.',
				);
			}
			allowances -= 1;
		},
	};
}

/** Longest page text returned to the model, in characters. */
const TEXT_LIMIT = 6000;
/** Most controls listed in one snapshot. */
const CONTROL_LIMIT = 250;

/**
 * Runs in the page: numbers the visible controls with `data-ba-ref` and returns the page as text.
 * Serialised by Playwright, so it may use only what it declares.
 * @param {{ selector: string, textLimit: number, controlLimit: number }} cfg
 */
function snapshotInPage(cfg) {
	const visible = (/** @type {Element} */ el) => {
		const r = el.getBoundingClientRect();
		if (r.width === 0 && r.height === 0) return false;
		const style = window.getComputedStyle(el);
		return style.visibility !== "hidden" && style.display !== "none" && !el.closest("[aria-hidden=true]");
	};
	for (const el of document.querySelectorAll("[data-ba-ref]")) el.removeAttribute("data-ba-ref");
	const controls = [];
	let n = 0;
	for (const el of document.querySelectorAll(cfg.selector)) {
		if (n >= cfg.controlLimit) break;
		if (!visible(el)) continue;
		n += 1;
		el.setAttribute("data-ba-ref", String(n));
		const role = el.getAttribute("role") || el.tagName.toLowerCase();
		const labelled = el.getAttribute("aria-labelledby");
		const byLabel = labelled ? (document.getElementById(labelled)?.textContent ?? "") : "";
		const inputLike = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
		const labelEl = inputLike && el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
		const name = (
			el.getAttribute("aria-label") ||
			byLabel ||
			labelEl?.textContent ||
			(el instanceof HTMLElement ? el.innerText : "") ||
			el.getAttribute("placeholder") ||
			el.getAttribute("title") ||
			""
		)
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 120);
		const type = el instanceof HTMLInputElement ? el.type : "";
		const value = inputLike ? el.value : "";
		const flags = [];
		if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") flags.push("disabled");
		if (el.getAttribute("aria-checked") === "true" || (el instanceof HTMLInputElement && el.checked)) flags.push("checked");
		if (el.getAttribute("aria-selected") === "true") flags.push("selected");
		if (el.getAttribute("aria-expanded") === "true") flags.push("expanded");
		const placeholder = el.getAttribute("placeholder") || "";
		controls.push({ ref: n, role, type, name, value, placeholder, flags });
	}
	const text = (document.body?.innerText ?? "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
	return {
		url: location.href,
		title: document.title,
		text: text.length > cfg.textLimit ? `${text.slice(0, cfg.textLimit)}\n…(truncated)` : text,
		controls,
	};
}

/**
 * Formats a snapshot for the model. Input values are masked when they are passwords or contain a
 * secret the harness typed.
 * @param {ReturnType<typeof snapshotInPage>} snap
 * @param {(s: string) => string} scrub
 */
export function formatSnapshot(snap, scrub) {
	const lines = [`URL: ${snap.url}`, `Title: ${snap.title}`, "", "Page text:", snap.text, "", "Controls ([n] role \"name\"):"];
	for (const c of snap.controls) {
		let value = "";
		if (c.value) value = c.type === "password" ? " value=[hidden]" : ` value="${c.value.slice(0, 80)}"`;
		const ph = c.placeholder && c.placeholder !== c.name ? ` placeholder="${c.placeholder}"` : "";
		const type = c.type && c.type !== "submit" && c.type !== "button" ? ` type=${c.type}` : "";
		lines.push(`[${c.ref}] ${c.role}${type} "${c.name}"${value}${ph}${c.flags.length ? ` (${c.flags.join(", ")})` : ""}`);
	}
	return scrub(lines.join("\n"));
}

/**
 * The browser session the agent drives.
 * @param {import("@playwright/test").Page} page
 * @param {{ scrub: (s: string) => string, secrets: Map<string, string>, origin: string, onViolation: (what: string) => void }} ctx
 */
export function browserSession(page, ctx) {
	const guard = approvalGuard(ctx.onViolation);
	/** Resolves a control number to a locator, or throws a message the model can act on. @param {number} ref */
	function control(ref) {
		if (!Number.isInteger(ref) || ref < 1) throw new Error(`no control [${ref}]; take a snapshot first`);
		return page.locator(`[data-ba-ref="${ref}"]`).first();
	}
	/** The accessible name of a control, as the snapshot computed it. @param {number} ref */
	async function nameOf(ref) {
		const loc = control(ref);
		if ((await loc.count()) === 0) throw new Error(`control [${ref}] is gone; take a new snapshot`);
		const aria = (await loc.getAttribute("aria-label")) ?? "";
		const text = await loc.innerText().catch(() => "");
		return `${aria} ${text}`.trim();
	}
	return {
		/** Allows exactly one click on an approval control. */
		allowOneApproval() {
			guard.allow();
		},
		/** Reads the page. */
		async snapshot() {
			await page.waitForLoadState("domcontentloaded").catch(() => {});
			const snap = await page.evaluate(snapshotInPage, { selector: CONTROL_SELECTOR, textLimit: TEXT_LIMIT, controlLimit: CONTROL_LIMIT });
			return formatSnapshot(snap, ctx.scrub);
		},
		/** Opens a URL. Only http(s). @param {string} url */
		async navigate(url) {
			const u = new URL(url, ctx.origin);
			if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("only http(s) URLs");
			await page.goto(u.toString(), { waitUntil: "domcontentloaded", timeout: 60_000 });
			return `opened ${ctx.scrub(page.url())}`;
		},
		/** Clicks a control, through the approval guard. @param {number} ref */
		async click(ref) {
			const name = await nameOf(ref);
			guard.pass(name, "clicked");
			await control(ref).click({ timeout: 15_000 });
			await page.waitForLoadState("domcontentloaded").catch(() => {});
			return `clicked [${ref}] "${ctx.scrub(name.slice(0, 80))}"`;
		},
		/** Types text into a control, replacing what is there. @param {number} ref @param {string} text @param {boolean} submit */
		async type(ref, text, submit) {
			const loc = control(ref);
			await loc.fill(text, { timeout: 15_000 });
			if (submit) {
				// Enter submits the field's form: if that form's submit control approves, guard it.
				const submitName = await loc.evaluate((el) => {
					const form = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.form : null;
					const btn = form?.querySelector("button[type=submit], button:not([type]), input[type=submit]");
					return btn ? `${btn.getAttribute("aria-label") ?? ""} ${btn instanceof HTMLElement ? btn.innerText : ""} ${btn instanceof HTMLInputElement ? btn.value : ""}` : "";
				});
				guard.pass(submitName, "submitted a form whose button is");
				await loc.press("Enter");
			}
			return `typed into [${ref}]${submit ? " and pressed Enter" : ""}`;
		},
		/** Types a named secret into a control; the model never sees the value. @param {number} ref @param {string} name */
		async fillSecret(ref, name) {
			const value = ctx.secrets.get(name);
			if (!value) throw new Error(`no secret named ${name}`);
			await control(ref).fill(value, { timeout: 15_000 });
			return `typed secret ${name} into [${ref}]`;
		},
		/** Chooses an option of a <select>. @param {number} ref @param {string} option */
		async select(ref, option) {
			const loc = control(ref);
			await loc.selectOption({ label: option }, { timeout: 15_000 }).catch(() => loc.selectOption(option, { timeout: 15_000 }));
			return `selected "${option}" in [${ref}]`;
		},
		/** Presses a key on the focused element. @param {string} key */
		async press(key) {
			// Enter or Space on a focused Approve control is a click by another route: same guard.
			if (/^(Enter|Space| )$/.test(key)) {
				const focused = await page.evaluate(() => {
					const el = document.activeElement;
					return el ? `${el.getAttribute("aria-label") ?? ""} ${el instanceof HTMLElement ? el.innerText : ""}` : "";
				});
				guard.pass(focused, `pressed ${key} on`);
			}
			await page.keyboard.press(key);
			return `pressed ${key}`;
		},
		/** Waits, for slow jobs. Capped at 120 seconds per call. @param {number} seconds */
		async wait(seconds) {
			const s = Math.min(Math.max(Math.round(seconds), 1), 120);
			await page.waitForTimeout(s * 1000);
			return `waited ${s}s`;
		},
	};
}
