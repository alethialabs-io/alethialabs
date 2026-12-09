// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type { ComponentType } from "react";
import AcceptableUseBulgarian, { TRANSLATES as ACCEPTABLE_USE } from "./acceptable-use.bg";
import CookiesBulgarian, { TRANSLATES as COOKIES } from "./cookies.bg";
import PrivacyBulgarian, { TRANSLATES as PRIVACY } from "./privacy.bg";

/**
 * The Bulgarian translations of English-only legal pages, keyed by the English page's title (the
 * `title` its `LegalShell` receives).
 *
 * Terms, Refunds and Consumer rights carry their Bulgarian text inside their own file, under their
 * seal. These three have no Bulgarian original: each translation is a separate module, so the
 * sealed English bytes (`LEGAL_DOCUMENTS[].contentHash`) stay exactly as they were. A site's legal
 * frame looks the title up here and renders the translation after the English body, as the `#bg`
 * section — the same anchor the bilingual pages use.
 */
export const BULGARIAN_TRANSLATIONS: Readonly<Record<string, ComponentType>> = {
	[PRIVACY]: PrivacyBulgarian,
	[COOKIES]: CookiesBulgarian,
	[ACCEPTABLE_USE]: AcceptableUseBulgarian,
};
