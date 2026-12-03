// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";
import { deploymentMode } from "@/lib/billing/config";

/** What the release-email switch needs: the Resend key and the segment release emails go to. */
export interface ReleaseEmailsConfig {
	apiKey: string;
	segmentId: string;
}

/**
 * The release-email settings, or null when this instance does not offer release emails. They are
 * Alethia's own announcements, so only the hosted service offers them, and only once both values are
 * set (`RESEND_RELEASES_API_KEY`, `RESEND_RELEASES_SEGMENT_ID`). A self-managed console has no switch.
 */
export function releaseEmailsConfig(
	env: Readonly<Record<string, string | undefined>> = process.env,
): ReleaseEmailsConfig | null {
	if (deploymentMode() !== "hosted") return null;
	const apiKey = env.RESEND_RELEASES_API_KEY?.trim();
	const segmentId = env.RESEND_RELEASES_SEGMENT_ID?.trim();
	if (!apiKey || !segmentId) return null;
	return { apiKey, segmentId };
}
