// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Display + input metadata for each alert-channel transport (the DB enum
// `alert_channel_type`). `credential` tells the forms which input to render and how the
// destination is stored: a URL secret, email recipients, a PagerDuty routing key, or an incident.io
// alert source (its config ID or URL, and its secret token).
//
// The retired types (Slack, Rocket.Chat, Discord) keep a display entry so an existing, disabled row
// still reads correctly; they are never offered (CREATABLE_CHANNEL_TYPES decides the gallery).

import { CREATABLE_CHANNEL_TYPES, type CreatableChannelType } from "@/lib/alerts/destination-types";
import type { AlertChannelType } from "@/lib/db/schema/enums";

/** How a transport's destination is supplied/stored. */
export type ChannelCredential = "url" | "email" | "routingKey" | "alertSource";

export interface ChannelTypeMeta {
	/** 2–3 char mono fallback label. */
	mono: string;
	name: string;
	transport: string;
	desc: string;
	/** Destination placeholder (URL / address / key). */
	placeholder: string;
	credential: ChannelCredential;
}

export const CHANNEL_TYPE_META: Record<AlertChannelType, ChannelTypeMeta> = {
	slack: {
		mono: "SLK",
		name: "Slack",
		transport: "Incoming webhook",
		desc: "No longer offered.",
		placeholder: "",
		credential: "url",
	},
	email: {
		mono: "EML",
		name: "Email",
		transport: "SES relay",
		desc: "Deliver to people or a distribution list.",
		placeholder: "alerts@acme.cloud",
		credential: "email",
	},
	webhook: {
		mono: "WH",
		name: "Webhook",
		transport: "HTTPS POST",
		desc: "POST a JSON payload, signed per Standard Webhooks, to any HTTPS endpoint.",
		placeholder: "https://api.example.com/hooks/alethia",
		credential: "url",
	},
	discord: {
		mono: "DSC",
		name: "Discord",
		transport: "Webhook URL",
		desc: "No longer offered.",
		placeholder: "",
		credential: "url",
	},
	teams: {
		mono: "TMS",
		name: "Microsoft Teams",
		transport: "Workflows webhook",
		desc: "Post adaptive-card alerts to a Microsoft Teams channel through a Workflows webhook.",
		placeholder: "https://….powerplatform.com/…/workflows/…",
		credential: "url",
	},
	mattermost: {
		mono: "MM",
		name: "Mattermost",
		transport: "Incoming webhook",
		desc: "Post to a Mattermost channel via an incoming-webhook URL.",
		placeholder: "https://mattermost.example.com/hooks/…",
		credential: "url",
	},
	googlechat: {
		mono: "GC",
		name: "Google Chat",
		transport: "Webhook URL",
		desc: "Post to a Google Chat space via a webhook URL.",
		placeholder: "https://chat.googleapis.com/v1/spaces/…",
		credential: "url",
	},
	rocketchat: {
		mono: "RC",
		name: "Rocket.Chat",
		transport: "Incoming webhook",
		desc: "No longer offered.",
		placeholder: "",
		credential: "url",
	},
	pagerduty: {
		mono: "PD",
		name: "PagerDuty",
		transport: "Events API v2",
		desc: "Trigger and resolve PagerDuty incidents via an integration routing key.",
		placeholder: "Integration routing key",
		credential: "routingKey",
	},
	incident_io: {
		mono: "IIO",
		name: "incident.io",
		transport: "HTTP alert source",
		desc: "Fire and resolve alerts in incident.io through an HTTP alert source.",
		placeholder: "https://api.incident.io/v2/alert_events/http/…",
		credential: "alertSource",
	},
};

/** The types a person can add, in the order the type gallery presents them. */
export const CHANNEL_TYPE_ORDER: readonly CreatableChannelType[] = CREATABLE_CHANNEL_TYPES;

/** Every type in display order — the creatable ones, then the retired ones — for lists and facets. */
export const CHANNEL_TYPE_DISPLAY_ORDER: readonly AlertChannelType[] = [
	...CREATABLE_CHANNEL_TYPES,
	"slack",
	"rocketchat",
	"discord",
];
