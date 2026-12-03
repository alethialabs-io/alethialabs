"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The account dialog's "Release emails" switch: one email per official Alethia release, opt-in, off by
// default. The list lives in Resend (lib/release-emails/resend.ts), so both actions act on the
// signed-in user's own address, read from the session, and take no address from the browser.

import { headers } from "next/headers";
import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import { ActionRefusal, type ActionResult } from "@/lib/actions/result";
import { auth } from "@/lib/auth";
import { UnauthorizedError } from "@/lib/auth/errors";
import { releaseEmailsConfig } from "@/lib/release-emails/config";
import {
	createReleaseContactsClient,
	readReleaseSubscription,
	writeReleaseSubscription,
} from "@/lib/release-emails/resend";

/** What the switch shows: hidden where release emails are not offered, else on or off. */
export type ReleaseEmailsState = { available: false } | { available: true; subscribed: boolean };

/** The switch's input. */
const setReleaseEmailsSchema = z.object({ subscribed: z.boolean() });

/** Shown when this instance has no release emails, which the switch normally hides. */
const NOT_OFFERED = "Release emails are not offered on this instance.";

/**
 * Whether the signed-in user gets release emails. `available: false` on a self-managed instance or
 * before the Resend settings exist, so the dialog hides the switch rather than show one that cannot work.
 */
export async function getReleaseEmails(): Promise<ActionResult<ReleaseEmailsState>> {
	return defineAction({
		input: z.undefined(),
		run: async (): Promise<ReleaseEmailsState> => {
			const session = await auth.api.getSession({ headers: await headers() });
			if (!session?.user) throw new UnauthorizedError();
			const config = releaseEmailsConfig();
			if (!config) return { available: false };
			const client = createReleaseContactsClient(config.apiKey);
			return { available: true, subscribed: await readReleaseSubscription(client, config.segmentId, session.user.email) };
		},
	})(undefined);
}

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
			const client = createReleaseContactsClient(config.apiKey);
			await writeReleaseSubscription(client, config.segmentId, session.user.email, data.subscribed);
			return { subscribed: data.subscribed };
		},
	})(input);
}
