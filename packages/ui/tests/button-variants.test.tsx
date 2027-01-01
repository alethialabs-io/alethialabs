// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The destructive confirm must have a legible label in BOTH themes (#6108), must never look like
// the outline Cancel beside it (#10811), and is marked with the red status colour (#10845).
//
// THE DEFECTS. (1) Eight console confirms ("Delete project" among them) rendered
// `AlertDialogAction` with `className="bg-destructive text-destructive-foreground"` over the
// `default` variant. tailwind-merge read `text-destructive-foreground` as a text colour and dropped
// the variant's `text-primary-foreground`. No `--color-destructive-foreground` token exists, so the
// class emitted no CSS and the label inherited the dialog's `--foreground` — invisible in dark.
// (2) The destructive variant was `border-border text-foreground`, exactly outline's paint.
// (3) #10811 moved it to `--destructive`, which is `--signal-critical`, which is the text ink in
// both themes: still black or white, told from Cancel only by a stronger border. The maintainer
// ruled (2027-01-01) that a destructive action is red — the failed-status red the console keeps.
//
// WHAT THIS DOES. It renders the REAL components, reads the class lists jsdom produced, and resolves
// each colour utility the way the console's cascade does: `packages/brand/src/tokens.css` first, then
// the top-level `:root` / `.dark` blocks of `apps/console/app/globals.css`, which override the ramp
// (cool graphite) and add `--status-*`. A utility with no token is a failure, not a skip. Contrast
// is WCAG 2 from a full OKLCH → sRGB conversion (Björn Ottosson's matrices, the ones CSS Color 4
// specifies), with an alpha fill composited over the surface beneath it.
//
// Each rule has a test that feeds the old class list back in and requires the instrument to reject
// it, so a green run means the instrument could have gone red.

import { render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as React from "react";
import { describe, expect, it } from "vitest";

import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogTitle,
} from "../src/alert-dialog";
import { Button } from "../src/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "../src/dropdown-menu";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKENS = readFileSync(join(HERE, "../../brand/src/tokens.css"), "utf8");
const CONSOLE = readFileSync(join(HERE, "../../../apps/console/app/globals.css"), "utf8");

/**
 * The `--name: value` declarations of every TOP-LEVEL block opened by `opener` in `css`, later
 * blocks overriding earlier ones. Blocks nested in `@media` are indented and are not read.
 */
function blocks(css: string, opener: string): Map<string, string> {
	const out = new Map<string, string>();
	let from = 0;
	for (;;) {
		const start = css.indexOf(`\n${opener} {`, from);
		if (start < 0) break;
		const end = css.indexOf("\n}", start + 1);
		const body = css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, "");
		for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) out.set(m[1], m[2].trim());
		from = end;
	}
	return out;
}

const THEME = blocks(TOKENS, "@theme inline");
const LIGHT = new Map([...blocks(TOKENS, ":root"), ...blocks(CONSOLE, ":root")]);
const THEMES: Record<"light" | "dark", Map<string, string>> = {
	light: LIGHT,
	dark: new Map([...LIGHT, ...blocks(TOKENS, ".dark"), ...blocks(CONSOLE, ".dark")]),
};

/** The index of the `)` that closes the `(` at `open`. */
function closing(s: string, open: number): number {
	let depth = 0;
	for (let i = open; i < s.length; i++) {
		if (s[i] === "(") depth++;
		else if (s[i] === ")" && --depth === 0) return i;
	}
	throw new Error(`unbalanced parentheses in ${s}`);
}

/** Resolve every `var(--x)` and `var(--x, fallback)` in `value` against one theme, recursively. */
function resolveVars(value: string, vars: Map<string, string>, depth = 0): string {
	if (depth > 20) throw new Error(`var() cycle resolving ${value}`);
	const at = value.indexOf("var(");
	if (at < 0) return value;
	const end = closing(value, at + 3);
	const inner = value.slice(at + 4, end);
	let comma = -1;
	for (let i = 0, d = 0; i < inner.length; i++) {
		if (inner[i] === "(") d++;
		else if (inner[i] === ")") d--;
		else if (inner[i] === "," && d === 0) {
			comma = i;
			break;
		}
	}
	const name = (comma < 0 ? inner : inner.slice(0, comma)).trim();
	const own = vars.get(name);
	let replacement: string;
	if (own !== undefined) replacement = resolveVars(own, vars, depth + 1);
	else if (comma >= 0) replacement = resolveVars(inner.slice(comma + 1).trim(), vars, depth + 1);
	else throw new Error(`${name} is not defined in this theme`);
	return resolveVars(value.slice(0, at) + replacement + value.slice(end + 1), vars, depth + 1);
}

/** Split a utility class into its variant prefix ("" when none) and the utility, outside brackets. */
function splitVariant(cls: string): { variant: string; utility: string } {
	let depth = 0;
	let last = -1;
	for (let i = 0; i < cls.length; i++) {
		if (cls[i] === "[") depth++;
		else if (cls[i] === "]") depth--;
		else if (cls[i] === ":" && depth === 0) last = i;
	}
	return last < 0 ? { variant: "", utility: cls } : { variant: cls.slice(0, last), utility: cls.slice(last + 1) };
}

/** Tailwind `text-*` utilities that are NOT colours (sizes, alignment, wrapping). */
const TEXT_NON_COLOUR = /^text-(xs|sm|base|lg|[2-9]?xl|ui-[a-z0-9]+|display-[a-z0-9]+|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip)$/;
/** Border utilities that set a WIDTH or a side, not a colour. */
const BORDER_NON_COLOUR = /^border(-[xytrblse])?(-\d+)?$|^border-(solid|dashed|dotted|double|none|hidden)$/;

type Prop = "text" | "bg" | "border";

/**
 * The colour utility for `prop` under exactly `variant` ("" = unconditional) in a class list,
 * resolved for `theme`. Reads named utilities through the `@theme` map and arbitrary values
 * (`text-[color:var(--x,var(--y))]`, `bg-[var(--x)]`) directly. `null` when the list sets none;
 * throws on a named utility with no token, and on two colours for one property and variant.
 */
function colour(classes: string, prop: Prop, theme: "light" | "dark", variant = ""): string | null {
	const hits = classes
		.split(/\s+/)
		.map((c) => {
			const { variant: v, utility } = splitVariant(c);
			return { c, variant: v, utility: utility.replace(/^!|!$/g, "") };
		})
		.filter((h) => h.variant === variant && h.utility.startsWith(`${prop}-`))
		.filter((h) => !(prop === "text" && TEXT_NON_COLOUR.test(h.utility)))
		.filter((h) => !(prop === "border" && BORDER_NON_COLOUR.test(h.utility)))
		.filter((h) => !/^[a-z]+-\[(length|number|percentage):/.test(h.utility));
	if (hits.length > 1) throw new Error(`more than one ${variant || "unconditional"} ${prop} colour: ${hits.map((h) => h.c).join(" ")}`);
	if (hits.length === 0) return null;
	const name = hits[0].utility.slice(prop.length + 1);
	if (name === "transparent") return "transparent";
	const arbitrary = /^\[(?:color:)?(.*)\]$/.exec(name);
	if (arbitrary) return resolveVars(arbitrary[1].replace(/_/g, " "), THEMES[theme]);
	const token = THEME.get(`--color-${name}`);
	if (token === undefined) throw new Error(`${hits[0].c} has no --color-${name} token, so it emits no CSS`);
	return resolveVars(token, THEMES[theme]);
}

type Rgba = { rgb: [number, number, number]; alpha: number; chroma: number; hue: number };

/** Parse `oklch(L C H)` / `oklch(L C H / a)` and convert it to gamma-encoded sRGB (clipped). */
function oklch(value: string): Rgba {
	const m = /^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+)\s*)?\)$/.exec(value);
	if (!m) throw new Error(`not an oklch() value: ${value}`);
	const L = Number(m[1]) / (m[2] ? 100 : 1);
	const C = Number(m[3]);
	const h = (Number(m[4]) * Math.PI) / 180;
	const a = C * Math.cos(h);
	const b = C * Math.sin(h);
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const lin = [
		4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s,
	];
	const enc = lin.map((v) => {
		const x = Math.min(1, Math.max(0, v));
		return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
	});
	return { rgb: [enc[0], enc[1], enc[2]], alpha: m[5] ? Number(m[5]) : 1, chroma: C, hue: Number(m[4]) };
}

/** `fill` painted over the opaque `under` (both oklch strings); an opaque fill is returned as is. */
function over(fill: string, under: string): [number, number, number] {
	const f = oklch(fill);
	const u = oklch(under);
	if (u.alpha !== 1) throw new Error(`the surface under a fill must be opaque: ${under}`);
	const mix = f.rgb.map((c, i) => c * f.alpha + u.rgb[i] * (1 - f.alpha));
	return [mix[0], mix[1], mix[2]];
}

/** WCAG 2 relative luminance of gamma-encoded sRGB. */
function luminance(rgb: [number, number, number]): number {
	const [r, g, b] = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast of two opaque sRGB colours. */
function ratio(a: [number, number, number], b: [number, number, number]): number {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
}

/** WCAG contrast of an opaque oklch foreground on an oklch background (composited over `under`). */
function contrast(fg: string, bg: string, under = bg): number {
	const f = oklch(fg);
	if (f.alpha !== 1) throw new Error(`a text colour must be opaque: ${fg}`);
	return ratio(f.rgb, over(bg, under));
}

/** True when an oklch value is the red status hue: chroma ≥ 0.1 and hue within 0–45° or ≥ 345°. */
function isRed(value: string): boolean {
	const { chroma, hue } = oklch(value);
	return chroma >= 0.1 && (hue <= 45 || hue >= 345);
}

/** The page, card and popover surfaces of a theme, resolved. */
function surfaces(theme: "light" | "dark"): Array<[string, string]> {
	return ["--background", "--card", "--popover"].map((s) => [s, resolveVars(`var(${s})`, THEMES[theme])]);
}

const FAILED_FG = (theme: "light" | "dark") => resolveVars("var(--status-failed-fg)", THEMES[theme]);

/** Render an open dialog with one Action and return the popup's and the action's class lists. */
function confirmClasses(props: React.ComponentProps<typeof AlertDialogAction>): {
	popup: string;
	action: string;
} {
	render(
		<AlertDialog open>
			<AlertDialogContent>
				<AlertDialogTitle>Delete project?</AlertDialogTitle>
				<AlertDialogDescription>This cannot be undone.</AlertDialogDescription>
				<AlertDialogAction {...props}>Delete project</AlertDialogAction>
			</AlertDialogContent>
		</AlertDialog>,
	);
	const popup = document.querySelector('[data-slot="alert-dialog-content"]');
	const action = document.querySelector('[data-slot="alert-dialog-action"]');
	if (!popup || !action) throw new Error("the dialog did not render its popup and action");
	return { popup: popup.className, action: action.className };
}

/** The label and the paint behind it, for one theme, falling through a transparent fill. */
function paint(classes: { popup: string; action: string }, theme: "light" | "dark") {
	const popupBg = colour(classes.popup, "bg", theme);
	const popupFg = colour(classes.popup, "text", theme) ?? resolveVars("var(--foreground)", THEMES[theme]);
	const ownBg = colour(classes.action, "bg", theme);
	const bg = ownBg === null || ownBg === "transparent" ? popupBg : ownBg;
	const fg = colour(classes.action, "text", theme) ?? popupFg;
	if (bg === null || bg === "transparent") throw new Error("no opaque background under the label");
	return { fg, bg };
}

/** Render one Button and return its class list (the real render, not the cva table). */
function buttonClasses(props: React.ComponentProps<typeof Button>): string {
	const { container } = render(<Button {...props}>label</Button>);
	const el = container.querySelector("button");
	if (!el) throw new Error("the button did not render");
	return el.className;
}

const variantClasses = (variant: "destructive" | "outline") => buttonClasses({ variant });

/** The selector the destructive variant uses for "disabled and not running". */
const DISABLED_IDLE = "[&:disabled:not([data-pending])]";

describe("the stylesheets the resolver reads", () => {
	it("reads the theme blocks out of tokens.css and the console's globals.css", () => {
		// Guards the parser: an empty map would make every lookup below throw for the wrong reason.
		expect(THEME.get("--color-foreground")).toBe("var(--foreground)");
		expect(THEMES.dark.get("--foreground")).toBe("var(--text-primary)");
		expect(THEMES.light.get("--text-primary")).not.toBe(THEMES.dark.get("--text-primary"));
		expect(THEMES.light.get("--status-failed-fg")).not.toBe(THEMES.dark.get("--status-failed-fg"));
	});

	it("resolves a var() fallback only when the name is undefined", () => {
		expect(resolveVars("var(--nope,var(--foreground))", THEMES.light)).toBe(resolveVars("var(--foreground)", THEMES.light));
		expect(resolveVars("var(--status-failed-fg,var(--foreground))", THEMES.dark)).toBe(FAILED_FG("dark"));
	});

	it("computes WCAG contrast from OKLCH (white on black is 21:1)", () => {
		expect(contrast("oklch(1 0 0)", "oklch(0 0 0)")).toBeCloseTo(21, 1);
	});
});

describe("the destructive confirm (AlertDialogAction variant=destructive)", () => {
	it.each(["light", "dark"] as const)(
		"has a foreground different from its background, ≥ 4.5:1, in the %s theme",
		(theme) => {
			const { fg, bg } = paint(confirmClasses({ variant: "destructive" }), theme);
			expect(fg).not.toBe(bg);
			expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
		},
	);

	it.each(["light", "dark"] as const)(
		"labels the destructive action in the failed-status red, ≥ 4.5:1 on the page, card and popover, in the %s theme",
		(theme) => {
			const classes = confirmClasses({ variant: "destructive" });
			const fg = colour(classes.action, "text", theme) ?? "";
			expect(fg).toBe(FAILED_FG(theme));
			expect(isRed(fg)).toBe(true);
			for (const [name, bg] of surfaces(theme)) {
				expect(contrast(fg, bg), `${theme} red on ${name}`).toBeGreaterThanOrEqual(4.5);
			}
		},
	);

	it("rejects the old per-dialog className, which painted the label in a token that does not exist", () => {
		const classes = confirmClasses({
			className: "bg-destructive text-destructive-foreground hover:bg-destructive/90",
		});
		expect(() => paint(classes, "dark")).toThrow(/text-destructive-foreground has no --color-destructive-foreground token/);
	});
});

// An armed destructive action must never look like the Cancel beside it.
describe("the destructive variant is not the outline variant", () => {
	it("has a different class list from outline", () => {
		expect(variantClasses("destructive")).not.toBe(variantClasses("outline"));
	});

	it.each(["light", "dark"] as const)(
		"draws a red border different from outline's, at ≥ 3:1 against the page, card and popover, in the %s theme",
		(theme) => {
			const destructive = colour(variantClasses("destructive"), "border", theme) ?? "";
			const outline = colour(variantClasses("outline"), "border", theme);
			expect(destructive).toBe(FAILED_FG(theme));
			expect(destructive).not.toBe(outline);
			for (const [name, bg] of surfaces(theme)) {
				expect(contrast(destructive, bg), `${theme} border on ${name}`).toBeGreaterThanOrEqual(3);
			}
		},
	);

	it("fails when the destructive class list paints outline's border (the instrument can go red)", () => {
		const regressed = "border border-input bg-transparent text-foreground";
		expect(colour(regressed, "border", "light")).toBe(colour(variantClasses("outline"), "border", "light"));
	});
});

// The maintainer ruling of 2027-01-01: red, in every state in which the action can run.
describe("the destructive variant is red in every armed state", () => {
	it.each(["light", "dark"] as const)("keeps the red label ≥ 4.5:1 over its hover fill on every surface, in the %s theme", (theme) => {
		const classes = variantClasses("destructive");
		const fg = colour(classes, "text", theme) ?? "";
		const hover = colour(classes, "bg", theme, "hover") ?? "";
		expect(colour(classes, "text", theme, "hover")).toBeNull();
		for (const [name, under] of surfaces(theme)) {
			expect(contrast(fg, hover, under), `${theme} hover on ${name}`).toBeGreaterThanOrEqual(4.5);
		}
	});

	it.each(["light", "dark"] as const)("keeps the red border on keyboard focus and draws the base ring outside it, in the %s theme", (theme) => {
		const classes = variantClasses("destructive");
		expect(colour(classes, "border", theme, "focus-visible")).toBe(FAILED_FG(theme));
		// The ring is the base one, shared with every variant — not removed, not recoloured.
		expect(classes.split(/\s+/)).toEqual(expect.arrayContaining(["focus-visible:ring-[3px]", "focus-visible:ring-ring/50"]));
	});

	it.each(["light", "dark"] as const)("drops the red when disabled and not running, and reads as a disabled outline, in the %s theme", (theme) => {
		const classes = buttonClasses({ variant: "destructive", disabled: true });
		expect(colour(classes, "text", theme, DISABLED_IDLE)).toBe(resolveVars("var(--foreground)", THEMES[theme]));
		expect(colour(classes, "border", theme, DISABLED_IDLE)).toBe(colour(variantClasses("outline"), "border", theme));
		expect(classes).toContain("disabled:opacity-50");
	});

	// A focusable-disabled trigger (`InspectorAction` with a `disabledReason`, #10852) carries
	// `aria-disabled="true"` and no `disabled`: it must drop the red the same way.
	it.each(["light", "dark"] as const)("drops the red when aria-disabled and not running, in the %s theme", (theme) => {
		const ARIA_IDLE = "[&[aria-disabled=true]:not([data-pending])]";
		const classes = buttonClasses({ variant: "destructive", "aria-disabled": true });
		expect(colour(classes, "text", theme, ARIA_IDLE)).toBe(resolveVars("var(--foreground)", THEMES[theme]));
		expect(colour(classes, "border", theme, ARIA_IDLE)).toBe(colour(variantClasses("outline"), "border", theme));
		const { container } = render(
			<Button variant="destructive" aria-disabled>
				Remove
			</Button>,
		);
		expect(container.querySelector("button")?.matches('[aria-disabled="true"]:not([data-pending])')).toBe(true);
	});

	it("keeps the red while pending: the pending button carries data-pending, which the idle-disabled rule excludes", () => {
		const { container } = render(
			<Button variant="destructive" pending>
				Deleting…
			</Button>,
		);
		const el = container.querySelector("button");
		expect(el?.hasAttribute("data-pending")).toBe(true);
		expect(el?.matches(":disabled:not([data-pending])")).toBe(false);
		const idle = render(
			<Button variant="destructive" disabled>
				Delete
			</Button>,
		).container.querySelector("button");
		expect(idle?.matches(":disabled:not([data-pending])")).toBe(true);
	});

	it("goes red on the #10811 class list, whose label was the text ink (the instrument can go red)", () => {
		const old = "border border-destructive bg-transparent text-destructive shadow-xs";
		for (const theme of ["light", "dark"] as const) {
			const fg = colour(old, "text", theme) ?? "";
			expect(fg).not.toBe(FAILED_FG(theme));
			expect(isRed(fg)).toBe(false);
		}
	});
});

describe("the destructive menu item", () => {
	/** Render an open menu with one destructive item and return its and the popup's class lists. */
	function itemClasses(disabled = false): { item: string; popup: string } {
		render(
			<DropdownMenu open>
				<DropdownMenuContent>
					<DropdownMenuItem variant="destructive" disabled={disabled}>
						Revoke token
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>,
		);
		const item = document.querySelector('[data-slot="dropdown-menu-item"]');
		const popup = document.querySelector('[data-slot="dropdown-menu-content"]');
		if (!item || !popup) throw new Error("the menu did not render");
		return { item: item.className, popup: popup.className };
	}

	it.each(["light", "dark"] as const)("is red at rest and highlighted, ≥ 4.5:1 on the popover and its highlight, in the %s theme", (theme) => {
		const { item } = itemClasses();
		const V = "data-[variant=destructive]";
		const rest = colour(item, "text", theme, V) ?? "";
		const lit = colour(item, "text", theme, `${V}:data-[highlighted]`) ?? "";
		const litBg = colour(item, "bg", theme, `${V}:data-[highlighted]`) ?? "";
		const popover = resolveVars("var(--popover)", THEMES[theme]);
		expect(rest).toBe(FAILED_FG(theme));
		expect(lit).toBe(FAILED_FG(theme));
		expect(contrast(rest, popover)).toBeGreaterThanOrEqual(4.5);
		expect(contrast(lit, litBg, popover)).toBeGreaterThanOrEqual(4.5);
	});

	it.each(["light", "dark"] as const)("drops the red when disabled, in the %s theme", (theme) => {
		const { item } = itemClasses(true);
		expect(colour(item, "text", theme, "data-[variant=destructive]:data-[disabled]")).toBe(
			resolveVars("var(--foreground)", THEMES[theme]),
		);
	});
});
