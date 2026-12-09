// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { Locale } from "./locales";
import type { Messages } from "./messages";

/**
 * Types every `useTranslations` / `getTranslations` call against the English catalogue, so a key
 * that does not exist fails type-checking rather than rendering the raw key to a buyer. (Argument
 * names are NOT typed: a JSON import widens each message to `string`. The parity test checks that
 * every language uses the same `{arguments}` as English.)
 */
declare module "next-intl" {
	interface AppConfig {
		Locale: Locale;
		Messages: Messages;
	}
}
