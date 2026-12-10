// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The inspector read log (#9136): one row per read, written BEFORE the read's records are answered.
// A read whose row cannot be written is not answered — an unrecorded inspector read is the one
// outcome this log exists to rule out. The table refuses UPDATE, DELETE and TRUNCATE for every role
// (programmables.sql: inspector_read_log_worm), so nothing here or elsewhere can rewrite it.

import { getServiceDb } from "@/lib/db";
import { type InspectorReadLogInsert, inspectorReadLog } from "@/lib/db/schema";

/** One read to record. */
export type InspectorRead = Omit<InspectorReadLogInsert, "id" | "readAt">;

/** A writer of read-log rows: the database's by default, a recorder in tests. */
export type ReadLogWriter = (read: InspectorRead) => Promise<void>;

/** Appends one read-log row. Throws when it cannot: the caller then refuses the read. */
export const appendInspectorRead: ReadLogWriter = async (read) => {
	await getServiceDb().insert(inspectorReadLog).values(read);
};
