// @vitest-environment node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The server half of `theme-first-paint.test.tsx`: wherever the server renders the org 404's tree, its
// HTML carries next-themes' no-flash script as EXECUTABLE JavaScript, and running that script sets the
// stored theme on <html> (page look round 4, 2027-01-01).
//
// This file runs without a DOM on purpose: the provider chooses the script's type by whether `window`
// exists, and under jsdom a "server" render would see one and render the inert client form. So the
// tree is rendered here the way the server renders it, and the script it emits is then run against a
// minimal stand-in for the browser to show it does what it is there for.
//
// What this cannot show, and the client half covers: an address whose layout throws `notFound()`
// while the document renders gets Next's empty error shell, which holds no script of ours at all.

import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import PrivateNotFound from "@/app/(private)/not-found";
import { ThemeProvider } from "@/components/providers/theme-provider";

vi.mock("next/link", () => ({
	default: ({ href, children }: { href: string; children?: ReactNode }) => <a href={href}>{children}</a>,
}));

/** The root layout's provider, with the root layout's props, around the org 404. */
function serverHtml(): string {
	return renderToString(
		<ThemeProvider attribute="class" defaultTheme="light" enableSystem>
			<PrivateNotFound />
		</ThemeProvider>,
	);
}

/** Every `<script>` in the HTML: its attributes as written, and its body. */
function scriptsIn(html: string): Array<{ attributes: string; body: string }> {
	return [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)].map((match) => ({
		attributes: match[1] ?? "",
		body: match[2] ?? "",
	}));
}

/** Runs a script body against a stand-in browser with `stored` in localStorage; returns <html>'s classes. */
function runInBrowser(body: string, stored: string | null): { classes: Set<string>; colorScheme: string } {
	const classes = new Set<string>(["font-vars"]);
	const style = { colorScheme: "" };
	const documentElement = {
		classList: {
			add: (...names: string[]) => names.forEach((name) => classes.add(name)),
			remove: (...names: string[]) => names.forEach((name) => classes.delete(name)),
		},
		setAttribute: () => {},
		style,
	};
	const run = new Function("document", "localStorage", "window", body);
	run({ documentElement }, { getItem: () => stored }, { matchMedia: () => ({ matches: false }) });
	return { classes, colorScheme: style.colorScheme };
}

describe("the org 404's server HTML", () => {
	it("carries the no-flash theme script as executable JavaScript", () => {
		const themeScripts = scriptsIn(serverHtml()).filter((script) => script.body.includes("localStorage"));
		expect(themeScripts).toHaveLength(1);
		const type = /\btype="([^"]*)"/.exec(themeScripts[0]?.attributes ?? "")?.[1];
		expect(type === undefined || type === "text/javascript").toBe(true);
	});

	it("whose script, run before paint, puts the stored dark theme on <html>", () => {
		const [script] = scriptsIn(serverHtml()).filter((candidate) => candidate.body.includes("localStorage"));
		// dangerouslySetInnerHTML is written as is, so the body is the script's source, unescaped.
		const body = script?.body ?? "";
		expect(runInBrowser(body, "dark")).toEqual({ classes: new Set(["font-vars", "dark"]), colorScheme: "dark" });
		expect(runInBrowser(body, null)).toEqual({ classes: new Set(["font-vars", "light"]), colorScheme: "light" });
	});
});
