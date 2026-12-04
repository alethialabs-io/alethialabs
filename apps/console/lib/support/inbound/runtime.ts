// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The production wiring of the inbound support-email path (MAIL-L4 #7251): the service-role
// database, the reader-key S3 store, the console's attachment storage and the staff Slack notifier,
// bound into the ports `ingestInboundEmail` runs against. The route and the sweep both build their
// dependencies here, so they cannot drift apart.
//
// Staff are told through Slack only. The support@ inbox ALREADY has the email (Workspace delivers
// it there before forwarding it to SES), so an inbox email would duplicate it — and a mail sent TO
// support@ would itself come back through this path. No auto-reply goes to the sender either.

import { SUPPORT_ATTACHMENTS_BUCKET } from "@/lib/config/storage";
import { getServiceDb } from "@/lib/db";
import { slackCaseCreated, slackCaseReplied } from "@/lib/support/slack-notify";
import { storage } from "@/lib/storage";
import { createSupportInboundDirectory } from "./directory";
import type { SupportInboundConfig } from "./env";
import type { InboundCaseEvent, InboundIngestDeps } from "./ingest";
import { createSupportInboundObjectStore } from "./s3-store";

/** Tells the support Slack channel about a case an email created or added to. */
async function notifyStaff(event: InboundCaseEvent): Promise<void> {
	const args = {
		caseNumber: event.caseNumber,
		subject: event.subject,
		severity: event.severity,
		orgId: event.orgId,
	};
	if (event.kind === "case_created") await slackCaseCreated(args);
	else await slackCaseReplied(args);
}

/** The ingest ports for a fully configured inbound path. */
export function supportInboundDeps(config: SupportInboundConfig): InboundIngestDeps {
	const db = getServiceDb();
	return {
		db,
		store: createSupportInboundObjectStore(config),
		directory: createSupportInboundDirectory(db),
		attachments: {
			put: (key, body, contentType) =>
				storage.put(SUPPORT_ATTACHMENTS_BUCKET, key, body, contentType),
			del: (key) => storage.del(SUPPORT_ATTACHMENTS_BUCKET, key),
		},
		notify: notifyStaff,
	};
}
