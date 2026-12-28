// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Microsoft Teams, through a Workflows webhook ("When a Teams webhook request is received"). POSTs a
// message with one Adaptive Card attachment, the body Microsoft recommends for Workflows: a severity
// line, the title and summary, a fact set for the details, and an "Open in Alethia" button when the
// event has a link.
//
// Office 365 connector URLs (`*.webhook.office.com`) were retired by Microsoft in May 2026. Saving one
// is refused (lib/alerts/destination-types.ts), a destination that still holds one is disabled
// (lib/alerts/retirement.ts), and this sender refuses one too rather than post into a URL that cannot
// answer. Workflows accepts any 2xx as success; there is no resolve round trip.

import type { AlertEventContext } from "@/types/jsonb.types";
import { decryptSecret } from "@/lib/crypto/secrets";
import { safeDeliver } from "@/lib/net/ssrf-guard";
import type { AlertChannel } from "@/lib/db/schema";
import type { AlertSeverity } from "@/lib/db/schema/enums";
import { isRetiredTeamsUrl, RETIRED_TEAMS_URL_MESSAGE } from "../destination-types";
import type { ChannelSender } from "./types";
import { DestinationHttpError, TEST_CONTEXT } from "./types";

const TIMEOUT_MS = 10_000;

// Adaptive Card text colours ("attention" is red, "warning" amber, "default" the host's ink).
const SEVERITY_COLOR: Record<AlertSeverity, string> = {
	info: "default",
	warning: "warning",
	critical: "attention",
};

const SEVERITY_LABEL: Record<AlertSeverity, string> = {
	info: "Info",
	warning: "Warning",
	critical: "Critical",
};

/** Reads the Workflows webhook URL from the channel's encrypted secret. */
function webhookUrl(channel: AlertChannel): string {
	const secret = channel.secret ? decryptSecret(channel.secret) : {};
	if (!secret.url) {
		throw new Error("Microsoft Teams channel has no webhook URL configured");
	}
	if (isRetiredTeamsUrl(secret.url)) throw new Error(RETIRED_TEAMS_URL_MESSAGE);
	return secret.url;
}

/** Fact-set entries from the populated event context. */
function facts(context: AlertEventContext): { title: string; value: string }[] {
	const out: { title: string; value: string }[] = [];
	const add = (title: string, value?: string) => {
		if (value) out.push({ title, value });
	};
	add("Project", context.project_id);
	add("Environment", context.environment_id);
	add("Job", context.job_id);
	add("Actor", context.actor_id);
	add("Action", context.action);
	add(
		"Resource",
		context.resource_type
			? `${context.resource_type}${context.resource_id ? ` ${context.resource_id}` : ""}`
			: undefined,
	);
	add("Reason", context.reason);
	add("Connector", context.connector_slug);
	return out;
}

/** The Workflows message: one Adaptive Card (schema 1.4). */
export function teamsMessage(context: AlertEventContext): Record<string, unknown> {
	const severity = context.severity ?? "warning";
	const body: Record<string, unknown>[] = [
		{
			type: "TextBlock",
			text: context.resolved ? "Resolved" : SEVERITY_LABEL[severity],
			color: context.resolved ? "good" : SEVERITY_COLOR[severity],
			weight: "bolder",
			size: "small",
		},
		{ type: "TextBlock", text: context.title, weight: "bolder", size: "medium", wrap: true },
	];
	if (context.summary) body.push({ type: "TextBlock", text: context.summary, wrap: true });
	const factSet = facts(context);
	if (factSet.length > 0) body.push({ type: "FactSet", facts: factSet });
	const content: Record<string, unknown> = {
		$schema: "http://adaptivecards.io/schemas/adaptive-card.json",
		type: "AdaptiveCard",
		version: "1.4",
		body,
	};
	// An Adaptive Card refuses a relative URL, so only an absolute link becomes a button.
	if (context.link && /^https:\/\//.test(context.link)) {
		content.actions = [{ type: "Action.OpenUrl", title: "Open in Alethia", url: context.link }];
	}
	return {
		type: "message",
		attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content }],
	};
}

async function post(channel: AlertChannel, context: AlertEventContext): Promise<void> {
	const res = await safeDeliver(webhookUrl(channel), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(teamsMessage(context)),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!res.ok) {
		throw new DestinationHttpError("Microsoft Teams", res.status, res.statusText);
	}
}

export const msteamsSender: ChannelSender = {
	send: post,
	verify: (channel) => post(channel, TEST_CONTEXT),
};
