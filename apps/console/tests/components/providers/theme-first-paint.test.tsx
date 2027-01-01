// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The theme is right at FIRST PAINT on a page React builds entirely on the client (page look round 4,
// 2027-01-01).
//
// An organization address that does not resolve — exactly where an old link lands after the org's URL
// changes — throws `notFound()` from `[org]/layout.tsx` while the document is still rendering. Next
// then sends its empty error shell (`<html id="__next_error__">`) and the browser renders the org 404
// from scratch. On that path next-themes' inline script is never executed (React does not run a script
// it creates) and its own effect is passive, i.e. after the browser has painted: the look measured
// stored dark, painted light, dark class ~280 ms later, plus React's "Encountered a script tag" warning.
//
// This renders the root layout's provider, with the root layout's exact props, around the org 404 on
// the client with a dark choice stored, and asserts:
//
// - the dark class is on <html> BEFORE any passive effect runs — so before the browser paints. The
//   probe is a passive effect inside the page: it runs after every layout effect and before
//   next-themes' own (a parent's passive effect runs after its children's). Without the wrapper's
//   layout effect, the first class write is next-themes' passive one, after the probe, and the first
//   assertion fails;
// - the client-created theme script is a data block, so React logs no script-tag warning for it.
//
// Its server half — the same tree's server HTML carries the script as executable JavaScript, and
// running it sets the class — is `theme-first-paint.server.test.tsx`, which needs a window-less
// renderer.

import { act, type ComponentProps, type ReactNode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PrivateNotFound from "@/app/(private)/not-found";
import { applyStoredTheme, ThemeProvider } from "@/components/providers/theme-provider";

vi.mock("next/link", () => ({
	default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) => (
		<a href={href} {...rest}>
			{children}
		</a>
	),
}));

/** What happened on <html>, and when, in order. */
let log: string[] = [];

/** A passive effect inside the page: it records how far the render had got when effects began. */
function PassiveProbe() {
	useEffect(() => {
		log.push("passive effects start");
	}, []);
	return null;
}

/** `matchMedia` answering the given scheme, as a browser would. */
function systemPrefers(scheme: "light" | "dark") {
	vi.stubGlobal(
		"matchMedia",
		vi.fn((query: string) => ({
			matches: query === "(prefers-color-scheme: dark)" && scheme === "dark",
			media: query,
			addListener: vi.fn(),
			removeListener: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			onchange: null,
			dispatchEvent: vi.fn(),
		})),
	);
}

let container: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
	log = [];
	document.documentElement.className = "";
	document.documentElement.removeAttribute("style");
	window.localStorage.clear();
	systemPrefers("light");
	const add = DOMTokenList.prototype.add;
	vi.spyOn(DOMTokenList.prototype, "add").mockImplementation(function (this: DOMTokenList, ...tokens: string[]) {
		if (this === document.documentElement.classList) log.push(`class ${tokens.join(" ")}`);
		add.apply(this, tokens);
	});
	container = document.createElement("div");
	document.body.appendChild(container);
});

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	container.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

/** Renders the root layout's provider around the org 404, on the client only (no server HTML). */
function renderOrgNotFound() {
	root = createRoot(container);
	act(() => {
		root?.render(
			<ThemeProvider attribute="class" defaultTheme="light" enableSystem>
				<PrivateNotFound />
				<PassiveProbe />
			</ThemeProvider>,
		);
	});
}

describe("the org 404, rendered on the client only (an unknown organization's address)", () => {
	it("has the stored dark theme on <html> before any passive effect runs, so before the first paint", () => {
		window.localStorage.setItem("theme", "dark");
		renderOrgNotFound();

		expect(log.indexOf("class dark")).toBeGreaterThanOrEqual(0);
		expect(log.indexOf("class dark")).toBeLessThan(log.indexOf("passive effects start"));
		expect(document.documentElement.classList.contains("dark")).toBe(true);
		expect(document.documentElement.classList.contains("light")).toBe(false);
		expect(document.documentElement.style.colorScheme).toBe("dark");
		expect(container.textContent).toContain("404");
	});

	it("logs no script-tag warning: the client-created theme script is a data block", () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		renderOrgNotFound();

		const scripts = [...container.querySelectorAll("script")];
		expect(scripts.map((script) => script.getAttribute("type"))).toEqual(["text/plain"]);
		expect(error.mock.calls.flat().join(" ")).not.toContain("Encountered a script tag");
	});
});

describe("applyStoredTheme — the same answer next-themes' inline script gives", () => {
	const LAYOUT: ComponentProps<typeof ThemeProvider> = { attribute: "class", defaultTheme: "light", enableSystem: true };

	it("with nothing stored, applies the default (light), not the system's dark", () => {
		systemPrefers("dark");
		applyStoredTheme(LAYOUT);
		expect(document.documentElement.className).toBe("light");
		expect(document.documentElement.style.colorScheme).toBe("light");
	});

	it("resolves a stored System choice through prefers-color-scheme", () => {
		systemPrefers("dark");
		window.localStorage.setItem("theme", "system");
		applyStoredTheme(LAYOUT);
		expect(document.documentElement.className).toBe("dark");
	});

	it("replaces the other theme's class rather than adding beside it", () => {
		document.documentElement.classList.add("light", "font-x");
		window.localStorage.setItem("theme", "dark");
		applyStoredTheme(LAYOUT);
		expect([...document.documentElement.classList].sort()).toEqual(["dark", "font-x"]);
	});

	it("leaves the page as it is when storage cannot be read", () => {
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("SecurityError");
		});
		applyStoredTheme(LAYOUT);
		expect(document.documentElement.className).toBe("");
	});
});
