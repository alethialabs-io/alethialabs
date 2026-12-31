// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// @repo/ui owns its own tests (the placement standard — see /TESTING.md): the design-system
// primitives + composed filters live here, so their unit/component tests live here too, in a
// package-level `tests/` dir (NOT co-located in `src/`, which would pollute the `./src/*.tsx`
// export glob + the apps' Tailwind `@source` scan). jsdom + React for component tests; coverage
// is uploaded to Codecov under the `ui` flag and merged with the other projects.

import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

import { TEST_TIMEOUT_MS } from "./tests/timeouts";

export default defineConfig({
	plugins: [react()],
	test: {
		environment: "jsdom",
		setupFiles: ["./tests/setup.ts"],
		include: ["./tests/**/*.test.{ts,tsx}"],
		alias: {
			// `react-phone-number-input/flags` is ~250 full SVG flag components. #1452 cut the
			// phone-input tests' cost by passing the library's `countries` prop, but CountrySelect
			// takes no such prop — it renders COUNTRY_OPTIONS straight from countries.ts
			// (`CountryCommand` in country-select.tsx), so every popover-open still mounts the entire set in jsdom.
			// That left country-select.test.tsx the slowest file in the package at ~50s, with its
			// worst test ~1.5s under the old per-test budget. Swapping a shape-compatible stub in
			// fixes it at the source, for both files. See tests/stubs/flags.tsx.
			"react-phone-number-input/flags": fileURLToPath(
				new URL("./tests/stubs/flags.tsx", import.meta.url),
			),
		},
		// The per-TEST budget. DERIVED from the per-WAIT budget in tests/timeouts.ts — the two are
		// different clocks and setting them independently is what flaked the required TypeScript job
		// twice (#1236 → #1402). Change the constants there, never a literal here.
		testTimeout: TEST_TIMEOUT_MS,
		coverage: {
			provider: "v8",
			// "json" writes coverage-final.json — the RAW statement map, and the artefact the
			// coverage ratchet (scripts/ts-coverage.mjs) measures. It is in vitest's DEFAULT
			// reporter set, but naming any `reporter` array REPLACES that default, so it has to
			// be listed explicitly here. json-summary stays for scripts/coverage-badge.mjs.
			reporter: ["text", "lcov", "json-summary", "json"],
			// Scope to OUR authored shared logic + composite components — the layer worth
			// unit/RTL-testing. Vendored shadcn/Radix primitives (button, dialog, card, …) are
			// presentational re-exports covered by e2e, NOT counted here — the same policy console
			// applies to its components/** (see apps/console/vitest.config.ts). Keeps the coverage
			// badge a representative "our code is tested" number, not vendored-wrapper noise.
			include: [
				"src/range.ts",
				"src/countries.ts",
				"src/quick-range-filter.tsx",
				"src/date-range-filter.tsx",
				// Authored behaviour: the language the date controls render in. The date-range suite
				// mounts the filter under DateLocaleProvider in Bulgarian and in en-GB.
				"src/date-locale.tsx",
				"src/facet-filter.tsx",
				"src/grouped-filter-dialog.tsx",
				"src/country-select.tsx",
				"src/phone-input.tsx",
				"src/view-toggle.tsx",
				"src/provider-icon.tsx",
				"src/copy-button.tsx",
				// Authored: a command with its prompt and copy button (the setup guide, the Clusters page).
				"src/command-line.tsx",
				"src/copy-text.ts",
				"src/command-search.ts",
				"src/status-badge.tsx",
				"src/filter-bar.tsx",
				"src/filter-chip.tsx",
				"src/filter-search.tsx",
				"src/multi-combobox.tsx",
				"src/popover.tsx",
				"src/select.tsx",
				"src/utils.ts",
				// Authored behaviour, not a vendored re-export: it drives base-ui's Menu from a
				// VIRTUAL anchor because React Flow swallows the pane's `contextmenu` when
				// `panOnDrag` includes button 2. `check-coverage-exclusions` is right that an
				// include allowlist is an exclusion with the sign flipped — leaving a new file out
				// of it silently drops it from the number, which is the same shape as a guard whose
				// "nothing found" and "nothing wrong" branches are one branch.
				"src/context-menu.tsx",
				// Authored behaviour: keeps a disabled control's reason reachable by pointer, keyboard
				// and screen reader (#4996). tests/disabled-reason.test.tsx proves each channel.
				"src/disabled-reason.tsx",
				// Authored behaviour (#6117): the toolbar's count pill is content-sized and its
				// skeleton shares the row's classes; a read-only value stays off the input surface.
				// tests/page-toolbar.test.tsx and tests/read-only-value.test.tsx prove each.
				"src/page-toolbar.tsx",
				"src/read-only-value.tsx",
				// Vendored, but with its own dedicated suite (tests/marker.test.tsx, moved here with
				// the file from the console in #6144) — the #4104 precedent: a file with a dedicated suite
				// is counted, not excluded.
				"src/marker.tsx",
				// Authored behaviour, promoted from the console in #6146: the server-vs-hydrated
				// answer every clock- and zone-reading surface gates on. tests/use-hydrated.test.tsx
				// proves the server render, the hydrating render and the render after.
				"src/use-hydrated.ts",
				// Authored behaviour: the wizard's step rail, footer, disclosure, step heading and
				// notices. tests/wizard.test.tsx proves what a screen reader is told, that "next" and
				// "submit" are different nodes, and when the disclosure opens and the heading takes focus.
				"src/wizard.tsx",
				// Counted since the wizard suite began rendering them: the step heading is a
				// SectionHeading and the footer's pending state is a Spinner. Both left the debt list in
				// coverage-exclusions.yaml for the scope rather than for a weaker claim.
				// tests/section-heading.test.tsx proves the heading's own slots.
				"src/section-heading.tsx",
				"src/spinner.tsx",
				// Authored behaviour (#7734): the list page's filter row, its order and its skeleton.
				// tests/list-toolbar.test.tsx proves the order, the right-aligned group and that the
				// skeleton is built from the same row.
				"src/list-toolbar.tsx",
				// Authored behaviour, promoted from the console in #7734 with their suite: the route
				// error surface and the region error render. tests/error-state.test.tsx proves each.
				"src/error-state.tsx",
				"src/region-error.tsx",
				// Authored behaviour: the primitives' own words, English by default and the app's
				// language under a provider. tests/ui-words.test.tsx proves both.
				"src/ui-words.tsx",
				// Authored behaviour (#10094): the feedback system's primitives. tests/notify.test.tsx,
				// inline-status, notice and system-banner prove each; sonner.tsx is the stack's host.
				"src/notify.tsx",
				"src/inline-status.tsx",
				"src/notice.tsx",
				"src/system-banner.tsx",
				"src/sonner.tsx",
			],
			// These shadcn/Radix wrappers are deliberately proved through the composed-component
			// suites that mount them, rather than counted in the authored-logic unit badge. Naming
			// them here makes that a durable tier decision instead of an allowlist omission.
			exclude: [
				"src/**/*.d.ts",
				"src/avatar.tsx",
				"src/badge.tsx",
				"src/button.tsx",
				"src/calendar.tsx",
				"src/collapsible.tsx",
				"src/command.tsx",
				"src/dialog.tsx",
				"src/input.tsx",
				"src/label.tsx",
				"src/sheet.tsx",
			],
		},
	},
});
