// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Channel sender registry — maps a destination type to its transport. Adding a destination is one
// new file + one entry here + its place in CREATABLE_CHANNEL_TYPES (../destination-types.ts).
//
// The retired types (Slack, Rocket.Chat, Discord) have no sender: their rows are disabled, and a
// delivery that still reaches one is refused here and goes dead with that reason.

import type { AlertChannelType } from "@/lib/db/schema/enums";
import {
	type CreatableChannelType,
	isRetiredChannelType,
	RETIRED_TYPE_MESSAGE,
} from "../destination-types";
import { emailSender } from "./email";
import { googlechatSender } from "./googlechat";
import { incidentIoSender } from "./incidentio";
import { mattermostSender } from "./mattermost";
import { msteamsSender } from "./msteams";
import { pagerdutySender } from "./pagerduty";
import type { ChannelSender } from "./types";
import { webhookSender } from "./webhook";

const SENDERS: Record<CreatableChannelType, ChannelSender> = {
	webhook: webhookSender,
	email: emailSender,
	teams: msteamsSender,
	mattermost: mattermostSender,
	googlechat: googlechatSender,
	pagerduty: pagerdutySender,
	incident_io: incidentIoSender,
};

/** A sender for a retired type: every send and verify throws the retirement message. */
const RETIRED_SENDER: ChannelSender = {
	send: () => Promise.reject(new Error(RETIRED_TYPE_MESSAGE)),
	verify: () => Promise.reject(new Error(RETIRED_TYPE_MESSAGE)),
};

/** The sender for a channel type; a retired type gets one that refuses. */
export function getChannelSender(type: AlertChannelType): ChannelSender {
	if (isRetiredChannelType(type)) return RETIRED_SENDER;
	switch (type) {
		case "webhook":
		case "email":
		case "teams":
		case "mattermost":
		case "googlechat":
		case "pagerduty":
		case "incident_io":
			return SENDERS[type];
		default:
			return RETIRED_SENDER;
	}
}

export type { ChannelSender, DeliveryMessage } from "./types";
export { TEST_CONTEXT } from "./types";
