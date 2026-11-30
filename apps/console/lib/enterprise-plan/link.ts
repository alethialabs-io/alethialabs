// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The activation link (#8081). A link is `{activation id}.{mac}`, where the MAC is HMAC-SHA256 under
// the deployment's auth secret over the id and the activation's `link_generation`. Nothing secret is
// stored: the row holds only the counter, and the outbox row that carries the link to the admin
// contact holds the id and the counter, so the sender rebuilds the link and no copy of it sits in the
// database. A resend bumps the counter, which retires every earlier link at once.
//
// Holding the link is not enough to use it: the person must also be signed in as the activation's
// one named contact, with a verified address (lib/enterprise-plan/activate.ts). The link only says
// WHICH activation, unguessably.

import { createHmac, timingSafeEqual } from "node:crypto";

/** The parts of a link token. */
export interface ParsedActivationLink {
	activationId: string;
	mac: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The MAC for one activation at one generation, base64url. */
function linkMac(activationId: string, generation: number, secret: string): string {
	return createHmac("sha256", secret).update(`enterprise-activation|${activationId}|${generation}`).digest("base64url");
}

/** The link token for `activationId` at `generation`, as it goes into the link's fragment. */
export function activationLinkToken(activationId: string, generation: number, secret: string): string {
	return `${activationId}.${linkMac(activationId, generation, secret)}`;
}

/**
 * The console address a link token opens: the token rides in the FRAGMENT (#8227), which the browser
 * never sends to a server, so it is in no access log and no Referer. The page reads it and passes it to
 * the server in a request body (the server actions, the order-form POST).
 */
export function activationLinkPath(token: string): string {
	return `/enterprise/activate#token=${encodeURIComponent(token)}`;
}

/** Reads a token into its id and MAC; null for anything not shaped like one. */
export function parseActivationLink(token: string): ParsedActivationLink | null {
	const dot = token.indexOf(".");
	if (dot <= 0 || token.length > 200) return null;
	const activationId = token.slice(0, dot).toLowerCase();
	const mac = token.slice(dot + 1);
	if (!UUID.test(activationId) || !/^[A-Za-z0-9_-]{43}$/.test(mac)) return null;
	return { activationId, mac };
}

/** Whether `link` is the current link of the activation at `generation`. Constant-time on the MAC. */
export function activationLinkMatches(link: ParsedActivationLink, generation: number, secret: string): boolean {
	const expected = Buffer.from(linkMac(link.activationId, generation, secret));
	const given = Buffer.from(link.mac);
	return expected.length === given.length && timingSafeEqual(expected, given);
}
