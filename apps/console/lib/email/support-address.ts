// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { LEGAL_ENTITY } from "@repo/legal/entity";
import { env } from "next-runtime-env";

/**
 * The support inbox an email tells a person to write to: `SUPPORT_EMAIL` when the deployment sets
 * one (a self-host's own inbox; the same variable new support cases are sent to), else the
 * published address (`LEGAL_ENTITY.supportEmail`). Read when the email is written, so the template
 * names no address of its own.
 */
export function supportAddress(): string {
	return env("SUPPORT_EMAIL") || LEGAL_ENTITY.supportEmail;
}
