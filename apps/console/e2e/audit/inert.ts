// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// R8 — EVERY ENABLED CONTROL DOES SOMETHING. The measurement, without the spec around it.
//
// "Nothing is just sitting there" is a claim about the product that nothing measured until #4277.
// This module activates a route's enabled controls one at a time and asks whether ANYTHING
// observable happened within `EFFECT_WINDOW_MS`. `inert.spec.ts` owns the route loop, the budget
// and the recording; everything here is a pure-ish function of a page.
//
// ── IT NEVER PRESSES A CONFIRM ──────────────────────────────────────────────────────────────────
//
// The rule is the same one `destructive.spec.ts` carries, and it is enforced rather than promised.
// `activate()` REFUSES to click while a dialog or an alertdialog is open, and a confirm button
// exists nowhere else — so no click this module makes can ever be the second one, the one inside a
// confirmation. A MENU is deliberately not in that refusal (it holds no confirm, and R8 has to be
// able to activate the depth-1 items of a menu it opened). The only keys pressed inside any overlay
// are Escape.
//
// A control REGISTERED in `apps/console/destructive-actions.yaml` is still activated, because its
// declared confirmation IS its effect and #4266 already proves the confirmation is real. A control
// whose accessible name reads destructive and that the ledger does NOT know about is never
// activated — it is recorded FAIL `unregistered-destructive`, the live twin of the static census.
//
// ── WHAT THIS CAN AND CANNOT SEE — READ THIS BEFORE QUOTING AN R8 SCORE ──────────────────────────
//
// R8 IS A LIVE PREDICATE, SO IT SCORES ONLY WHAT THE FIXTURE RENDERS. A control behind a
// conditional the audit's empty organisation never reaches — a row action that needs a failed
// deployment, a button gated on a plan the run does not buy — is not measured, not failed, and not
// counted anywhere. It is INVISIBLE to this instrument and will stay invisible however many times
// the leg runs, because a live pass cannot enumerate a subtree that never mounted. That bound is
// stated here, in RUBRIC.md and in the route's own evidence (`enumeratedFrom`), so that "R8 passed"
// is never read as "every control in the console does something". Closing it needs a STATIC
// matcher over the handlers, which is a different instrument and a different unit.
//
// ITS ERRORS ARE BIASED TOWARD PASS, deliberately. Seven of the eight effects are attributable to the
// click (a navigation, a new overlay, an aria flip on the control itself, the control rewriting its
// own label, a toast, a download, a request the route was quiet enough for). The eighth — a DOM
// mutation anywhere inside `<main>` —
// is not: an async re-render provoked by the PREVIOUS control can land inside this control's
// window. It is therefore checked LAST, after every attributable signal, and the page is
// re-navigated after any control that moved the DOM so that the contamination cannot accumulate. A
// false PASS costs a missed inert button; a false FAIL costs a lane chasing a control that works.
//
// THE NETWORK SIGNAL IS EARNED PER ROUTE, NOT ASSUMED. A Next console prefetches, revalidates and
// polls on its own. On a route that chatters, "a request happened" is true of every control and of
// no control, so `measureQuiescence()` watches the route for one window BEFORE anything is clicked
// and disables the signal when the page was not quiet. Without that, R8 passes vacuously on every
// page with a poll on it — which is the whole failure this predicate exists to catch, reproduced
// inside the instrument.

import type { Locator, Page } from "@playwright/test";

/** The window an effect must appear in. RUBRIC.md R8 states it; nothing here may soften it. */
export const EFFECT_WINDOW_MS = 1_000;

/** How often the window is sampled. An effect that fires at 40ms should not cost a full second. */
const POLL_MS = 50;

/**
 * The most polls one in-window aria read may spend waiting for its element. Enough to absorb a slow
 * read of a node that is still there; short enough that a node the click removed cannot consume the
 * window and starve the url, overlay and toast checks of their turns.
 */
const ARIA_READ_POLLS = 4;

/**
 * The longest a single element read may wait for its element.
 *
 * `locator.evaluate` AUTO-WAITS for the element to exist, and without a timeout it waits for the
 * whole test's. Every read here is of a control that was just counted or just clicked, and the
 * click is what removes it: a navigation or a re-render detaches the nth node, the read then waits
 * the test out, and the `.catch(() => null)` written to absorb exactly that never fires. Bounding
 * the read is what makes the catch reachable.
 */
const READ_TIMEOUT_MS = EFFECT_WINDOW_MS;

/**
 * Overlay layers, as the console's own primitives render them.
 *
 * `[data-slot$="-content"]` catches every shadcn/base-ui layer by construction; the four roles
 * catch a layer built by hand. Both halves are needed: the slot alone misses a raw `role="dialog"`,
 * and the roles alone miss a popover that names no role at all.
 */
const OVERLAY_SELECTOR = '[data-slot$="-content"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/**
 * A CONFIRMATION is open. `activate()` refuses to click while one of these is on screen.
 *
 * Deliberately narrower than `MODAL_SELECTOR`: a confirm button lives in a dialog or an
 * alertdialog, never in a menu, and R8 must still be able to activate the depth-1 items of a menu
 * it opened. Keeping menus out of the refusal is what lets the menu pass exist at all; keeping
 * dialogs in it is what makes "never presses a confirm" a property of the code.
 */
const CONFIRM_SELECTOR = '[data-slot="alert-dialog-content"], [role="alertdialog"], [role="dialog"]';

/** Anything `recover()` must close before the next control is activated. */
const MODAL_SELECTOR = `${CONFIRM_SELECTOR}, [role="menu"]`;

/**
 * Overlays, MINUS menus — the basis a menu item's effect is measured against.
 *
 * Every menu primitive in this console closes its menu when an item is activated, whatever the item
 * does, so counting the open menu would make "the menu closed and a dialog opened" arithmetic to
 * zero and report a working item as inert.
 */
export const OVERLAY_SELECTOR_WITHOUT_MENUS = '[data-slot$="-content"]:not([role="menu"]), [role="dialog"], [role="alertdialog"], [role="listbox"]';

/**
 * A toast, either polite or assertive — and a sonner toast, which carries neither role.
 *
 * Every toast in this console is sonner's (`toast.*` from "sonner"). Sonner announces through an
 * `aria-live` region on its `<section>` and renders each toast as an `<li data-sonner-toast>` with no
 * `role` at all, outside `<main>` — so neither the role match nor the `main` mutation observer saw
 * one, and a control whose effect IS a toast ("Describe what you want to run first." on `~/new`'s
 * Design with the agent) read as inert (#4996). Counting the live region instead would not do: it
 * is mounted once for the page's life, so its count never rises.
 */
export const STATUS_SELECTOR = '[role="status"], [role="alert"], [data-sonner-toast]';

/** What {@link STATUS_SELECTOR} was before #4996 — the self-test proves the toast arm fails on it. */
export const STATUS_SELECTOR_WITHOUT_SONNER = '[role="status"], [role="alert"]';

/**
 * The verbs that make an accessible name read as destructive.
 *
 * MIRRORED FROM `scripts/check-destructive-actions.mjs`'s `DESTRUCTIVE_VERB`, which is the ONE
 * definition of "this verb destroys something" in the repo. A second hand-kept list is exactly what
 * stops matching silently, so `audit-report.mjs --self-test` parses this array out of this file and
 * asserts it is the census's alternation, verb for verb. Add a verb THERE.
 */
export const DESTRUCTIVE_VERBS = [
	"delete",
	"remove",
	"destroy",
	"revoke",
	"cancel",
	"detach",
	"disconnect",
	"reject",
	"unshare",
	"suspend",
] as const;

/**
 * The verbs that must carry an OBJECT before a NAME reads as destructive.
 *
 * The census matches IDENTIFIERS and requires a capital after the verb (`cancelSubscription`, never
 * the bare word). A name has no such shape, and one verb in the list above is also the universal
 * escape hatch: "Cancel" is what every form and every dialog calls its way out. Treating a bare
 * "Cancel" as an unregistered destructive control would file a FAIL against every form in the
 * console — a blind counter manufacturing work — so the bare form is excluded and the form with an
 * object ("Cancel subscription", "Cancel this run") is not.
 *
 * "Delete" is NOT in here, and the difference is measured: `SettingsDangerRow`
 * (`components/settings/settings-ui.tsx`) labels every destructive button just "Delete" and puts
 * the subject in an unassociated `<div>`. A bare "Delete" is a real destructive control in this
 * console; a bare "Cancel" never is.
 */
const BARE_VERB_IS_BENIGN = ["cancel"] as const;

/**
 * The ONE control this instrument may not press, and the reason stated in full.
 *
 * Signing out revokes the run's session server-side. Every verdict recorded after it would be a
 * measurement of the sign-in page wearing the route's name — a true assertion about the wrong
 * thing, recorded 39 more times. So the shell's sign-out is enumerated, counted and recorded as
 * NOT ACTIVATED with this reason; it is never scored PASS and never scored FAIL.
 *
 * It is ONE pattern, spelled out, because an exclusion list is the thing that grows quietly until
 * the predicate measures nothing. Anything else that wants to be here needs its own sentence.
 */
const SESSION_ENDING_NAME = /^(sign|log)\s?out$/i;

/** Whether activating this control would end the run's own session. */
export function endsTheSession(name: string): boolean {
	return SESSION_ENDING_NAME.test(normalise(name));
}

/** What a control is, and where it was enumerated from. */
export interface EnumeratedControl {
	/** `button`, `link`, `menuitem` — the control's role, not its tag. */
	role: string;
	/** Accessible name, trimmed and collapsed. `(unnamed)` when the control offers none. */
	name: string;
	/** `main` · `chrome` (the shell, measured once) · `menu` (a depth-1 item of an opened menu). */
	origin: "main" | "chrome" | "menu";
	/** Where to find it again after a re-navigation: the scope selector plus its index in it. */
	scope: string;
	index: number;
	/** For a menu item: the name of the control that opens its menu. */
	opener?: string;
}

/** A control that is present and NOT enabled. Not scored by R8; counted for a later R9. */
export interface DisabledControl {
	role: string;
	name: string;
	/**
	 * `aria-disabled` or `disabled`, and whether its `aria-describedby` RESOLVES to text saying why.
	 *
	 * A `title` does not count, and did until the review of #5000: `@repo/ui`'s Button carries
	 * `disabled:pointer-events-none` and menu items `data-[disabled]:pointer-events-none`, so a
	 * disabled control never gets the hover that would show its title, and a natively disabled button
	 * takes no focus. A title on one reaches nobody. Nor does an `aria-describedby` that names no
	 * element, or an empty one — the attribute is not the reason, the text it points at is.
	 */
	reason: "disabled-with-reason" | "disabled-no-reason";
}

/** A link that leaves the console. PASSes on a real `href`, and is never clicked. */
export interface ExternalLink {
	name: string;
	href: string;
}

/** Everything one enumeration pass found. */
export interface Enumeration {
	controls: EnumeratedControl[];
	disabled: DisabledControl[];
	external: ExternalLink[];
	/** False when the page rendered no `<main>` at all — a claim about the RUN, not the page. */
	hasMain: boolean;
}

/** What activating one control produced, or `null` when the window closed with nothing. */
export type Effect =
	| "navigation"
	| "overlay"
	| "aria-state"
	| "own-label"
	| "toast"
	| "download"
	| "new-tab"
	| "dom-mutation"
	| "network"
	| "already-current"
	| null;

/** One control's outcome. `effect: null` with no `excluded` is the FAIL R8 exists to find. */
export interface Observation {
	control: EnumeratedControl;
	effect: Effect;
	/** Set when the control was deliberately not activated, or could not be. */
	excluded?: "unregistered-destructive" | "opens-file-chooser" | "control-list-moved" | "session-ending";
	/** True when the page must be reloaded before the next control is activated. */
	dirtied: boolean;
	/**
	 * For a control with no effect: what was on top at its centre when it was clicked, when that was
	 * not the control. See `readHitTarget()`. Still a FAIL, because a person cannot reach the
	 * control either, but the cause is different from a missing handler.
	 */
	unreached?: string;
}

/** What a click at a control's centre would land on. */
export interface HitRead {
	/** True when the topmost element there is the control or inside it. */
	reached: boolean;
	/** The topmost element, described for a report: tag, id, and accessible label if any. */
	at: string;
}

/**
 * Ask the browser what is on top at the centre of `locator`, after scrolling it into view.
 *
 * R8 clicks with `force`, which skips Playwright's hit test and dispatches at the control's centre
 * whatever covers it. A control clipped by an `overflow: clip` ancestor, or covered by another
 * layer, then reads exactly like a button with no handler: nothing happens, not even a mutation.
 * The two have different fixes (layout against a missing handler), so a FAIL says which it was.
 */
export async function readHitTarget(locator: Locator): Promise<HitRead> {
	await locator.scrollIntoViewIfNeeded({ timeout: READ_TIMEOUT_MS }).catch(() => {});
	return locator.evaluate(
		(el) => {
			const box = el.getBoundingClientRect();
			const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
			if (top === null) return { reached: false, at: "nothing: the centre is outside the viewport" };
			const label = top.getAttribute("aria-label");
			const at = `${top.tagName.toLowerCase()}${top.id ? `#${top.id}` : ""}${label ? ` "${label}"` : ""}`;
			return { reached: top === el || el.contains(top), at };
		},
		undefined,
		{ timeout: READ_TIMEOUT_MS },
	);
}

/** Collapse whitespace so a two-line button label is one name. */
function normalise(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * A control's accessible name, in the order the accname algorithm reads it: `aria-label` first,
 * then the text content.
 *
 * It read the TEXT first, and that inverted the one case where the two differ on purpose. The
 * project danger row renders `<button aria-label="Delete project">Delete</button>` — the visible
 * word is short because the row's title sits beside it, and the label carries the object. R8 read
 * "Delete", found no ledger entry by that name, and filed `unregistered-destructive` against a
 * control `destructive-actions.yaml` declares as `project.delete` (#4939). Playwright's `getByRole`,
 * which `destructive.spec.ts` drives the same entry with, reads "Delete project" — so the two
 * instruments disagreed about one button's name. `aria-labelledby` is not resolved here; no control
 * this instrument enumerates carries one today, and it would need the referenced node's text.
 */
export function accessibleName(ariaLabel: string | null, text: string): string {
	return normalise(ariaLabel ?? "") || normalise(text) || "(unnamed)";
}

/** What R8 treats as an activatable control, before any enabled/visible filtering. */
const CONTROL_PARTS = ["button", "a[href]", '[role="menuitem"]', '[role="button"]'] as const;

/**
 * The control selector for one scope, built ONCE and DISTRIBUTED over the scope's parts.
 *
 * Two reasons this is a function rather than a template literal at each call site:
 *
 *  1. `enumerateControls()` and `resolve()` must ask the same question, or an index means two
 *     different things on the two sides of a re-navigation — the exact attribution failure
 *     `resolve()`'s name re-read exists to catch, reintroduced by a copy-pasted selector.
 *  2. A SCOPE CAN ITSELF BE A LIST, and naive interpolation silently measures the wrong thing. The
 *     chrome's scope is `header, aside`; `` `${scope} button` `` expands to `header, aside button`,
 *     which CSS reads as "every `<header>` element, or every button inside an `<aside>`" — so the
 *     header's own buttons vanish and the `<header>` element itself is enumerated as a control. The
 *     shell chrome would have been measured as one unnamed control and nothing else, and the pass
 *     would have looked like it worked.
 *
 * Exported so the property can be asserted against a real DOM rather than against the string this
 * returns. A test that pins the rendering is a test of `join(", ")`; the assertion that matters is
 * "both halves of a list scope are enumerated, and no container element is" — which is what
 * `predicate-selftest.spec.ts` asks of `enumerateControls()` on a `header`/`aside`/`main` page.
 */
export function controlSelector(scope: string): string {
	return scope
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean)
		.flatMap((part) => CONTROL_PARTS.map((control) => `${part} ${control}`))
		.join(", ");
}

/**
 * THE ONE PLACE THAT DECIDES A CONTROL IS NOT CLICKED. Returns the reason, or `null` to activate.
 *
 * Both loops in `inert.spec.ts` — the route's controls and a menu's depth-1 items — ask this, and
 * they ask it BEFORE they resolve a locator, which is what makes "the unregistered destructive
 * control is never activated" a property of the control flow rather than of two matching `if`s.
 *
 * It is one function because it was two. The rule was written out in `driveControls()` and again in
 * `driveMenus()`, and a rule with two renderers is a rule whose next fix reaches one of them: a verb
 * added to the menu loop and not to the route loop would silently start CLICKING a delete the
 * ledger does not declare, and nothing in the report would say so. `interactionControl()` drives
 * this function in both directions, so the arm cannot pass by never firing.
 *
 * `isRegistered` is injected rather than imported: the ledger reader is a subprocess that only the
 * spec can run, and the positive control has to be able to answer the question both ways.
 *
 * @param name the control's accessible name
 * @param isRegistered whether `destructive-actions.yaml` declares this control on this route
 */
export function preActivationExclusion(name: string, isRegistered: boolean): "session-ending" | "unregistered-destructive" | null {
	if (endsTheSession(name)) return "session-ending";
	// A REGISTERED destructive control IS activated: its declared confirmation is its effect, and
	// #4266 already proves that confirmation is real. `activate()` then refuses to click anything
	// while that dialog is open, so the confirm inside it is unreachable by construction.
	if (namesDestructiveAction(name) && !isRegistered) return "unregistered-destructive";
	return null;
}

/**
 * Whether an accessible name reads as destructive.
 *
 * Word-boundary anchored at the front so `undelete` and `cancellation` do not match, and the bare
 * form of an ambiguous verb is refused — see `BARE_VERB_IS_BENIGN`.
 */
export function namesDestructiveAction(name: string): boolean {
	const words = normalise(name).toLowerCase().split(/[^a-z]+/).filter(Boolean);
	const verbAt = words.findIndex((w) => (DESTRUCTIVE_VERBS as readonly string[]).includes(w));
	if (verbAt === -1) return false;
	const verb = words[verbAt];
	if (!(BARE_VERB_IS_BENIGN as readonly string[]).includes(verb)) return true;
	// An ambiguous verb needs an object after it: "Cancel subscription" yes, "Cancel" no.
	return words.length > verbAt + 1;
}

/**
 * Whether a link stays inside the console.
 *
 * Resolved against the PAGE's own origin, never a hardcoded production host — the audit runs
 * against `localhost`, so a constant base would read `https://alethialabs.io/pricing` as internal
 * and CLICK it, navigating the run off the app it is measuring.
 *
 * An unparseable href or page URL answers false — "external" — which fails toward PASS (the link
 * is never clicked, and passes on its href). A page at an opaque origin (`about:blank`, `data:`)
 * therefore reads every absolute-path link as external, silently: nothing records that route as
 * NOT MEASURED. The selftest avoids it by serving its fixture from a real origin.
 */
export function isSameOrigin(href: string, pageUrl: string): boolean {
	try {
		return new URL(href, pageUrl).origin === new URL(pageUrl).origin;
	} catch {
		return false;
	}
}

/** A link that goes nowhere — `href="#"`, `href=""`, a bare `javascript:` — is not a navigation. */
function isVoidHref(href: string): boolean {
	const h = href.trim();
	return h === "" || h === "#" || h.toLowerCase().startsWith("javascript:");
}

/**
 * Enumerate the enabled controls inside `scope`, plus the disabled and external ones beside them.
 *
 * `scope` is a CSS selector — `main` for the page, the shell chrome selector for the chrome, an
 * opened menu for its depth-1 items. The returned controls carry their scope and index rather than
 * a `Locator`, because the page is re-navigated between activations and a handle does not survive
 * that; `resolve()` turns one back into a locator and CHECKS the name still matches.
 */
export async function enumerateControls(page: Page, scope: string, origin: EnumeratedControl["origin"]): Promise<Enumeration> {
	const hasMain = (await page.locator("main").count()) > 0;
	const nodes = page.locator(controlSelector(scope));
	const count = await nodes.count();
	const controls: EnumeratedControl[] = [];
	const disabled: DisabledControl[] = [];
	const external: ExternalLink[] = [];
	for (let index = 0; index < count; index += 1) {
		const node = nodes.nth(index);
		const probed = await node
			.evaluate((el) => {
				const style = window.getComputedStyle(el);
				const rect = el.getBoundingClientRect();
				return {
					tag: el.tagName.toLowerCase(),
					role: el.getAttribute("role"),
					href: el.getAttribute("href"),
					ariaDisabled: el.getAttribute("aria-disabled"),
					nativeDisabled: el.hasAttribute("disabled"),
					// The text `aria-describedby` resolves to, "" when it names nothing that exists. Hidden
					// nodes count: a description may reference a visually hidden one (DisabledReason).
					description: (el.getAttribute("aria-describedby") ?? "")
						.split(/\s+/)
						.map((id) => (id === "" ? "" : (document.getElementById(id)?.textContent ?? "")))
						.join(" ")
						.trim(),
					ariaLabel: el.getAttribute("aria-label"),
					text: el.textContent ?? "",
					visible: style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0,
					// An `inert` subtree cannot be clicked, focused or found by assistive tech: the
					// browser removes it from the interaction model outright. The message scroller's
					// "Scroll to latest" is rendered `inert` (and faded out) whenever there is nothing
					// to scroll to, and R8 used to click it and call the silence a finding (#4939).
					inert: el.closest("[inert]") !== null,
				};
			}, undefined, { timeout: READ_TIMEOUT_MS })
			.catch(() => null);
		// A node that vanished between `count()` and the read is a page still settling, not a
		// finding. It is skipped rather than recorded, and the route's `enumerated` count says so.
		if (probed === null || !probed.visible || probed.inert) continue;

		const role = probed.role ?? (probed.tag === "a" ? "link" : "button");
		const name = accessibleName(probed.ariaLabel, probed.text);

		if (probed.nativeDisabled || probed.ariaDisabled === "true") {
			disabled.push({
				role,
				name,
				reason: probed.description !== "" ? "disabled-with-reason" : "disabled-no-reason",
			});
			continue;
		}
		if (probed.tag === "a" && probed.href !== null) {
			// An external link PASSES on a real href and is NEVER clicked: activating it navigates
			// the run out of the console, and what it would prove — that the destination exists —
			// is not R8's question.
			if (!isSameOrigin(probed.href, page.url())) {
				if (!isVoidHref(probed.href)) external.push({ name, href: probed.href });
				continue;
			}
			// A same-origin `href="#"` is a link that goes nowhere. It stays in `controls`: that is
			// precisely the inert control R8 is looking for, and it must be activated to find out
			// whether a handler does the work the href does not.
		}
		controls.push({ role, name, origin, scope, index });
	}
	return { controls, disabled, external, hasMain };
}

// ── readiness: enumerate the page, not its loading state (#4980) ─────────────────────────────────
//
// R8 used to enumerate the moment `domcontentloaded` fired. On a streamed route that is often the
// route's `loading.tsx` — a column of `Skeleton`s with nothing to press — and the run then recorded
// N/A `no-enabled-controls` against `~/runners` and `[project]/architecture`, whose previous run on
// the SAME head had found 18 and 6 controls there. An N/A is a claim about the PAGE; "it had not
// loaded yet" is a claim about the RUN, and belongs in NOT MEASURED.

/** One look at `main`: how many enabled controls it offers, and whether it says it is still loading. */
export interface ReadinessRead {
	hasMain: boolean;
	/** Visible, enabled, non-`inert` controls — the same parts `enumerateControls()` scores. */
	controls: number;
	/** `main` or anything in it is `aria-busy="true"`. */
	busy: boolean;
	/** Visible `data-slot="skeleton"` placeholders — a `loading.tsx` or a pending list. */
	skeletons: number;
}

/** Reads a page must hold still for before it counts as loaded: a page WITH controls, and one without. */
export const READY_STABLE_READS = { withControls: 2, empty: 6 } as const;

/** How often readiness is sampled. */
export const READY_POLL_MS = 250;

/** Whether this read is of a page that says it is still loading (or has no `main` yet). */
export function isLoadingRead(read: ReadinessRead): boolean {
	return !read.hasMain || read.busy || read.skeletons > 0;
}

/**
 * Whether a sequence of reads (oldest first) ends on a LOADED page: the last few reads are all not
 * loading and agree on the control count. A page offering nothing must hold still for longer
 * (`READY_STABLE_READS.empty`) than one offering controls, because "nothing yet" and "nothing"
 * look identical in any single read and differ only in whether they last.
 */
export function hasSettled(reads: readonly ReadinessRead[]): boolean {
	const last = reads.at(-1);
	if (last === undefined) return false;
	const need = last.controls > 0 ? READY_STABLE_READS.withControls : READY_STABLE_READS.empty;
	if (reads.length < need) return false;
	const tail = reads.slice(-need);
	return tail.every((r) => !isLoadingRead(r) && r.controls === last.controls);
}

/** The outcome of waiting: whether the page settled, and the last thing seen. */
export interface Readiness {
	settled: boolean;
	last: ReadinessRead;
	waitedMs: number;
}

/** One readiness read of `main`. */
async function readReadiness(page: Page): Promise<ReadinessRead> {
	const selector = controlSelector("main");
	return page
		.evaluate((sel) => {
			const main = document.querySelector("main");
			const shown = (el: Element) => {
				const style = window.getComputedStyle(el);
				const r = el.getBoundingClientRect();
				return style.visibility !== "hidden" && style.display !== "none" && r.width > 0 && r.height > 0;
			};
			if (main === null) return { hasMain: false, controls: 0, busy: false, skeletons: 0 };
			const controls = [...document.querySelectorAll(sel)].filter(
				(el) => shown(el) && el.closest("[inert]") === null && !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true",
			).length;
			return {
				hasMain: true,
				controls,
				busy: main.matches('[aria-busy="true"]') || main.querySelector('[aria-busy="true"]') !== null,
				skeletons: [...main.querySelectorAll('[data-slot="skeleton"]')].filter(shown).length,
			};
		}, selector)
		.catch(() => ({ hasMain: false, controls: 0, busy: false, skeletons: 0 }));
}

/**
 * The readiness budget for a route's FIRST load. A route that has not settled inside it is recorded
 * NOT MEASURED `page-not-ready` as a whole and is not driven (#4980): every later re-navigation
 * would pay the same budget again, and 60 of them overrun the leg's 120 s per-route test timeout —
 * a Playwright timeout in place of a verdict.
 */
export const ROUTE_READY_BUDGET_MS = 15_000;

/**
 * The readiness budget for a RE-navigation, after a control dirtied the page. The route already
 * settled once, so this only has to outlast a warm reload; a re-navigation that does not settle in
 * it throws `PageNotReady` and the route stops there. That bounds a route's readiness spend at
 * `ROUTE_READY_BUDGET_MS` plus ONE of these, however many controls it has.
 */
export const RENAVIGATION_READY_BUDGET_MS = 3_000;

/**
 * Wait until the page in front of R8 is the page, not its loading state: `load`, then `hasSettled()`
 * over reads `READY_POLL_MS` apart, for at most `budgetMs`. Returns what it last saw either way — the
 * caller decides what an unsettled page means for its verdict.
 */
export async function awaitReady(page: Page, budgetMs: number = ROUTE_READY_BUDGET_MS): Promise<Readiness> {
	const start = Date.now();
	await page.waitForLoadState("load", { timeout: budgetMs }).catch(() => {});
	const reads: ReadinessRead[] = [];
	for (;;) {
		reads.push(await readReadiness(page));
		if (hasSettled(reads)) return { settled: true, last: reads[reads.length - 1], waitedMs: Date.now() - start };
		if (Date.now() - start >= budgetMs) return { settled: false, last: reads[reads.length - 1], waitedMs: Date.now() - start };
		await page.waitForTimeout(READY_POLL_MS);
	}
}

/**
 * Why a route cannot be measured from this readiness, or `null` when it can. A page that never
 * settled is NOT MEASURED `page-not-ready` — whatever it enumerated (nothing, or the controls of its
 * loading state) is a claim about this run, not about the page, and an empty enumeration of it is
 * never N/A `no-enabled-controls` (#4980).
 *
 * @returns `null` when the page loaded, else the NOT MEASURED reason
 */
export function notReadyReason(readiness: Readiness): string | null {
	if (readiness.settled && !isLoadingRead(readiness.last)) return null;
	const { last } = readiness;
	const seen = !last.hasMain
		? "no `<main>`"
		: [last.busy ? "`aria-busy`" : null, last.skeletons > 0 ? `${last.skeletons} skeleton(s)` : null, `${last.controls} control(s)`].filter(Boolean).join(", ");
	return `page-not-ready — the route had not finished loading after ${readiness.waitedMs}ms (last read: ${seen}), so what it offered is a claim about this run, not the page`;
}

/** A re-navigation that did not settle inside `RENAVIGATION_READY_BUDGET_MS`: the route stops here. */
export class PageNotReady extends Error {
	/** The NOT MEASURED reason, starting `page-not-ready`. */
	readonly reason: string;
	/** What the wait last saw. */
	readonly readiness: Readiness;

	/** Wrap an unsettled readiness as the route's stop signal. */
	constructor(reason: string, readiness: Readiness) {
		super(reason);
		this.name = "PageNotReady";
		this.reason = reason;
		this.readiness = readiness;
	}
}

/**
 * Wait for readiness after a RE-navigation, on the short budget, and throw `PageNotReady` when the
 * page does not settle — so a route whose reloads stop settling costs one short wait, not one per
 * remaining control.
 */
export async function awaitReadyAfterReload(page: Page, budgetMs: number = RENAVIGATION_READY_BUDGET_MS): Promise<Readiness> {
	const readiness = await awaitReady(page, budgetMs);
	const reason = notReadyReason(readiness);
	if (reason !== null) throw new PageNotReady(`${reason} (on a re-navigation)`, readiness);
	return readiness;
}

/**
 * Turn an enumerated control back into a locator, refusing when the list has moved under us.
 *
 * Positional re-resolution is the only option after a re-navigation — the page renders a new DOM
 * and no handle survives it — and a position that now names a DIFFERENT control would produce a
 * verdict attributed to the wrong button. That is a true assertion about the wrong thing, which is
 * worse than no assertion, so the name is re-read and a mismatch is reported rather than clicked.
 */
export async function resolve(page: Page, control: EnumeratedControl): Promise<Locator | null> {
	const nodes = page.locator(controlSelector(control.scope));
	if ((await nodes.count()) <= control.index) return null;
	const node = nodes.nth(control.index);
	const name = await node
		.evaluate((el) => ({ ariaLabel: el.getAttribute("aria-label"), text: el.textContent ?? "" }), undefined, { timeout: READ_TIMEOUT_MS })
		.then((read) => accessibleName(read.ariaLabel, read.text))
		.catch(() => null);
	return name === control.name ? node : null;
}

/**
 * Watch the route for one effect window with NOTHING clicked, and report whether it was quiet.
 *
 * The result decides whether "a request happened" may count as this control's effect at all. A
 * console route that revalidates on an interval issues requests whatever the user does, so on one
 * of those the network signal is true of every control and therefore evidence about none. Measuring
 * it once per route costs one second and is the difference between R8 catching inert buttons and
 * R8 passing every page that polls.
 */
export async function measureQuiescence(page: Page): Promise<{ quiet: boolean; requests: string[] }> {
	const requests: string[] = [];
	const onRequest = (request: { url(): string; method(): string }) => {
		if (isChatter(request.url())) return;
		requests.push(`${request.method()} ${new URL(request.url()).pathname}`);
	};
	page.on("request", onRequest);
	await page.waitForTimeout(EFFECT_WINDOW_MS);
	page.off("request", onRequest);
	return { quiet: requests.length === 0, requests: requests.slice(0, 5) };
}

/** Static assets and the browser's own housekeeping are not a control's effect. */
function isChatter(url: string): boolean {
	return /\/_next\/(static|image)\//.test(url) || /\/favicon\.|\.(png|jpe?g|svg|webp|woff2?|css|map)(\?|$)/.test(url);
}

/** The attributes that say a control is ALREADY the selected member of its set. */
export interface SelectionState {
	role: string | null;
	current: string | null;
	selected: string | null;
	checked: string | null;
	/** `aria-pressed` on the control itself. */
	pressed: string | null;
	/** How many OTHER elements under the same parent carry `aria-pressed` — a one-of-N set when > 0. */
	pressedSiblings: number;
}

/**
 * Whether a control reports that it is already in the state activating it selects — so that
 * nothing happening is the RIGHT answer, not an inert control (#4980).
 *
 * `~/settings/roles` selects the built-in `owner` role on arrival; clicking its rail row again
 * changes nothing, correctly, and R8 filed it inert on every run where no unrelated re-render
 * happened to land inside the window. What the rule reads is the control's OWN claim, never an
 * inference from its styling:
 *
 *  - `aria-current` with any token but `false` — the current item of a set (a rail, a nav, a
 *    stepper). Selecting the current item again is a no-op by definition.
 *  - `aria-selected="true"` — a selected option, tab or row.
 *  - `aria-checked="true"` on a `radio` or `menuitemradio` — a radio stays checked when pressed.
 *  - `aria-pressed="true"` on a button with `aria-pressed` SIBLINGS — a one-of-N choice built from
 *    pressed buttons, which is how the console builds them (`@repo/ui/theme-toggle`, the usage
 *    metric group). Pressing the chosen one again is a no-op, like a radio.
 *
 * A LONE `aria-pressed="true"` toggle is still NOT excused: a toggle is expected to UNPRESS when
 * activated, so one that does nothing is exactly the inert control R8 exists to find. The sibling
 * test is the boundary, and it is stated rather than hidden: a MULTI-select group of pressed chips
 * (a filter bar) also has pressed siblings, so a chip in one that fails to unpress would be excused
 * — when nothing at all happens. That leans toward PASS, which is this instrument's stated bias
 * (see the header); run 35867789835 is why the sibling case was added, after `Runner minutes` and
 * the theme menu's `System` were filed inert for doing, correctly, nothing. A checkbox's
 * `aria-checked` is never read.
 */
export function isAlreadySelected(state: SelectionState): boolean {
	if (state.current !== null && state.current !== "false") return true;
	if (state.selected === "true") return true;
	if (state.pressed === "true" && state.pressedSiblings > 0) return true;
	return state.checked === "true" && (state.role === "radio" || state.role === "menuitemradio");
}

/** Options `activate()` needs from the route loop. */
export interface ActivateOptions {
	/** False on a route `measureQuiescence()` found chattering — the network signal is withheld. */
	networkUsable: boolean;
	/** What counts as "a new overlay". Menu items pass `OVERLAY_SELECTOR_WITHOUT_MENUS`. */
	overlaySelector?: string;
	/** What counts as "a new toast". Defaults to {@link STATUS_SELECTOR}; the self-test overrides it. */
	statusSelector?: string;
}

/**
 * Activate ONE control and report the first effect observed inside the window.
 *
 * REFUSES TO CLICK THROUGH AN OPEN OVERLAY. Every click this module makes is made from a clean page
 * state, which is what makes "never presses a confirm" a property of the code rather than a rule to
 * remember: a confirm button only exists inside a dialog, and this function will not click while
 * one is open.
 *
 * The effects are checked in ATTRIBUTABILITY ORDER, not in the rubric's listing order. A navigation,
 * a new overlay, an aria flip on the control itself, a toast, a download and a new tab are all consequences of
 * this click. A DOM mutation anywhere in `<main>` and a network request are not necessarily, so
 * they are checked last — see this file's header.
 */
export async function activate(
	page: Page,
	locator: Locator,
	options: ActivateOptions,
): Promise<{ effect: Effect; fileChooser: boolean; dirtied: boolean; unreached?: string }> {
	if ((await page.locator(CONFIRM_SELECTOR).count()) > 0) {
		throw new Error(
			"R8 refuses to activate a control while a dialog is open. Every click this instrument " +
				"makes is made from a clean page state — that is what makes 'it never presses a confirm' " +
				"structural rather than a promise. Recover the page before calling activate().",
		);
	}

	const beforeUrl = page.url();
	// Read BEFORE the click, from the same clean state the click is made in: after it, a click that
	// did land may have moved the page, and the question would be about a different layout.
	const hit = await readHitTarget(locator).catch((): HitRead => ({ reached: true, at: "(unread)" }));
	// Bounded so that a control which vanished after `resolve()` fails THIS read — a Playwright
	// TimeoutError naming the locator's selector and index, which propagates out of the route as a
	// test error — rather than surfacing as the whole route's test timeout with nothing said at all.
	const ariaBefore = await locator.evaluate(
		(el) => ({
			expanded: el.getAttribute("aria-expanded"),
			pressed: el.getAttribute("aria-pressed"),
			selected: el.getAttribute("aria-selected"),
			checked: el.getAttribute("aria-checked"),
		}),
		undefined,
		{ timeout: READ_TIMEOUT_MS },
	);
	const labelBefore = await locator.evaluate((el) => (el.textContent ?? "").trim(), undefined, { timeout: READ_TIMEOUT_MS });
	const selection = await locator.evaluate(
		(el) => ({
			role: el.getAttribute("role"),
			current: el.getAttribute("aria-current"),
			selected: el.getAttribute("aria-selected"),
			checked: el.getAttribute("aria-checked"),
			pressed: el.getAttribute("aria-pressed"),
			pressedSiblings: el.parentElement === null ? 0 : [...el.parentElement.children].filter((c) => c !== el && c.hasAttribute("aria-pressed")).length,
		}),
		undefined,
		{ timeout: READ_TIMEOUT_MS },
	);

	await page.evaluate(
		({ overlaySel, statusSel }) => {
			const root = document.querySelector("main") ?? document.body;
			window.__alethiaR8?.observer?.disconnect();
			// The probe object is installed FIRST and the observer closes over `window.__alethiaR8`
			// itself. Building it locally and spreading the result into `window` is the shape that
			// reads correct and measures nothing: the observer would then mutate a copy the page
			// never publishes, `mutated` would be false forever, and every control with no other
			// signal would report inert.
			window.__alethiaR8 = {
				mutated: false,
				overlays: document.querySelectorAll(overlaySel).length,
				statuses: document.querySelectorAll(statusSel).length,
			};
			const observer = new MutationObserver(() => {
				const probe = window.__alethiaR8;
				if (probe !== undefined) probe.mutated = true;
			});
			observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
			window.__alethiaR8.observer = observer;
		},
		{ overlaySel: options.overlaySelector ?? OVERLAY_SELECTOR, statusSel: options.statusSelector ?? STATUS_SELECTOR },
	);

	const requests: string[] = [];
	const onRequest = (request: { url(): string; method(): string }) => {
		if (!isChatter(request.url())) requests.push(request.url());
	};
	let fileChooser = false;
	const onFileChooser = () => {
		fileChooser = true;
	};
	let downloaded = false;
	const onDownload = () => {
		downloaded = true;
	};
	// A `target="_blank"` link opens a NEW page and leaves this one exactly as it was: no
	// navigation, no overlay, no mutation. Without this listener every same-origin docs link in
	// the console read as inert (#4939: "Docs" on ~/alerts, "What is classification?" on
	// ~/settings/classification). The tab is closed at once — what it loads is not R8's question,
	// for the reason an external link is never clicked at all.
	let openedTab = false;
	const onPopup = (popup: Page) => {
		openedTab = true;
		void popup.close().catch(() => {});
	};
	page.on("request", onRequest);
	page.once("filechooser", onFileChooser);
	page.once("download", onDownload);
	page.on("popup", onPopup);

	try {
		// `force` because R8's question is "does this control do anything", not "is it hit-testable"
		// — R4 already measures overlap and R2 measures stacking, and letting a covered control time
		// out here would report it as inert for a reason that is another predicate's finding.
		await locator.click({ timeout: EFFECT_WINDOW_MS, force: true, noWaitAfter: true }).catch(() => {});

		const deadline = Date.now() + EFFECT_WINDOW_MS;
		let effect: Effect = null;
		let mutated = false;
		for (;;) {
			if (page.url() !== beforeUrl) {
				effect = "navigation";
				break;
			}
			if (downloaded) {
				effect = "download";
				break;
			}
			if (openedTab) {
				effect = "new-tab";
				break;
			}
			const now = await page
				.evaluate(
					({ overlaySel, statusSel }) => ({
						mutated: window.__alethiaR8?.mutated === true,
						overlays: document.querySelectorAll(overlaySel).length,
						statuses: document.querySelectorAll(statusSel).length,
						before: { overlays: window.__alethiaR8?.overlays ?? 0, statuses: window.__alethiaR8?.statuses ?? 0 },
					}),
					{ overlaySel: options.overlaySelector ?? OVERLAY_SELECTOR, statusSel: options.statusSelector ?? STATUS_SELECTOR },
				)
				// A navigation mid-evaluate destroys the execution context; the url check above
				// catches it on the next turn of the loop.
				.catch(() => null);
			if (now !== null) {
				mutated = mutated || now.mutated;
				if (now.overlays > now.before.overlays) {
					effect = "overlay";
					break;
				}
				if (now.statuses > now.before.statuses) {
					effect = "toast";
					break;
				}
			}
			// Bounded at a few polls (never less than one, never past the window): the click being
			// measured is what detaches this node when it navigates or re-renders, and a read waiting
			// for it would otherwise spend the rest of the window in this one call — skipping the
			// url, overlay and toast checks above for every turn it would have taken. Not one poll
			// flat — a read of a PRESENT node that runs past 50ms on a loaded runner would then miss a
			// real aria change and hand the verdict to the weaker mutation signal.
			const ariaNow = await locator
				.evaluate(
					(el) => ({
						expanded: el.getAttribute("aria-expanded"),
						pressed: el.getAttribute("aria-pressed"),
						selected: el.getAttribute("aria-selected"),
						checked: el.getAttribute("aria-checked"),
						label: (el.textContent ?? "").trim(),
					}),
					undefined,
					{ timeout: Math.max(POLL_MS, Math.min(ARIA_READ_POLLS * POLL_MS, deadline - Date.now())) },
				)
				.catch(() => null);
			if (ariaNow !== null) {
				const { label, ...aria } = ariaNow;
				if (JSON.stringify(aria) !== JSON.stringify(ariaBefore)) {
					effect = "aria-state";
					break;
				}
				// The control rewrote its own words ("Copy link" -> "Link copied"): attributable to this
				// click exactly as an aria flip is, and the answer a person reads where they clicked. A
				// menu item that confirms in place lives in the menu's portal, outside `main`, so the
				// mutation observer cannot see it either.
				if (label !== labelBefore) {
					effect = "own-label";
					break;
				}
			}
			if (fileChooser) break;
			// The read above can itself run the window out, so the deadline exit re-asks the two
			// attributable questions that need no page read. A click that detaches the node by
			// navigating is exactly the case that makes that read wait, and the fallback below cannot
			// see it: it reads `mutated` on the NEW document, where the probe does not exist.
			if (Date.now() >= deadline) {
				if (page.url() !== beforeUrl) effect = "navigation";
				else if (downloaded) effect = "download";
				else if (openedTab) effect = "new-tab";
				break;
			}
			await page.waitForTimeout(POLL_MS);
		}

		// The two unattributable signals, in the order the header argues for. `mutated` is read one
		// last time because the loop may have exited on the deadline between polls.
		if (effect === null && !fileChooser) {
			mutated = mutated || (await page.evaluate(() => window.__alethiaR8?.mutated === true).catch(() => false));
			if (mutated) effect = "dom-mutation";
			else if (options.networkUsable && requests.length > 0) effect = "network";
			// LAST, and only when nothing at all was observed: a control already in the state it
			// selects is correct to do nothing. Read BEFORE the click, so a control that reports
			// itself current only because the click made it so is an aria flip above, not this.
			else if (isAlreadySelected(selection)) effect = "already-current";
		}
		return {
			effect,
			fileChooser,
			// Anything that moved the page means the next control must start from a fresh load: a
			// stale async mutation is the one signal this instrument cannot attribute, so it is not
			// allowed to accumulate across controls.
			// `already-current` moved nothing, so it does not force a reload.
			dirtied: (effect !== null && effect !== "already-current") || fileChooser,
			...(effect === null && !fileChooser && !hit.reached ? { unreached: hit.at } : {}),
		};
	} finally {
		page.off("request", onRequest);
		page.off("filechooser", onFileChooser);
		page.off("download", onDownload);
		page.off("popup", onPopup);
		await page.evaluate(() => window.__alethiaR8?.observer?.disconnect()).catch(() => {});
	}
}

/**
 * Close whatever the last activation opened. Escape twice, then report whether anything is left.
 *
 * Escape is the ONLY key pressed inside an overlay, and no button inside one is ever clicked — see
 * the header. Twice, because a menu inside a dialog takes two.
 */
export async function recover(page: Page): Promise<boolean> {
	for (let i = 0; i < 2; i += 1) {
		if ((await page.locator(MODAL_SELECTOR).count()) === 0) return true;
		await page.keyboard.press("Escape").catch(() => {});
		await page.waitForTimeout(150);
	}
	return (await page.locator(MODAL_SELECTOR).count()) === 0;
}

/** One R8 cell as `report.write()` leaves it in the merged artifact. */
export interface ScoredRecord {
	route: string;
	verdict: string;
	reason?: string;
}

/**
 * THE EMPTINESS GUARD, as a function of the numbers rather than of a Playwright runner.
 *
 * Returns the reasons this run may NOT be read as a clean R8 board; empty means it may. Three
 * questions, and each one has already been the way a board went quietly green somewhere in this
 * repo:
 *
 *  1. WAS THE INSTRUMENT ITSELF BELIEVED? A withheld predicate rewrites every verdict to NOT
 *     MEASURED, so a run whose positive control was red produces a file of nothing but withheld
 *     cells — and a check that only counts records sees a full array and reads it as a pass. An
 *     emptiness check cannot see a WITHHELD measurement unless it is told to look for one.
 *  2. DOES THE FILE DESCRIBE EVERY ROUTE? A route recorded nowhere is not a NOT MEASURED; it is a
 *     route the report does not mention, and the denominator shrinks to fit the answer.
 *  3. DID ANYTHING GET DRIVEN AT ALL? `MIN_MEASURED` is the floor under "a run whose fixtures all
 *     stopped seeding records NOT MEASURED everywhere and reports forty green tests".
 *
 * It is a pure function so that all three can be driven from a plain node harness — the floor that
 * only its own suite can exercise is the floor nobody has ever seen fail.
 *
 * @param records every R8 cell in the merged artifact
 * @param withheld the run-scoped withhold reason for R8, or `undefined` when the control was green
 * @param routeCount how many routes the manifest names
 * @param minMeasured the floor under PASS + FAIL
 */
export function emptinessProblems(records: ScoredRecord[], withheld: string | undefined, routeCount: number, minMeasured: number): string[] {
	const measured = records.filter((r) => r.verdict === "PASS" || r.verdict === "FAIL").length;
	const notMeasured = records.filter((r) => r.verdict === "NOT MEASURED").length;
	const na = records.filter((r) => r.verdict === "N/A").length;
	const problems: string[] = [];
	if (withheld !== undefined) {
		problems.push(`R8's positive control was red, so every verdict in this run is NOT MEASURED: ${withheld}`);
	}
	if (measured + notMeasured + na !== routeCount) {
		problems.push(
			`R8 recorded ${measured + notMeasured + na} of ${routeCount} routes — a route that is neither measured, ` +
				`not-measured nor N/A went unrecorded, and a report describing fewer routes than the manifest names ` +
				`shrinks its denominator to fit its answer.`,
		);
	}
	if (measured < minMeasured) {
		problems.push(
			`only ${measured} of ${routeCount} routes produced a PASS or a FAIL (floor ${minMeasured}). A run whose ` +
				`fixtures all stopped seeding records NOT MEASURED everywhere and reports green.`,
		);
	}
	return problems;
}

/**
 * THE POSITIVE CONTROL. Drive the instrument against a page whose right answers are known.
 *
 * Returns the list of things it got WRONG — empty means the instrument works. `inert.spec.ts` runs
 * this BEFORE it scores a single route and `report.withhold()`s R8 over anything it returns, so a
 * broken measurement publishes NOT MEASURED rather than a column of FAILs. #3804 is why: R3's own
 * control was red on `dev` while the same job published R3 FAILs for two real routes.
 *
 * `predicate-selftest.spec.ts` drives the same function in both directions — clean, and with each
 * arm neutered — because a control nothing has ever seen fail is not known to be a control.
 *
 * @param page a page this function may navigate and overwrite
 * @param fixture optional replacement markup, so the self-test can break one arm at a time
 */
export async function interactionControl(
	page: Page,
	fixture: string = CONTROL_FIXTURE,
	options: { statusSelector?: string } = {},
): Promise<string[]> {
	const problems: string[] = [];
	await page.setContent(fixture);

	const enumerated = await enumerateControls(page, "main", "main");
	const names = enumerated.controls.map((c) => c.name);
	if (!names.includes("Nothing happens")) problems.push("R8: the enumeration did not find the handler-less button — an inert control it cannot see is an inert control it will never report.");
	if (!names.includes("Open the dialog")) problems.push("R8: the enumeration did not find the dialog opener.");
	if (names.includes("Unavailable")) problems.push("R8: an `aria-disabled` control was enumerated as enabled — R8 must not score a control a person cannot press.");
	if (enumerated.disabled.some((d) => d.name === "Unavailable" && d.reason === "disabled-with-reason") === false) {
		problems.push("R8: a disabled control described by a reason (`aria-describedby`) was not counted as `disabled-with-reason`.");
	}
	if (enumerated.external.some((e) => e.name === "Docs") === false) {
		problems.push("R8: a cross-origin link was not recorded as external — it must PASS on its href and never be clicked.");
	}
	if (!namesDestructiveAction("Delete workspace")) problems.push("R8: the destructive-name matcher does not read `Delete workspace` as destructive.");
	if (namesDestructiveAction("Cancel")) problems.push("R8: a bare `Cancel` reads as destructive — that files a finding against every form in the console.");
	if (!namesDestructiveAction("Cancel subscription")) problems.push("R8: `Cancel subscription` does not read as destructive, so a real one would be activated.");

	// THE TAG ARM, DRIVEN BOTH WAYS. Reading the verb is half of the rule; the other half is the
	// ledger join, and a join that answers the same way for a declared and an undeclared control is
	// the failure that matters in each direction. Answer "not registered" for everything and the
	// run files a FAIL against all 40 of the ledger's own confirmed buttons — a blind counter
	// manufacturing work. Answer "registered" for everything and a delete nobody declared is
	// CLICKED, which is the one thing R8 promises never to do.
	if (preActivationExclusion("Delete workspace", false) !== "unregistered-destructive") {
		problems.push("R8: an UNDECLARED control named `Delete workspace` was not tagged `unregistered-destructive` — the live twin of the census does not fire, and R8 would click a delete nobody declared.");
	}
	if (preActivationExclusion("Delete workspace", true) !== null) {
		problems.push("R8: a control the ledger DOES declare was refused activation — its confirmation is its effect, and withholding it files a finding against every registered destructive control in the console.");
	}
	if (preActivationExclusion("Open project", false) !== null) {
		problems.push("R8: a benign control was excluded before activation — an exclusion that fires on an ordinary button measures nothing.");
	}
	if (preActivationExclusion("Sign out", true) !== "session-ending") {
		problems.push("R8: sign-out was not excluded — activating it revokes the run's session and every later verdict measures the sign-in page wearing the route's name.");
	}

	// EACH ARM STARTS FROM A FRESH PAGE. The fixture's dialog is plain markup and does not close on
	// Escape, so running the opener first would leave an overlay open and `activate()` — which
	// refuses to click through one, by design — would throw on the arm after it. The control would
	// then report the instrument broken for a reason that belongs entirely to the control's own
	// fixture, which is the cheapest way to make a positive control stop being consulted.
	const opener = enumerated.controls.find((c) => c.name === "Open the dialog");
	const inert = enumerated.controls.find((c) => c.name === "Nothing happens");
	if (inert !== undefined) {
		await page.setContent(fixture);
		const locator = await resolve(page, inert);
		const observed = locator === null ? null : (await activate(page, locator, { networkUsable: false })).effect;
		if (observed !== null) {
			problems.push(`R8: the handler-less button reported ${JSON.stringify(observed)} rather than nothing — the FAIL arm does not fire, and every inert control in the console would pass.`);
		}
	}
	if (opener !== undefined) {
		await page.setContent(fixture);
		const locator = await resolve(page, opener);
		const observed = locator === null ? null : (await activate(page, locator, { networkUsable: false })).effect;
		if (observed !== "overlay") problems.push(`R8: the dialog opener reported ${JSON.stringify(observed)} rather than an overlay — the PASS arm does not fire.`);
	}

	// THE TOAST ARM (#4996). A button whose only effect is a sonner toast — an `<li
	// data-sonner-toast>` outside `main`, with no role — must read as a toast, not as inert.
	const toaster = enumerated.controls.find((c) => c.name === "Show a toast");
	if (toaster === undefined) {
		problems.push('R8: the enumeration did not find the control named "Show a toast".');
	} else {
		await page.setContent(fixture);
		const locator = await resolve(page, toaster);
		const observed =
			locator === null
				? "(unresolved)"
				: (await activate(page, locator, { networkUsable: false, statusSelector: options.statusSelector })).effect;
		if (observed !== "toast") {
			problems.push(`R8: the sonner toast button reported ${JSON.stringify(observed)} rather than "toast" — every control whose effect is a toast would be filed inert.`);
		}
	}

	// THE ALREADY-CURRENT ARM, BOTH WAYS (#4980). A handler-less row that says it is the current
	// member of its set, and the chosen button of a one-of-N pressed group, must not be filed inert;
	// a LONE handler-less toggle that says it is PRESSED must still be — it was expected to unpress,
	// and pressing it did nothing.
	for (const [name, want] of [
		["Current row", "already-current"],
		["Chosen option", "already-current"],
		["Pressed toggle", null],
	] as const) {
		const control = enumerated.controls.find((c) => c.name === name);
		if (control === undefined) {
			problems.push(`R8: the enumeration did not find the control named ${JSON.stringify(name)}.`);
			continue;
		}
		await page.setContent(fixture);
		const locator = await resolve(page, control);
		const observed = locator === null ? "(unresolved)" : (await activate(page, locator, { networkUsable: false })).effect;
		if (observed !== want) {
			problems.push(`R8: the ${name.toLowerCase()} reported ${JSON.stringify(observed)} rather than ${JSON.stringify(want)} — a control already in the state it selects is not inert, and a pressed toggle that does not unpress is.`);
		}
	}

	// THE READINESS ARM, BOTH WAYS (#4980). A page that streams its controls in behind a skeleton
	// must be enumerated after they arrive; a page that never leaves its skeleton must NOT read as a
	// page with nothing to press.
	await page.setContent(LOADING_FIXTURE);
	const late = await awaitReady(page, 8_000);
	if (!late.settled || late.last.controls !== 1) {
		problems.push(`R8: readiness settled=${late.settled} on ${late.last.controls} control(s) for a page whose one control arrives after its skeleton — the enumeration would run against the loading state.`);
	}
	await page.setContent(LOADING_FIXTURE.replace("__ARRIVE_MS__", "600000"));
	const stuck = await awaitReady(page, 2_000);
	if (notReadyReason(stuck) === null) {
		problems.push("R8: a page still showing its skeleton when the budget ran out was accepted as loaded — its empty enumeration would be filed N/A `no-enabled-controls`, a claim about the page the run never saw.");
	}

	// THE RE-NAVIGATION BUDGET (#4980 review). A reload that never settles must STOP the route with
	// `page-not-ready` inside the short budget — not return quietly and let the next control pay the
	// full route budget again, which is how 60 reloads overran the 120 s test timeout.
	problems.push(...(await reloadBudgetProblems(page)));
	return problems;
}

/** Slack over the budget for the last poll and the `load` wait to return. */
const READY_BUDGET_SLACK_MS = 1_500;

/**
 * Drive `awaitReadyAfterReload()` against a page that never leaves its skeleton and report what it
 * got wrong: it must throw `PageNotReady` with a `page-not-ready` reason, within
 * `RENAVIGATION_READY_BUDGET_MS` (plus slack). Empty means the bound holds.
 *
 * @param page a page this function may overwrite
 * @param wait the re-navigation wait under test — a parameter so the self-test can hand it a broken one
 */
export async function reloadBudgetProblems(page: Page, wait: (page: Page) => Promise<Readiness> = awaitReadyAfterReload): Promise<string[]> {
	await page.setContent(LOADING_FIXTURE.replace("__ARRIVE_MS__", "600000"));
	const start = Date.now();
	let thrown: unknown = null;
	try {
		await wait(page);
	} catch (err) {
		thrown = err;
	}
	const took = Date.now() - start;
	const problems: string[] = [];
	if (!(thrown instanceof PageNotReady) || !thrown.reason.startsWith("page-not-ready")) {
		problems.push("R8: a re-navigation that never settled did not stop the route with `page-not-ready` — every remaining control would pay the readiness budget again, and the route would end in a Playwright timeout instead of a verdict.");
	}
	if (took > RENAVIGATION_READY_BUDGET_MS + READY_BUDGET_SLACK_MS) {
		problems.push(`R8: an unsettled re-navigation took ${took}ms, over its ${RENAVIGATION_READY_BUDGET_MS}ms budget — the route's readiness spend is not bounded.`);
	}
	return problems;
}

/**
 * A route in its `loading.tsx`: a skeleton in `main`, replaced by one button after `__ARRIVE_MS__`
 * (1.5 s unless the arm overrides it — well past `domcontentloaded`).
 */
export const LOADING_FIXTURE = `<!doctype html><html lang="en"><head><title>R8 loading</title></head><body><main>
	<div data-slot="skeleton" style="width: 200px; height: 20px"></div>
</main><script>
	var at = Number("__ARRIVE_MS__") || 1500;
	setTimeout(function () { document.querySelector("main").innerHTML = '<button type="button">Arrived</button>'; }, at);
</script></body></html>`;

/**
 * The control's page. A real doctype, because `setContent` without one is QUIRKS mode and this
 * repo has already paid for a fixture that measured something the console never renders (#3804).
 */
export const CONTROL_FIXTURE = `<!doctype html><html lang="en"><head><title>R8 control</title></head><body><section aria-label="Notifications" aria-live="polite"><ol id="sonner" data-sonner-toaster></ol></section><main>
	<button id="inert">Nothing happens</button>
	<button id="opener">Open the dialog</button>
	<button aria-disabled="true" aria-describedby="why">Unavailable</button><span id="why" hidden>You do not have permission</span>
	<a href="https://example.invalid/docs">Docs</a>
	<nav><button aria-current="true">Current row</button></nav>
	<div><button aria-pressed="true">Pressed toggle</button></div>
	<div><button aria-pressed="true">Chosen option</button><button aria-pressed="false">Other option</button></div>
	<button id="toaster">Show a toast</button>
	<div id="layer"></div>
</main><script>
	document.getElementById("toaster").addEventListener("click", function () {
		var li = document.createElement("li");
		li.setAttribute("data-sonner-toast", "");
		li.textContent = "Saved";
		document.getElementById("sonner").appendChild(li);
	});
	document.getElementById("opener").addEventListener("click", function () {
		var d = document.createElement("div");
		d.setAttribute("role", "dialog");
		d.textContent = "opened";
		document.getElementById("layer").appendChild(d);
	});
</script></body></html>`;

declare global {
	interface Window {
		__alethiaR8?: { mutated: boolean; overlays: number; statuses: number; observer?: MutationObserver };
	}
}
