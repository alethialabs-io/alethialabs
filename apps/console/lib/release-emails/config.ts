// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";
import { deploymentMode } from "@/lib/billing/config";

/** What the release-email switch needs: the SES contact list and the SES sender settings. */
export interface ReleaseEmailsConfig {
	/** The SES contact list (`alethia`). */
	contactList: string;
	/** ALETHIA_SES_REGION. Never AWS_REGION: on the box that is us-east-1, not the SES account's region. */
	region: string;
	accessKeyId?: string;
	secretAccessKey?: string;
}

/**
 * The release-email settings, or null when this instance does not offer release emails. They are
 * Alethia's own announcements, so only the hosted service offers them, and only once the SES contact
 * list (ALETHIA_SES_CONTACT_LIST) and the SES region (ALETHIA_SES_REGION) are set. A self-managed
 * console has no switch.
 */
export function releaseEmailsConfig(
	env: Readonly<Record<string, string | undefined>> = process.env,
): ReleaseEmailsConfig | null {
	if (deploymentMode() !== "hosted") return null;
	const contactList = env.ALETHIA_SES_CONTACT_LIST?.trim();
	const region = env.ALETHIA_SES_REGION?.trim();
	if (!contactList || !region) return null;
	const accessKeyId = env.ALETHIA_SES_ACCESS_KEY_ID?.trim();
	const secretAccessKey = env.ALETHIA_SES_SECRET_ACCESS_KEY?.trim();
	return {
		contactList,
		region,
		...(accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : {}),
	};
}
