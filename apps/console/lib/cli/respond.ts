// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server";
import type { z } from "zod";
import type { CliEnvTarget } from "@/lib/cli/resolve-project";
import { log } from "@/lib/observability/log";

/**
 * A payload as the CLI receives it: normalized through JSON (Drizzle `Date`s become ISO strings),
 * then parsed and key-stripped by its wire contract. {@link cliJson} sends the result; the design
 * file snapshot (lib/jobs/design-file-snapshot.ts) freezes it, so both hold the same shape.
 */
export function parseCliWire<S extends z.ZodType>(schema: S, payload: unknown) {
	const wire: unknown = JSON.parse(JSON.stringify(payload));
	return schema.safeParse(wire);
}

/**
 * Serializes a CLI response and validates it against its wire contract before
 * sending. This is the backend half of the CLI type-safety guarantee: a route
 * physically cannot emit a shape that diverges from the contract the Go client
 * decodes, because the payload is parsed (and stripped to the contract) here.
 *
 * The payload is normalized through JSON first so Drizzle Date objects become
 * the ISO strings the contract models, then validated; the validated, key-
 * stripped data is what ships. A contract violation is a server bug, so it logs
 * and returns 500 rather than leaking a malformed body to the CLI.
 */
export function cliJson<S extends z.ZodType>(
	schema: S,
	payload: unknown,
	init?: ResponseInit,
): NextResponse {
	const parsed = parseCliWire(schema, payload);
	if (!parsed.success) {
		log.error("[cli] wire contract violation", { issues: parsed.error.issues });
		return NextResponse.json(
			{ error: "Internal contract error" },
			{ status: 500 },
		);
	}
	return NextResponse.json(parsed.data, init);
}

/**
 * Maps a failed `resolveCliWriteEnvironment` to its response. One helper so every env-scoped write
 * answers the two failure modes the same way, and so the statuses stay distinct: a 404 naming the
 * environment the caller asked for, versus a 400 about a project that has none. Reported the other
 * way round, "environment not found" reads as a project problem and sends the reader to the wrong
 * place.
 *
 * Narrowed on the `ok: false` arm, so adding a third failure reason is a type error here rather than
 * a silently generic message.
 */
export function cliEnvironmentError(
	target: Extract<CliEnvTarget, { ok: false }>,
): NextResponse {
	if (target.reason === "not-found") {
		return NextResponse.json(
			{ error: `Environment "${target.requested}" not found` },
			{ status: 404 },
		);
	}
	return NextResponse.json(
		{ error: "Project has no environment to target" },
		{ status: 400 },
	);
}
