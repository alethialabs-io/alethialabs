// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `POST /api/license/check` — Check a license (EDN-E4, #6939): verifies a pasted license on this
// self-managed instance and answers what installing it would do (lib/license/check.ts). A read: it
// stores nothing and writes no environment, so it has no destructive-actions entry.
//
// Who may call it is `license:manage` at instance scope (lib/license/manage.ts), in a browser
// session. The hosted service has no license, so the route does not exist there.

import { z } from "zod";
import { deploymentMode } from "@/lib/billing/config";
import { getInstanceEdition } from "@/lib/edition/instance-edition";
import { actorOrAnswer, json, requireJson } from "@/lib/git/app-registration/http";
import { checkPastedLicense } from "@/lib/license/check";
import { licenseManagementFor } from "@/lib/license/manage";

export const dynamic = "force-dynamic";
// The enterprise module verifies with node:crypto.
export const runtime = "nodejs";

/** The longest text accepted. A license is well under this; anything longer is not one. */
const MAX_LICENSE_LENGTH = 16_384;

/** The request body: the pasted license, trimmed and non-empty. */
const CheckBody = z.object({ license: z.string().trim().min(1).max(MAX_LICENSE_LENGTH) });

/** Checks a pasted license. */
export async function POST(req: Request): Promise<Response> {
	if (deploymentMode() === "hosted") return json(404, { error: "Not found." });
	const notJson = requireJson(req);
	if (notJson) return notJson;
	const who = await actorOrAnswer();
	if ("answer" in who) return who.answer;
	if (who.actor.credential !== "session" || !(await licenseManagementFor(who.actor)).canManage) {
		return json(403, { error: "Only someone who runs this instance can check a license." });
	}
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return json(400, { error: "Send a JSON body." });
	}
	const parsed = CheckBody.safeParse(body);
	// Text too long or empty is not a license; it is answered as one, not as a bad request.
	if (!parsed.success) return json(200, { result: { kind: "not-a-license" } });
	return json(200, { result: await checkPastedLicense(parsed.data.license, await getInstanceEdition()) });
}
