// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The notifications bell's own read: the person's server read mark (lib/notifications/read-mark.ts).
// The bell's rows come from the domains that own them (`workspace.recentJobs`, `workspace.supportCases`,
// `alerts.feed`, `approvals.bell`); this answers only "what has this person already seen". Moving the
// mark is a write, so it is a server action (app/server/actions/notifications.ts), not a procedure.

import "server-only";

import { authorizeQuiet } from "@/lib/authz/guard";
import { type BellReadMark } from "@/lib/notifications/unread";
import { readBellMark } from "@/lib/notifications/read-mark";
import { query } from "@/lib/rpc/base";

/** The request's person's mark in the addressed org; the org comes from the actor, never the input. */
async function readMark(): Promise<BellReadMark> {
	const actor = await authorizeQuiet("view", { type: "org" });
	return readBellMark(actor);
}

/** The bell's reads. */
export const notificationsRouter = {
	/** When this person last marked the bell read in this org (null: never). */
	mark: query.handler(() => readMark()),
};
