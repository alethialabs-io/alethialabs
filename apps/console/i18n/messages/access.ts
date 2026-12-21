// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Locale } from "../locales";
import bgAccess from "./bg/access.json";
import enAccess from "./en/access.json";

/**
 * The `access` namespace alone, per language, for the access pages' pure copy helpers
 * (`createTranslator` outside a React tree).
 *
 * They used to read the catalogue index (`./index.ts`, every namespace in both languages). Several of
 * them are imported by components every organization page loads (the invite dialog, the members table),
 * so the whole catalogue rode in each route's first-load JS — about 115 kB gzip, past R10's ceilings
 * (`apps/console/perf-budgets.yaml`). Importing only this namespace keeps the cost to what they use.
 * The shape is the English file's, so a key Bulgarian lacks still fails type-checking here as it does
 * in the parity test.
 */
export const ACCESS_MESSAGES: Readonly<Record<Locale, { access: typeof enAccess }>> = {
	en: { access: enAccess },
	bg: { access: bgAccess },
};
