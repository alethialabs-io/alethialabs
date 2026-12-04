// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Typed reads of the raw rows `core.db.execute(sql…)` answers. A row of a shape this module does
// not understand THROWS: folding a broken read into "no row" is how a refusal turns into a grant.

import type { SQL } from "drizzle-orm";

/** What the SCIM module needs of a database: run one statement and read its rows. */
export interface ScimQueryRunner {
	execute(query: SQL): Promise<unknown[]>;
}

/** A row as an object, or a thrown error naming what was read. */
function asRecord(row: unknown, what: string): object {
	if (typeof row !== "object" || row === null) throw new Error(`scim: ${what} returned a non-object row`);
	return row;
}

/** The string column `column` of `row`. */
export function str(row: unknown, column: string, what: string): string {
	const value: unknown = Reflect.get(asRecord(row, what), column);
	if (typeof value !== "string") throw new Error(`scim: ${what} row has no string "${column}"`);
	return value;
}

/** The string column `column` of `row`, or null when it is SQL NULL. */
export function strOrNull(row: unknown, column: string, what: string): string | null {
	const value: unknown = Reflect.get(asRecord(row, what), column);
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new Error(`scim: ${what} row has no string "${column}"`);
	return value;
}

/** The boolean column `column` of `row`. */
export function bool(row: unknown, column: string, what: string): boolean {
	const value: unknown = Reflect.get(asRecord(row, what), column);
	if (typeof value !== "boolean") throw new Error(`scim: ${what} row has no boolean "${column}"`);
	return value;
}

/** The integer column `column` of `row` (postgres-js answers a bigint count as a string). */
export function int(row: unknown, column: string, what: string): number {
	const value: unknown = Reflect.get(asRecord(row, what), column);
	const parsed = typeof value === "string" ? Number(value) : value;
	if (typeof parsed !== "number" || !Number.isInteger(parsed)) {
		throw new Error(`scim: ${what} row has no integer "${column}"`);
	}
	return parsed;
}

/** The timestamp column `column` of `row`. */
export function date(row: unknown, column: string, what: string): Date {
	const value: unknown = Reflect.get(asRecord(row, what), column);
	const parsed = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
	if (parsed === null || Number.isNaN(parsed.getTime())) {
		throw new Error(`scim: ${what} row has no timestamp "${column}"`);
	}
	return parsed;
}

/** Whether `value` is a UUID, the shape of every row id this module looks up. */
export function isUuid(value: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
