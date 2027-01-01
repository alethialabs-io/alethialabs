"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The bell's Mark all read: moves the person's server read mark (lib/notifications/read-mark.ts) to
// now, in the org the address names. It takes no input at all, so neither the person nor the org can
// come from the browser: both are the request's actor's. A credential that is not a person's own
// browser session is refused there.

import { z } from "zod";
import { defineAction } from "@/lib/actions/define-action";
import type { ActionResult } from "@/lib/actions/result";
import { authorizeQuiet } from "@/lib/authz/guard";
import { markBellRead } from "@/lib/notifications/read-mark";
import type { BellReadMark } from "@/lib/notifications/unread";

/** Mark all read takes nothing: an empty object, and nothing else. */
const markAllReadSchema = z.object({}).strict();

/** Marks everything in the bell read for the signed-in person in the current org. */
export async function markAllNotificationsRead(
	input: z.input<typeof markAllReadSchema> = {},
): Promise<ActionResult<BellReadMark>> {
	return defineAction({
		input: markAllReadSchema,
		run: async () => markBellRead(await authorizeQuiet("view", { type: "org" })),
	})(input);
}
