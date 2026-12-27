// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The rules every write of a destination follows, whichever surface made it (the console actions in
// app/server/actions/alerts.ts, the CLI route app/api/cli/channels/route.ts):
//   * a retired type is refused (./destination-types.ts);
//   * a Teams destination on a retired Office 365 connector URL is refused, with what to create;
//   * an email destination may list only members of the organization (./recipients.ts);
//   * a webhook's signing secret is generated here and returned once — never accepted as input.

import { decryptSecret, encryptSecret } from "@/lib/crypto/secrets";
import type { AlertChannelType } from "@/lib/db/schema/enums";
import type { EncryptedSecret } from "@/types/jsonb.types";
import {
	isRetiredChannelType,
	isRetiredTeamsUrl,
	RETIRED_TEAMS_URL_MESSAGE,
	RETIRED_TYPE_MESSAGE,
} from "./destination-types";
import { nonMemberMessage, nonMemberRecipients } from "./recipients";
import {
	generateSigningSecret,
	ROTATION_WINDOWS,
	rotateKeys,
	type RotationWindow,
	type WebhookSigningKeys,
} from "./webhook-signing";

/** The plaintext destination fields of one write. */
export interface DestinationDraft {
	type: AlertChannelType;
	recipients?: string[];
	url?: string;
	routingKey?: string;
}

/**
 * Why this draft cannot be saved for `orgId`, or null when it can. Reads the organization's members
 * only for an email draft.
 */
export async function destinationRefusal(orgId: string, draft: DestinationDraft): Promise<string | null> {
	if (isRetiredChannelType(draft.type)) return RETIRED_TYPE_MESSAGE;
	if (draft.type === "teams" && draft.url && isRetiredTeamsUrl(draft.url)) return RETIRED_TEAMS_URL_MESSAGE;
	if (draft.type === "email") {
		const outside = await nonMemberRecipients(orgId, draft.recipients ?? []);
		if (outside.length > 0) return nonMemberMessage(outside);
	}
	return null;
}

/** The encrypted secret of a NEW destination, and the webhook signing secret to show once. */
export function newDestinationSecret(draft: DestinationDraft): {
	secret: EncryptedSecret | null;
	signingSecret?: string;
} {
	const fields: Record<string, string> = {};
	if (draft.url) fields.url = draft.url;
	if (draft.routingKey) fields.routingKey = draft.routingKey;
	let signingSecret: string | undefined;
	if (draft.type === "webhook") {
		signingSecret = generateSigningSecret();
		fields.signingSecret = signingSecret;
	}
	return {
		secret: Object.keys(fields).length > 0 ? encryptSecret(fields) : null,
		...(signingSecret ? { signingSecret } : {}),
	};
}

/**
 * The encrypted secret after an edit that supplies a new URL or routing key: those fields replace the
 * stored ones, and everything else in the stored secret (a webhook's signing keys) is kept. Null when
 * the edit supplies neither, meaning "keep the stored secret as it is".
 */
export function editedDestinationSecret(
	stored: EncryptedSecret | null,
	draft: DestinationDraft,
): EncryptedSecret | null {
	if (!draft.url && !draft.routingKey) return null;
	const fields: Record<string, string> = stored ? { ...decryptSecret(stored) } : {};
	if (draft.url) fields.url = draft.url;
	if (draft.routingKey) fields.routingKey = draft.routingKey;
	return encryptSecret(fields);
}

/**
 * A webhook's secret after its signing secret is rotated, the new secret to show once, and when the
 * previous secret stops signing (null when there was no previous secret, so nothing overlaps).
 */
export function rotatedDestinationSecret(
	stored: EncryptedSecret | null,
	now: Date = new Date(),
	window: RotationWindow = "24h",
): {
	secret: EncryptedSecret;
	signingSecret: string;
	overlapUntil: string | null;
} {
	const fields: Record<string, string> = stored ? { ...decryptSecret(stored) } : {};
	const current: WebhookSigningKeys = {
		signingSecret: fields.signingSecret,
		signingSecretPrev: fields.signingSecretPrev,
		signingSecretRotatedAt: fields.signingSecretRotatedAt,
	};
	const { keys, secret } = rotateKeys(current, now);
	delete fields.signingSecretPrev;
	delete fields.signingSecretRotatedAt;
	fields.signingSecret = secret;
	if (keys.signingSecretPrev) fields.signingSecretPrev = keys.signingSecretPrev;
	if (keys.signingSecretRotatedAt) fields.signingSecretRotatedAt = keys.signingSecretRotatedAt;
	const overlapUntil = keys.signingSecretPrev ? new Date(now.getTime() + ROTATION_WINDOWS[window]).toISOString() : null;
	return { secret: encryptSecret(fields), signingSecret: secret, overlapUntil };
}

/**
 * A webhook's secret with the overlap ended: the previous secret is dropped, so only the current one
 * signs from the next delivery on. Null when there was no previous secret to drop.
 */
export function overlapEndedSecret(stored: EncryptedSecret | null): EncryptedSecret | null {
	if (!stored) return null;
	const fields: Record<string, string> = { ...decryptSecret(stored) };
	if (!fields.signingSecretPrev) return null;
	delete fields.signingSecretPrev;
	delete fields.signingSecretRotatedAt;
	return encryptSecret(fields);
}
