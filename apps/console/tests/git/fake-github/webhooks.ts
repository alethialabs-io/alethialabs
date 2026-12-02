// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Webhook deliveries from the fake GitHub (GIT-G13, #6888): the payload of an event, built from the
// fake's state, and the HTTP request GitHub would POST — the exact body signed with the App's webhook
// secret (HMAC-SHA256 in `X-Hub-Signature-256`), a delivery id and the event name. Handing the request
// to the webhook route (`app/api/webhooks/github/route.ts`) drives the real verify → claim → dispatch
// path; nothing about the signature is stubbed.

import { createHmac, randomUUID } from "node:crypto";
import type { FakeAccount, FakeGitHub } from "./server";

/** The URL the fake delivers to. Only its path matters to the route. */
export const WEBHOOK_URL = "https://console.alethia.test/api/webhooks/github";

/** The signature header value GitHub sends for `body` under `secret`. */
export function signatureFor(body: string, secret: string): string {
	return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

/** Options for one delivery. */
export interface DeliveryOptions {
	/** The delivery id; a redelivery from GitHub's log reuses the original's. Defaults to a fresh UUID. */
	deliveryId?: string;
	/** Signs with this secret instead of the App's, to test a forged delivery. */
	secret?: string;
	/** Sends no signature header at all. */
	unsigned?: boolean;
}

/** The signed request GitHub would POST for `event` with `payload`. */
export function webhookRequest(fake: FakeGitHub, event: string, payload: object, options: DeliveryOptions = {}): Request {
	const body = JSON.stringify(payload);
	const headers: Record<string, string> = {
		"content-type": "application/json",
		"user-agent": "GitHub-Hookshot/fake",
		"x-github-event": event,
		"x-github-delivery": options.deliveryId ?? randomUUID(),
		"x-github-hook-installation-target-type": "integration",
	};
	if (!options.unsigned) headers["x-hub-signature-256"] = signatureFor(body, options.secret ?? fake.app.webhookSecret);
	return new Request(WEBHOOK_URL, { method: "POST", headers, body });
}

/** The `repository` object of a payload. */
function repositoryJson(fake: FakeGitHub, fullName: string): Record<string, unknown> {
	const repo = fake.repository(fullName);
	return {
		id: repo.id,
		name: repo.name,
		full_name: repo.fullName,
		private: repo.private,
		default_branch: repo.defaultBranch,
		owner: { login: repo.owner, id: fake.account.id, type: fake.account.type },
	};
}

/** The `installation` object every App delivery carries. */
function installationJson(fake: FakeGitHub): Record<string, unknown> {
	return { id: fake.installationId, node_id: `I_${fake.installationId}` };
}

/** The payload of a `pull_request` event with `action` for pull request `number`, as it stands now. */
export function pullRequestPayload(
	fake: FakeGitHub,
	fullName: string,
	number: number,
	action: "opened" | "reopened" | "synchronize" | "edited" | "closed",
	sender?: FakeAccount,
): Record<string, unknown> {
	const repo = fake.repository(fullName);
	const pull = fake.pull(fullName, number);
	return {
		action,
		number,
		pull_request: fake.pullJson(repo, pull),
		repository: repositoryJson(fake, fullName),
		installation: installationJson(fake),
		sender: sender ?? (action === "closed" && pull.mergedBy ? pull.mergedBy : pull.user),
	};
}

/** The signed `pull_request` delivery for pull request `number`. */
export function pullRequestDelivery(
	fake: FakeGitHub,
	fullName: string,
	number: number,
	action: "opened" | "reopened" | "synchronize" | "edited" | "closed",
	options: DeliveryOptions = {},
): Request {
	return webhookRequest(fake, "pull_request", pullRequestPayload(fake, fullName, number, action), options);
}

/** The payload of a `push` event that moved `branch` from `before` to its current head. */
export function pushPayload(fake: FakeGitHub, fullName: string, branch: string, before: string, pusher: FakeAccount): Record<string, unknown> {
	const after = fake.head(fullName, branch);
	return {
		ref: `refs/heads/${branch}`,
		before,
		after,
		created: false,
		deleted: false,
		forced: false,
		head_commit: { id: after },
		pusher: { name: pusher.login },
		repository: repositoryJson(fake, fullName),
		installation: installationJson(fake),
		sender: pusher,
	};
}

/** The signed `push` delivery for `branch`. */
export function pushDelivery(
	fake: FakeGitHub,
	fullName: string,
	branch: string,
	before: string,
	pusher: FakeAccount,
	options: DeliveryOptions = {},
): Request {
	return webhookRequest(fake, "push", pushPayload(fake, fullName, branch, before, pusher), options);
}
