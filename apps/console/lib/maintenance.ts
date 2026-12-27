// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod";

/**
 * A maintenance window the operator has announced (feedback system #10094, SPEC §2 row 20).
 * `scheduled` warns ahead of a window; `active` says it is happening now. Structured, never free
 * text, so every tab renders it in its own language from the catalogue.
 */
export const maintenanceNoticeSchema = z.object({
	state: z.enum(["scheduled", "active"]),
	/** When the window starts (ISO 8601). Required for `scheduled`. */
	startsAt: z.iso.datetime({ offset: true }).optional(),
	/** About how long it lasts, in minutes. */
	minutes: z.number().int().positive().max(24 * 60).optional(),
});

/** One announced maintenance window. */
export type MaintenanceNotice = z.infer<typeof maintenanceNoticeSchema>;

/**
 * Reads an announced window from its JSON form, or null when there is none or it does not parse.
 * A `scheduled` window without a start, or one whose start has passed, is no announcement at all:
 * an operator who forgets to clear it must not leave "maintenance on 3 Jan" on every screen in March.
 */
export function parseMaintenanceNotice(raw: unknown, now: number = Date.now()): MaintenanceNotice | null {
	let value: unknown = raw;
	if (typeof raw === "string") {
		if (!raw.trim()) return null;
		try {
			value = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	const parsed = maintenanceNoticeSchema.safeParse(value);
	if (!parsed.success) return null;
	const notice = parsed.data;
	if (notice.state === "scheduled") {
		if (!notice.startsAt) return null;
		const end = Date.parse(notice.startsAt) + (notice.minutes ?? 0) * 60_000;
		if (end < now) return null;
	}
	return notice;
}

/**
 * The window the operator announced through `ALETHIA_MAINTENANCE`, read on the SERVER at the time
 * of the call. Set it on the running service (`{"state":"scheduled","startsAt":"…","minutes":30}`,
 * then `{"state":"active"}`, then unset) and every open tab hears it on its realtime handshake: an
 * environment change restarts the service, which ends every stream, and each tab's reconnect reads
 * the new value. No build, no deploy.
 */
export function currentMaintenance(): MaintenanceNotice | null {
	return parseMaintenanceNotice(process.env.ALETHIA_MAINTENANCE);
}
