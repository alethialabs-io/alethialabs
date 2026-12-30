// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The reads behind the MCP design tools' revision and idempotency (lib/ai/mcp/design.ts).
//
// An environment's design REVISION is the id of its latest design-write audit row (`CREATED` or
// `UPDATED`), the same number the board's review reads (lib/rpc/procedures/canvas.ts); which rows
// count is lib/projects/design-revision.ts. Audit rows are append-only, so the revision only ever
// grows, and any write to that environment's design moves it. A write to another environment of the
// project does not.
//
// A design tool's IDEMPOTENCY KEY is recorded on the audit row its write produced (`changes.
// idempotency_key`, see `DesignWriteOptions` in app/server/actions/projects.ts) as a SHA-256 over the
// organisation, the person and the caller's key. A repeated call finds that row and answers with the
// revision it made. Every read runs under the actor's RLS scope: the audit policy admits only rows of
// the actor's own organisation's projects.

import "server-only";
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Actor } from "@/lib/authz/types";
import { resolveCliWriteEnvironment } from "@/lib/cli/resolve-project";
import { withActorScope } from "@/lib/db";
import { auditLog, projects } from "@/lib/db/schema";
import { DESIGN_WRITE_ACTIONS, designWritesOfEnvironment } from "@/lib/projects/design-revision";
import { normalizeProjectName } from "@/lib/utils/slugify";
import type { KeyedCreate } from "./design";

/** The value a design write records for `key`, bound to the caller's organisation and person. */
export function designKeyHash(actor: Actor, key: string): string {
	return createHash("sha256").update(`design:${actor.orgId}:${actor.userId}:${key}`).digest("hex");
}

/**
 * Environment `environmentId`'s design revision: the id of its latest design-write audit row, or 0.
 * `environmentId` is a resolved environment id of `projectId`, never a name.
 */
export async function readDesignRevision(actor: Actor, projectId: string, environmentId: string): Promise<number> {
	return withActorScope(actor, async (tx) => {
		const [row] = await tx
			.select({ id: auditLog.id })
			.from(auditLog)
			.where(designWritesOfEnvironment(projectId, environmentId))
			.orderBy(desc(auditLog.id))
			.limit(1);
		return row?.id ?? 0;
	});
}

/**
 * The design revision of the environment a design tool addresses: `environmentId` as the write
 * resolves it (an id, a name or a stage; the project's default environment when undefined), so the
 * revision checked is the one of the environment the write would change. 0 when it resolves to none,
 * which the write then refuses. Called only after the caller was authorized for the project.
 */
export async function readEnvironmentDesignRevision(
	actor: Actor,
	projectId: string,
	environmentId: string | undefined,
): Promise<number> {
	const target = await resolveCliWriteEnvironment(projectId, environmentId);
	return target.ok ? readDesignRevision(actor, projectId, target.id) : 0;
}

/** The design write of project `projectId` that recorded `keyHash`: its revision, or null. */
export async function findKeyedDesignWrite(
	actor: Actor,
	projectId: string,
	keyHash: string,
): Promise<number | null> {
	return withActorScope(actor, async (tx) => {
		const [row] = await tx
			.select({ id: auditLog.id })
			.from(auditLog)
			.where(
				and(
					eq(auditLog.project_id, projectId),
					inArray(auditLog.action, [...DESIGN_WRITE_ACTIONS]),
					sql`${auditLog.changes}->>'idempotency_key' = ${keyHash}`,
				),
			)
			.orderBy(desc(auditLog.id))
			.limit(1);
		return row?.id ?? null;
	});
}

/**
 * The project of the actor's organisation named `name` (names are unique per organisation, ignoring
 * case and surrounding space), or null.
 */
export async function findProjectByName(actor: Actor, name: string): Promise<string | null> {
	return withActorScope(actor, async (tx) => {
		const [row] = await tx
			.select({ id: projects.id })
			.from(projects)
			.where(
				and(eq(projects.org_id, actor.orgId), sql`lower(${projects.project_name}) = lower(${normalizeProjectName(name)})`),
			)
			.limit(1);
		return row?.id ?? null;
	});
}

/**
 * `value` as JSON with every object's keys in sorted order, so that two requests that differ only in
 * the order their members were written hash the same. Arrays keep their order: it is meaningful.
 */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value)
			.filter(([, member]) => member !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/** The SHA-256 hex of a create request, over its canonical JSON. */
export function designRequestHash(request: unknown): string {
	return createHash("sha256").update(canonicalJson(request)).digest("hex");
}

/**
 * The project the actor's organisation created under `keyHash`: the CREATED row that recorded the
 * key, its project's name, and the request hash the row recorded (null on a row from before request
 * hashes were recorded). Null when no create recorded the key, or its project is gone.
 */
export async function findKeyedProjectCreate(actor: Actor, keyHash: string): Promise<KeyedCreate | null> {
	return withActorScope(actor, async (tx) => {
		const [row] = await tx
			.select({
				id: auditLog.id,
				projectId: projects.id,
				projectName: projects.project_name,
				requestHash: sql<string | null>`${auditLog.changes}->>'request_sha256'`,
			})
			.from(auditLog)
			.innerJoin(projects, eq(projects.id, auditLog.project_id))
			.where(
				and(
					eq(projects.org_id, actor.orgId),
					eq(auditLog.action, "CREATED"),
					sql`${auditLog.changes}->>'idempotency_key' = ${keyHash}`,
				),
			)
			.orderBy(desc(auditLog.id))
			.limit(1);
		if (!row) return null;
		return { projectId: row.projectId, revision: row.id, projectName: row.projectName, requestHash: row.requestHash };
	});
}
