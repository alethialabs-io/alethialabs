// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// Readers for the untyped rows `db.execute` answers. A raw query's row is `unknown`; each reader
// narrows one column and THROWS on a shape it does not expect, so a query that drifted from the code
// fails loudly instead of being read as "absent".

/** The value of `column` in `row`, or undefined when the row is not an object. */
function field(row: unknown, column: string): unknown {
  return typeof row === "object" && row !== null ? Reflect.get(row, column) : undefined;
}

/** The string `column` of `row`. Throws when it is not a string. */
export function str(row: unknown, column: string): string {
  const value = field(row, column);
  if (typeof value !== "string") throw new Error(`audit-stream: column ${column} is not text`);
  return value;
}

/** The string `column` of `row`, or null when it is SQL NULL. Throws on any other shape. */
export function optStr(row: unknown, column: string): string | null {
  const value = field(row, column);
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error(`audit-stream: column ${column} is not text`);
  return value;
}

/** The boolean `column` of `row`. Throws when it is not a boolean. */
export function bool(row: unknown, column: string): boolean {
  const value = field(row, column);
  if (typeof value !== "boolean") throw new Error(`audit-stream: column ${column} is not a boolean`);
  return value;
}

/** The integer `column` of `row` (an `int4`, or an `int8` the driver hands back as text). */
export function int(row: unknown, column: string): number {
  const value = field(row, column);
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n)) {
    throw new Error(`audit-stream: column ${column} is not an integer`);
  }
  return n;
}

/** The raw `column` of `row`, for a jsonb value the caller narrows itself. */
export function json(row: unknown, column: string): unknown {
  return field(row, column);
}
