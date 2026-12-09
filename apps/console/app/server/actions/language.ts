"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The account-settings language choice's write to the profile. The choice mirrors itself in
// LOCALE_COOKIE on this browser; this stores it on the signed-in user's profile, which is the saved
// setting, so it follows them to another browser (lib/i18n/profile-locale.ts). It acts on the session's own user and takes no user id from the browser.

import { headers } from "next/headers";
import { z } from "zod";
import { LOCALES } from "@/i18n/locales";
import { defineAction } from "@/lib/actions/define-action";
import type { ActionResult } from "@/lib/actions/result";
import { auth } from "@/lib/auth";
import { writeProfileLocale } from "@/lib/i18n/profile-locale";

/** The switch's input: one of the console's languages. */
const setInterfaceLanguageSchema = z.object({ locale: z.enum(LOCALES) });

/**
 * Stores the interface language on the signed-in user's profile. Signed out there is no profile to
 * store it on; the choice is only offered in account settings, where there always is one.
 */
export async function setInterfaceLanguage(
	input: z.input<typeof setInterfaceLanguageSchema>,
): Promise<ActionResult<{ stored: boolean }>> {
	return defineAction({
		input: setInterfaceLanguageSchema,
		run: async ({ input: data }) => {
			const session = await auth.api.getSession({ headers: await headers() });
			if (!session?.user) return { stored: false };
			await writeProfileLocale(session.user.id, data.locale);
			return { stored: true };
		},
	})(input);
}
