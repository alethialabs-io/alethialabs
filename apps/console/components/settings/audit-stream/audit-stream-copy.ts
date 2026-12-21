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
import { createTranslator } from "next-intl";
import type { StatusTier } from "@repo/ui/status-badge";
import type { AuditStreamDestinationView } from "@/lib/audit-stream/destinations";
import type { AuditStreamS3Trust } from "@/lib/rpc/procedures/audit-stream";
import type { AuditStreamConfig } from "@/types/jsonb.types";
import { dateLocaleFor, type Locale } from "@/i18n/locales";
import bgAuditStreamCopy from "@/i18n/messages/bg/audit-stream-copy.json";
import enAuditStreamCopy from "@/i18n/messages/en/audit-stream-copy.json";

/**
 * This helper's words, per language: only its own namespace file, not the catalogue index or the whole
 * `access` namespace. Organization pages (members, teams, activity, approvals) import these helpers,
 * so whatever they import rides in those routes' first-load JS (R10, `apps/console/perf-budgets.yaml`).
 */
const AUDIT_STREAM_COPY: Readonly<Record<Locale, { auditStreamCopy: typeof enAuditStreamCopy }>> = {
	en: { auditStreamCopy: enAuditStreamCopy },
	bg: { auditStreamCopy: bgAuditStreamCopy },
};

/** The audit-streaming copy's translator for one interface language. */
function copyIn(locale: Locale) {
	return createTranslator({ locale, messages: AUDIT_STREAM_COPY[locale], namespace: "auditStreamCopy.copy" });
}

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
export function kindBlurb(kind: AuditStreamKind, locale: Locale = "en"): string {
	return copyIn(locale)(`blurb.${kind}`);
}

/** What a kind's secret is called (S3 has none). */
export function secretNoun(kind: Exclude<AuditStreamKind, "s3">, locale: Locale = "en"): string {
	return copyIn(locale)(`secret.${kind}`);
}

/** The section's lead, above the rows. */
export function sectionDescription(locale: Locale = "en"): string {
	return copyIn(locale)("sectionDescription");
}

/** The line a person who cannot manage members sees in place of the rows (#8655 Q7). */
export function memberLine(locale: Locale = "en"): string {
	return copyIn(locale)("memberLine");
}

/** Datadog's intake limit, said on the sheet and on a paused or failing Datadog row. */
export function datadogNoticeTitle(locale: Locale = "en"): string {
	return copyIn(locale)("datadogTitle");
}

/** The rest of the Datadog notice. */
export function datadogNotice(locale: Locale = "en"): string {
	return copyIn(locale)("datadogNotice");
}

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
export function limitReason(max: number, locale: Locale = "en"): string {
	return copyIn(locale)("limit", { max: String(max) });
}

/** The badge a destination shows: Paused wins over the delivery state. */
export function badgeOf(
	dest: Pick<AuditStreamDestinationView, "enabled" | "state">,
	locale: Locale = "en",
): {
	status: string;
	tier: StatusTier;
	label: string;
} {
	const t = copyIn(locale);
	if (!dest.enabled) return { status: "paused", tier: "disabled", label: t("badge.paused") };
	switch (dest.state) {
		case "active":
			return { status: "active", tier: "active", label: t("badge.active") };
		case "failing":
			return { status: "failing", tier: "pending", label: t("badge.failing") };
		case "invalid":
			return { status: "stopped", tier: "failed", label: t("badge.stopped") };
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
export function targetOf(config: AuditStreamConfig, locale: Locale = "en"): string {
	switch (config.kind) {
		case "webhook":
			return `${config.url} · ${config.format === "ndjson" ? "NDJSON" : copyIn(locale)("jsonArray")}`;
		case "splunk_hec":
			return [hostOf(config.url), config.index ? `index ${config.index}` : null].filter(Boolean).join(" · ");
		case "datadog":
			return [config.site, config.service ? `service ${config.service}` : null].filter(Boolean).join(" · ");
		case "s3":
			return `s3://${config.bucket}/${config.prefix ?? ""} · ${config.region}`;
	}
}

/** "1 failed attempt" / "14 failed attempts". */
function attempts(n: number, locale: Locale): string {
	return copyIn(locale)("attempts", { count: n });
}

/**
 * The delivery facts of a row: what is happening, then (for some states) what that means. `now` is
 * the instant relative times are measured against.
 */
export function deliveryFacts(
	dest: AuditStreamDestinationView,
	now: Date,
	locale: Locale = "en",
): { fact: string; note: string | null } {
	const t = copyIn(locale);
	const dateLocale = dateLocaleFor(locale);
	const at = (iso: string) => formatDate(iso, "datetime", undefined, dateLocale);
	const since = at(dest.startsAt);
	if (!dest.enabled) {
		return {
			fact: t("pausedFact"),
			note: dest.kind === "datadog" ? t("pausedDatadog") : t("pausedNote"),
		};
	}
	switch (dest.state) {
		case "active":
			if (dest.lastSuccessAt === null) {
				return { fact: t("waiting", { since }), note: null };
			}
			return { fact: t("lastDelivered", { when: formatRelative(dest.lastSuccessAt, now, dateLocale), since }), note: null };
		case "failing": {
			const parts = [
				dest.stateChangedAt
					? t("attemptsSince", { attempts: attempts(dest.consecutiveFailures, locale), since: at(dest.stateChangedAt) })
					: attempts(dest.consecutiveFailures, locale),
				dest.nextAttemptAt
					? t("retryingNext", { when: formatRelative(dest.nextAttemptAt, now, dateLocale) })
					: t("retrying"),
				dest.lastSuccessAt ? t("lastDeliveredLower", { when: formatRelative(dest.lastSuccessAt, now, dateLocale) }) : t("nothingYet"),
			];
			return {
				fact: parts.join(" · "),
				note: dest.kind === "datadog" ? t("failingDatadog") : t("failingNote"),
			};
		}
		case "invalid":
			return {
				fact: t("invalidFact", {
					stopped: dest.stateChangedAt ? t("stoppedAt", { when: at(dest.stateChangedAt) }) : t("stopped"),
				}),
				note: t("invalidNote"),
			};
	}
}

/** The delete confirmation's description, naming what is erased. */
export function deletionDescription(
	dest: Pick<AuditStreamDestinationView, "kind" | "config">,
	locale: Locale = "en",
): string {
	const t = copyIn(locale);
	return t("deletion", { where: t(`where.${dest.kind}`), secret: t(`erased.${dest.kind}`) });
}

/** The pause confirmation's description. */
export function pauseDescription(dest: Pick<AuditStreamDestinationView, "kind">, locale: Locale = "en"): string {
	const t = copyIn(locale);
	return t("pause", { datadog: dest.kind === "datadog" ? t("pauseDatadog") : "" });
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
