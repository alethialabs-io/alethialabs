// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Inbound support email (MAIL-L4 #7251; contract #7249). SES receiving writes each message sent to
// support@ into S3 and notifies an SNS topic, which POSTs here. The chain — body cap, envelope,
// exact topic ARN, signature, signature version, freshness, type — lives in
// lib/support/inbound/handler.ts; this file binds it to the production dependencies.
//
// Separate from /api/webhooks/ses on purpose: that route drives suppression from its own topic
// list, this one reads only ALETHIA_SUPPORT_INBOUND_TOPIC_ARNS, so a topic accepted by one is never
// accepted by the other. Everything unset ⇒ 503 naming the variables (a self-hoster without SES
// receiving).

import { verifySnsSignature } from "@/lib/email/sns-signature";
import { readSupportInboundConfig } from "@/lib/support/inbound/env";
import { handleSupportInboundPost } from "@/lib/support/inbound/handler";
import { ingestInboundEmail } from "@/lib/support/inbound/ingest";
import { supportInboundDeps } from "@/lib/support/inbound/runtime";

// node:crypto signature verification and the S3 SDK need the Node runtime.
export const runtime = "nodejs";

/** Receives one SNS delivery for the support-inbound topic. */
export async function POST(req: Request): Promise<Response> {
	return handleSupportInboundPost(req, {
		readConfig: readSupportInboundConfig,
		verifySignature: verifySnsSignature,
		confirmSubscription: async (url) => {
			const res = await fetch(url, { redirect: "error" });
			if (!res.ok) throw new Error(`subscription confirmation answered ${res.status}`);
		},
		ingest: (config, input) => ingestInboundEmail(supportInboundDeps(config), input),
		now: () => new Date(),
	});
}
