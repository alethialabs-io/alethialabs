"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The account dialog's "Release emails" switch: one email per official Alethia release, on by default
// for account holders, off once they object. The list is the SES contact list (lib/release-emails/subscription.ts has the rules). The
// switch READS its state over the GET read router (lib/rpc/procedures/account.ts); this is its write.
// It acts on the signed-in user's own address, read from the session, and takes no address from the
// browser.

import { headers } from "next/headers";
import { z } from "zod";
import { sentence } from "@/i18n/sentences";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { auth } from "@/lib/auth";
import { UnauthorizedError } from "@/lib/auth/errors";
import { releaseEmailsConfig } from "@/lib/release-emails/config";
import { releaseContactsFor } from "@/lib/release-emails/ses";
import { writeReleaseSubscription } from "@/lib/release-emails/subscription";

/** The switch's input. */
const setReleaseEmailsSchema = z.object({ subscribed: z.boolean() });

/** Shown when this instance has no release emails, which the switch normally hides. */
const NOT_OFFERED = sentence("releaseEmailsNotOffered");

/**
 * Turns release emails on or off for the signed-in user's own address, and answers the new state.
 * The address comes from the session, so a caller cannot subscribe or unsubscribe anyone else.
 */
export async function setReleaseEmails(input: z.input<typeof setReleaseEmailsSchema>): Promise<ActionResult<{ subscribed: boolean }>> {
	return defineAction({
		input: setReleaseEmailsSchema,
		run: async ({ input: data }) => {
			const session = await auth.api.getSession({ headers: await headers() });
			if (!session?.user) throw new UnauthorizedError();
			const config = releaseEmailsConfig();
			if (!config) throw new ActionRefusal("not-found", NOT_OFFERED);
			await writeReleaseSubscription(releaseContactsFor(config), session.user.email, data.subscribed);
			return { subscribed: data.subscribed };
		},
	})(input);
}
