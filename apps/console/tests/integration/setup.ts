// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Setup for the real-Postgres integration suite. Points the DB client at the dev stack
// (`pnpm db:up`) unless the real env already provides URLs, and makes `next-runtime-env`'s
// `env()` read straight from process.env (same shim as the unit setup). The suite assumes the
// dev DB is already migrated; `tests/integration/db.ts` skips everything if it's unreachable.

import { vi } from "vitest";
import type { NamespaceKeys, NestedKeyOf } from "next-intl";
import type { Messages } from "@/i18n/messages";

/** A namespace of the console catalogue, as `useTranslations` / `getTranslations` take it. */
type CatalogueNamespace = NamespaceKeys<Messages, NestedKeyOf<Messages>>;

// The documented dev-stack URLs (CLAUDE.md / .env.example). Real env wins if set.
process.env.ALETHIA_DATABASE_URL ||=
	"postgres://alethia:alethia-dev-secret@localhost:5433/alethia";
process.env.ALETHIA_APP_DATABASE_URL ||=
	"postgres://alethia_app:alethia-app-dev-secret@localhost:5433/alethia";

// Hermetic auth-config defaults. Some integration tests import server actions whose module graph
// pulls in lib/auth/owner → getAuthConfig(), which THROWS at import if these are unset (e.g. the
// reconcile suite imports maybeAutoHeal). The suite does no real auth flow, so dummy values are safe;
// real env wins if provided. Set BEFORE any test module loads (setupFiles run first).
process.env.BETTER_AUTH_SECRET ||= "integration-test-secret-not-used-for-real-auth";
process.env.BETTER_AUTH_URL ||= "http://localhost:3000";
process.env.NEXT_PUBLIC_APP_URL ||= "http://localhost:3000";

vi.mock("next-runtime-env", () => ({
	env: (key: string) => process.env[key],
}));

// The same English-only next-intl as the unit setup (tests/setup.ts), for the same reason: server
// actions here run with no request, and getLocale() would otherwise find no request config.
vi.mock("next-intl", async () => {
	const actual = await vi.importActual<typeof import("next-intl")>("next-intl");
	const { EN_MESSAGES } = await import("@/i18n/messages");
	// One translator per namespace, kept, as the real hook keeps it: a component that lists `t` in an
	// effect's dependencies must not see a new function on every render.
	const translators = new Map<string | undefined, unknown>();
	return {
		...actual,
		useLocale: () => "en",
		useTranslations: (namespace?: CatalogueNamespace) => {
			if (!translators.has(namespace)) {
				translators.set(namespace, actual.createTranslator({ locale: "en", messages: EN_MESSAGES, namespace, onError: (error) => { throw error; } }));
			}
			return translators.get(namespace);
		},
	};
});
vi.mock("next-intl/server", async () => {
	const { createTranslator } = await vi.importActual<typeof import("next-intl")>("next-intl");
	const { EN_MESSAGES } = await import("@/i18n/messages");
	return {
		getLocale: async () => "en",
		getMessages: async () => EN_MESSAGES,
		getTranslations: async (namespace?: CatalogueNamespace) =>
			createTranslator({ locale: "en", messages: EN_MESSAGES, namespace, onError: (error) => { throw error; } }),
		getRequestConfig: <T,>(factory: T) => factory,
	};
});
