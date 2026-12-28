// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which destination types can be created, and which destinations Alethia has switched off. Every
// write path (the console actions, the CLI route) asks here, so the console form, the CLI and the API
// cannot disagree about what is offered.
//
// `alert_channel_type` still holds three retired values (lib/db/schema/enums.ts explains why they
// stay); refusing them is this module's job.

import { z } from "zod";
import type { AlertChannelType } from "@/lib/db/schema/enums";

/** The destination types a person can create, in the order the picker shows them. */
export const CREATABLE_CHANNEL_TYPES = [
	"email",
	"webhook",
	"pagerduty",
	"incident_io",
	"teams",
	"googlechat",
	"mattermost",
] as const satisfies readonly AlertChannelType[];

/** A destination type a person can create. */
export type CreatableChannelType = (typeof CREATABLE_CHANNEL_TYPES)[number];

/** Whether `type` is one a person can create. */
export function isCreatableChannelType(type: string): type is CreatableChannelType {
	return CREATABLE_CHANNEL_TYPES.some((t) => t === type);
}

/** The zod enum every create/update input validates its `type` against. */
export const creatableChannelTypeSchema = z.enum(CREATABLE_CHANNEL_TYPES);

/** The retired types: kept in the database enum, never offered. */
export const RETIRED_CHANNEL_TYPES = [
	"slack",
	"rocketchat",
	"discord",
] as const satisfies readonly AlertChannelType[];

/** Whether `type` is one of the retired destination types. */
export function isRetiredChannelType(type: AlertChannelType): boolean {
	return RETIRED_CHANNEL_TYPES.some((t) => t === type);
}

/** The display name of every destination type, the retired ones included (for notices and logs). */
export const CHANNEL_TYPE_NAMES: Record<AlertChannelType, string> = {
	email: "Email",
	webhook: "Webhook",
	pagerduty: "PagerDuty",
	incident_io: "incident.io",
	teams: "Microsoft Teams",
	googlechat: "Google Chat",
	mattermost: "Mattermost",
	slack: "Slack",
	rocketchat: "Rocket.Chat",
	discord: "Discord",
};

/** What a write that names a retired type is told. */
export const RETIRED_TYPE_MESSAGE =
	"Slack, Rocket.Chat and Discord destinations are no longer offered. Use email, a webhook, PagerDuty, incident.io, Microsoft Teams, Google Chat or Mattermost.";

// Office 365 connector hosts. Microsoft retired connector incoming webhooks in May 2026; a
// Workflows webhook ("When a Teams webhook request is received") lives on a Power Platform host.
const RETIRED_TEAMS_HOST = /(^|\.)webhook\.office\.com$/i;
const RETIRED_TEAMS_OUTLOOK_HOST = /^outlook\.office(365)?\.com$/i;

/**
 * Whether `url` is a legacy Office 365 connector URL for Teams (`*.webhook.office.com`, or the older
 * `outlook.office.com/webhook/…` form). Those stopped accepting posts in May 2026. An unparseable
 * URL is not one (the URL validator refuses it separately).
 */
export function isRetiredTeamsUrl(url: string): boolean {
	let host: string;
	let path: string;
	try {
		const parsed = new URL(url);
		host = parsed.hostname;
		path = parsed.pathname;
	} catch {
		return false;
	}
	if (RETIRED_TEAMS_HOST.test(host)) return true;
	return RETIRED_TEAMS_OUTLOOK_HOST.test(host) && /^\/webhook(b2)?\//i.test(path);
}

/** What saving a retired Teams connector URL is told: what to create instead. */
export const RETIRED_TEAMS_URL_MESSAGE =
	"Microsoft retired Office 365 connector webhooks in May 2026, so this URL no longer accepts messages. In Teams, create a workflow from the template \"Send webhook alerts to a channel\" (trigger: When a Teams webhook request is received) and paste its URL here.";
