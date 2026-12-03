// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The env contract for inbound support email (MAIL-S2 #7249; the route and sweep are MAIL-L4).
//
// Transport: Workspace forwards support@ to SES receiving, which writes the raw MIME to S3 and
// notifies an SNS topic; the console fetches the object as a read-only IAM user that is NOT the SES
// sending key. Values live in the vault (`alethia/prod/env`); the non-secret ones come from the ops
// repo's `tofu output support_inbound`.
//
// Everything unset is a supported state — a self-hoster without SES receiving. The route then
// answers 503 naming the missing variable, and the sweep does nothing. A PARTIAL configuration is
// treated the same way: an inbound path that can verify a notification but cannot fetch its object
// (or the reverse) must not half-run.

import { allowedTopicArnsFromEnv } from "@/lib/email/ses-events-topic";

/** Comma-separated exact SNS topic ARNs the inbound route accepts (its own list, not the SES events one). */
export const SUPPORT_INBOUND_TOPIC_ARNS_ENV = "ALETHIA_SUPPORT_INBOUND_TOPIC_ARNS";
/** The bucket SES writes raw MIME into. */
export const SUPPORT_INBOUND_BUCKET_ENV = "ALETHIA_SUPPORT_INBOUND_BUCKET";
/** The key prefix the receipt rule writes under (`support/`); the object key is prefix + SES messageId. */
export const SUPPORT_INBOUND_PREFIX_ENV = "ALETHIA_SUPPORT_INBOUND_PREFIX";
/** The bucket's region (SES receives in eu-central-1). */
export const SUPPORT_INBOUND_REGION_ENV = "ALETHIA_SUPPORT_INBOUND_REGION";
/** Access key id of the read-only IAM user `alethia-support-inbound-reader`. */
export const SUPPORT_INBOUND_ACCESS_KEY_ID_ENV =
	"ALETHIA_SUPPORT_INBOUND_ACCESS_KEY_ID";
/** Secret access key of the read-only IAM user `alethia-support-inbound-reader`. */
export const SUPPORT_INBOUND_SECRET_ACCESS_KEY_ENV =
	"ALETHIA_SUPPORT_INBOUND_SECRET_ACCESS_KEY";

/** The fully configured inbound path. The secret is carried, never logged or rendered. */
export interface SupportInboundConfig {
	/** Exact SNS topic ARNs (malformed entries already dropped). Never empty. */
	topicArns: string[];
	bucket: string;
	/** Always ends in `/`. */
	prefix: string;
	region: string;
	credentials: { accessKeyId: string; secretAccessKey: string };
}

/** Either the whole contract, or the names of the variables that are missing (never their values). */
export type SupportInboundConfigResult =
	| { configured: true; config: SupportInboundConfig }
	| { configured: false; missing: string[] };

/** An S3 key prefix: path segments of safe characters, ending in `/`. */
const PREFIX = /^(?:[A-Za-z0-9._-]+\/)+$/;
/** An S3 bucket name (the DNS-compatible rules S3 enforces for new buckets). */
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** An AWS region code. */
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;

/** Reads `name` from the environment, trimmed; empty counts as unset. */
function read(name: string): string {
	return (process.env[name] ?? "").trim();
}

/**
 * Reads the inbound contract from the environment. A value that is present but malformed (a bucket
 * name with a slash, a prefix without its trailing `/`, a topic list whose every entry was dropped)
 * is reported as missing, so a typo refuses rather than fetching from the wrong place.
 */
export function readSupportInboundConfig(): SupportInboundConfigResult {
	const missing: string[] = [];

	const topicArns = allowedTopicArnsFromEnv(SUPPORT_INBOUND_TOPIC_ARNS_ENV);
	if (topicArns.length === 0) missing.push(SUPPORT_INBOUND_TOPIC_ARNS_ENV);

	const bucket = read(SUPPORT_INBOUND_BUCKET_ENV);
	if (!BUCKET.test(bucket)) missing.push(SUPPORT_INBOUND_BUCKET_ENV);

	const prefix = read(SUPPORT_INBOUND_PREFIX_ENV);
	if (!PREFIX.test(prefix)) missing.push(SUPPORT_INBOUND_PREFIX_ENV);

	const region = read(SUPPORT_INBOUND_REGION_ENV);
	if (!REGION.test(region)) missing.push(SUPPORT_INBOUND_REGION_ENV);

	const accessKeyId = read(SUPPORT_INBOUND_ACCESS_KEY_ID_ENV);
	if (!accessKeyId) missing.push(SUPPORT_INBOUND_ACCESS_KEY_ID_ENV);

	const secretAccessKey = read(SUPPORT_INBOUND_SECRET_ACCESS_KEY_ENV);
	if (!secretAccessKey) missing.push(SUPPORT_INBOUND_SECRET_ACCESS_KEY_ENV);

	if (missing.length > 0) return { configured: false, missing };
	return {
		configured: true,
		config: {
			topicArns,
			bucket,
			prefix,
			region,
			credentials: { accessKeyId, secretAccessKey },
		},
	};
}
