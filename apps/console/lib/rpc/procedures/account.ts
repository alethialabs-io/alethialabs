// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// The signed-in PERSON's own reads (ADR 0005 D1), as opposed to an org's: the account dialog reads
// them over the GET read router rather than as server actions. They answer the same at every org
// address, because they belong to the person.

import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { UnauthorizedError } from "@/lib/auth/errors";
import { releaseEmailsConfig } from "@/lib/release-emails/config";
import {
	createReleaseContactsClient,
	readReleaseSubscription,
	type ReleaseEmailsState,
} from "@/lib/release-emails/resend";
import { query } from "@/lib/rpc/base";

/**
 * Whether the signed-in person gets release emails, read from Resend for their own address (from the
 * session, never from the request's input). `available: false` where release emails are not offered
 * (a self-managed instance, or before the Resend settings exist), so the dialog hides the switch.
 */
export async function readReleaseEmails(): Promise<ReleaseEmailsState> {
	const config = releaseEmailsConfig();
	if (!config) return { available: false };
	const session = await auth.api.getSession({ headers: await headers() });
	if (!session?.user) throw new UnauthorizedError();
	const client = createReleaseContactsClient(config.apiKey);
	return {
		available: true,
		subscribed: await readReleaseSubscription(client, config.segmentId, session.user.email),
	};
}

/** The account domain's read procedures. */
export const accountRouter = {
	releaseEmails: query.handler(() => readReleaseEmails()),
};
