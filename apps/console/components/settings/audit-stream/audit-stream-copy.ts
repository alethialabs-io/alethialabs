// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words of the Streaming section on Settings › Activity (EDN-E8-UI, #8655), as the signed-off
// design (management design/audit-streaming-2026-12-05) draws them. Pure functions of a destination's
// view and the clock, so each row state is a unit test and the row, the sheet and the dialogs cannot
// word one fact two ways.
//
// THE WORKER'S WORDS. The delivery facts repeat what ee/src/audit-stream/worker.ts `stateNotice` says
// in the alert and the owners' email ("retrying, up to every 15 minutes", "Events are kept and sent
// once it recovers"), so the three places a state change reaches a person say the same thing.
//
// "STOPPED", NOT "INVALID". The API's third state reads as blame; the badge, the facts and the docs
// call it Stopped. "Paused" is `enabled = false`, not a fourth state: it wins over the state for the
// badge, and the state shows again on resume.

import { formatDate, formatRelative } from "@repo/format";
import type { StatusTier } from "@repo/ui/status-badge";
import type { AuditStreamDestinationView } from "@/lib/audit-stream/destinations";
import type { AuditStreamS3Trust } from "@/lib/rpc/procedures/audit-stream";
import type { AuditStreamConfig } from "@/types/jsonb.types";

/** A destination's kind. */
export type AuditStreamKind = AuditStreamConfig["kind"];

/** The kinds, in the order the sheet offers them. */
export const KIND_ORDER: readonly AuditStreamKind[] = ["webhook", "splunk_hec", "datadog", "s3"];

/** A kind's short name, as a row shows it beside the destination's name. */
export const KIND_LABEL: Record<AuditStreamKind, string> = {
	webhook: "Webhook",
	splunk_hec: "Splunk HEC",
	datadog: "Datadog Logs",
	s3: "Amazon S3",
};

/** A kind's full name, as the sheet titles it. */
export const KIND_TITLE: Record<AuditStreamKind, string> = {
	webhook: "Webhook",
	splunk_hec: "Splunk HTTP Event Collector",
	datadog: "Datadog Logs",
	s3: "Amazon S3",
};

/** What each kind does, under its name in the kind picker. */
export const KIND_BLURB: Record<AuditStreamKind, string> = {
	webhook:
		"HTTPS POST to your endpoint, JSON array or NDJSON. Signed with HMAC-SHA256 so you can check it came from Alethia.",
	splunk_hec: "Your HEC URL and token. Optional index, source and sourcetype.",
	datadog: "Your Datadog site and an API key. Datadog accepts events from the last 18 hours only.",
	s3: "One object per batch in your bucket. Alethia assumes a role you create; no access key is stored.",
};

/** What a kind's secret is called (S3 has none). */
export const SECRET_NOUN: Record<Exclude<AuditStreamKind, "s3">, string> = {
	webhook: "signing secret",
	splunk_hec: "HEC token",
	datadog: "API key",
};

/** The section's lead, above the rows. */
export const SECTION_DESCRIPTION =
	"Every activity event is sent to these destinations at least once. Each event has a stable id; deduplicate on it.";

/** The line a person who cannot manage members sees in place of the rows (#8655 Q7). */
export const MEMBER_LINE =
	"Streaming destinations are visible to people who can manage members, because a destination's address can carry a token. Ask an owner or admin.";

/** Datadog's intake limit, said on the sheet and on a paused or failing Datadog row. */
export const DATADOG_NOTICE_TITLE = "Datadog accepts events from the last 18 hours only";

/** The rest of the Datadog notice. */
export const DATADOG_NOTICE =
	"If this destination is failing or paused for longer, the older events cannot be sent. They are skipped and recorded as a gap in the activity log, and you can export them from there as CSV.";

/**
 * The docs page this section links to.
 *
 * Rendered with a plain `<a target="_blank">` (the console's docs-link convention), never `next/link`: `/docs` is not a console route but a rewrite to
 * the separate docs app (`next.config` → `DOCS_URL`), so the client router's viewport prefetch asks
 * the console for `/docs/…?_rsc=…` and gets a 404 (release gate run 47915717461, R6 on
 * `/[org]/~/settings/activity`).
 */
export const AUDIT_STREAMING_DOCS = "/docs/guides/access/audit-streaming";

/** The docs page's signature-verification section. */
export const VERIFY_SIGNATURE_DOCS = `${AUDIT_STREAMING_DOCS}#verify-the-webhook-signature`;

/** The docs page's allow-listing section. */
export const ALLOW_LISTING_DOCS = `${AUDIT_STREAMING_DOCS}#allow-the-delivery-addresses`;

/** Why "Add destination" is disabled at the limit. */
export function limitReason(max: number): string {
	return `An organization can stream to ${max} destinations. Delete one to add another.`;
}

/** The badge a destination shows: Paused wins over the delivery state. */
export function badgeOf(dest: Pick<AuditStreamDestinationView, "enabled" | "state">): {
	status: string;
	tier: StatusTier;
	label: string;
} {
	if (!dest.enabled) return { status: "paused", tier: "disabled", label: "Paused" };
	switch (dest.state) {
		case "active":
			return { status: "active", tier: "active", label: "Active" };
		case "failing":
			return { status: "failing", tier: "pending", label: "Failing" };
		case "invalid":
			return { status: "stopped", tier: "failed", label: "Stopped" };
	}
}

/** The host of a URL, or the URL itself when it does not parse. */
function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

/** Where a destination sends, as one line under its name. */
export function targetOf(config: AuditStreamConfig): string {
	switch (config.kind) {
		case "webhook":
			return `${config.url} · ${config.format === "ndjson" ? "NDJSON" : "JSON array"}`;
		case "splunk_hec":
			return [hostOf(config.url), config.index ? `index ${config.index}` : null].filter(Boolean).join(" · ");
		case "datadog":
			return [config.site, config.service ? `service ${config.service}` : null].filter(Boolean).join(" · ");
		case "s3":
			return `s3://${config.bucket}/${config.prefix ?? ""} · ${config.region}`;
	}
}

/** "1 failed attempt" / "14 failed attempts". */
function attempts(n: number): string {
	return n === 1 ? "1 failed attempt" : `${n} failed attempts`;
}

/**
 * The delivery facts of a row: what is happening, then (for some states) what that means. `now` is
 * the instant relative times are measured against.
 */
export function deliveryFacts(dest: AuditStreamDestinationView, now: Date): { fact: string; note: string | null } {
	const since = formatDate(dest.startsAt, "datetime");
	if (!dest.enabled) {
		return {
			fact: "Paused. Turn it back on to continue from where it stopped.",
			note:
				dest.kind === "datadog"
					? "Datadog only accepts events from the last 18 hours: anything older at resume is skipped and recorded as a gap."
					: "Nothing written while it is paused is lost: it is sent on resume, within the activity log's retention.",
		};
	}
	switch (dest.state) {
		case "active":
			if (dest.lastSuccessAt === null) {
				return {
					fact: `Waiting for the first delivery · streaming since ${since}. Nothing written before that is sent.`,
					note: null,
				};
			}
			return { fact: `Last delivered ${formatRelative(dest.lastSuccessAt, now)} · streaming since ${since}`, note: null };
		case "failing": {
			const parts = [
				dest.stateChangedAt
					? `${attempts(dest.consecutiveFailures)} since ${formatDate(dest.stateChangedAt, "datetime")}`
					: attempts(dest.consecutiveFailures),
				dest.nextAttemptAt
					? `retrying up to every 15 minutes, next attempt ${formatRelative(dest.nextAttemptAt, now)}`
					: "retrying up to every 15 minutes",
				dest.lastSuccessAt ? `last delivered ${formatRelative(dest.lastSuccessAt, now)}` : "nothing delivered yet",
			];
			return {
				fact: parts.join(" · "),
				note:
					dest.kind === "datadog"
						? "Events are kept and sent once it recovers; Datadog only accepts those from the last 18 hours. The owners were emailed when it started failing."
						: "Events are kept and sent once it recovers. The owners were emailed when it started failing.",
			};
		}
		case "invalid":
			return {
				fact: `${dest.stateChangedAt ? `Stopped ${formatDate(dest.stateChangedAt, "datetime")}` : "Stopped"}: the destination refused the request or its settings are not valid. Nothing is sent until you edit or re-validate it.`,
				note: "Events are kept for the activity log's retention.",
			};
	}
}

/** Where events already delivered stay, by kind. */
const DELIVERED_TO: Record<AuditStreamKind, string> = {
	webhook: "your receiver",
	splunk_hec: "Splunk",
	datadog: "Datadog",
	s3: "your bucket",
};

/** The delete confirmation's description, naming what is erased. */
export function deletionDescription(dest: Pick<AuditStreamDestinationView, "kind" | "config">): string {
	const where = DELIVERED_TO[dest.kind];
	const secret =
		dest.kind === "s3"
			? "No secret is stored for it; the role in your AWS account stays until you remove it."
			: `Its stored ${SECRET_NOUN[dest.kind]} is erased.`;
	return (
		`Streaming to it stops now. Events already delivered stay in ${where}; ` +
		`events not yet delivered are not sent anywhere. ${secret} This cannot be undone. ` +
		"The deletion is recorded in the activity log and streamed to your other destinations."
	);
}

/** The pause confirmation's description. */
export function pauseDescription(dest: Pick<AuditStreamDestinationView, "kind">): string {
	const datadog =
		dest.kind === "datadog"
			? " Datadog only accepts events from the last 18 hours; anything older at resume is skipped and recorded as a gap."
			: "";
	return (
		"Nothing is sent while it is paused, so your SIEM sees no Alethia events. Turn it back on to continue from " +
		`where it stopped. Events are kept for the activity log's retention.${datadog} The pause is recorded in the activity log.`
	);
}

/** The activity feed filtered to one destination's events, where its gaps are recorded (#8655 Q3). */
export function gapsHref(orgSlug: string, name: string): string {
	const query = new URLSearchParams({ eventTokens: "type:audit_stream_destination", search: name });
	return `/${orgSlug}/~/settings/activity?${query.toString()}`;
}

/** The host an AWS identity provider is named by: the issuer URL without its scheme. */
function issuerHost(issuer: string): string {
	return issuer.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

/** The role trust policy an S3 destination's role needs, with this organization's subject pinned. */
export function trustPolicyJson(trust: AuditStreamS3Trust & { issuer: string }): string {
	const host = issuerHost(trust.issuer);
	return JSON.stringify(
		{
			Version: "2012-10-17",
			Statement: [
				{
					Effect: "Allow",
					Principal: { Federated: `arn:aws:iam::<your account id>:oidc-provider/${host}` },
					Action: "sts:AssumeRoleWithWebIdentity",
					Condition: {
						StringEquals: {
							[`${host}:aud`]: trust.audience,
							[`${host}:sub`]: trust.subject,
						},
					},
				},
			],
		},
		null,
		2,
	);
}

/** The permission policy: write objects under the prefix, nothing else. */
export function permissionPolicyJson(bucket: string, prefix: string): string {
	const resource = `arn:aws:s3:::${bucket || "<bucket>"}/${prefix}*`;
	return JSON.stringify(
		{ Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "s3:PutObject", Resource: resource }] },
		null,
		2,
	);
}

/**
 * A new webhook signing secret: 32 random bytes from the browser's CSPRNG, base64url-encoded (43
 * characters). It lives only in the form until the save seals it; it is never sent anywhere else.
 */
export function generateSigningSecret(random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
	const bytes = random(new Uint8Array(32));
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
