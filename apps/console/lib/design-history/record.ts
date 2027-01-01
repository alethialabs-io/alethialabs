// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// One Design history entry, as a design write records it in `audit_log.changes.design` (#10694) — in the
// same transaction as the change (STD-07 E2), so an entry exists exactly when the change committed, and a
// retried write that its idempotency key answers from the first result writes none.

import type { ResolvedScope } from "@/lib/authz/types";
import { actorFromScope } from "@/lib/events/actor";
import { EVENT_VIA, type EventVia } from "@/lib/events/kinds";
import { arrayIncludes } from "@/lib/type-guards";
import type { DesignChangeRecord, DesignComponentChange, EventChange } from "@/types/jsonb.types";
import { bound, DESIGN_DIFF_LIMITS } from "./diff";

/** What a design write knows about itself besides its diff. */
export interface DesignChangeContext {
	environmentId: string;
	actor: ResolvedScope;
	/** The surface the caller says it is; see {@link designSurfaceOf}. */
	surface?: EventVia;
	approvalId?: string | null;
}

/**
 * The surface a design write came through. The caller's own word wins: each write surface passes it
 * (the dock "console", the CLI route "cli", the MCP tools "mcp"). Without one, the credential's — an
 * agent OAuth token is MCP, a service token or CLI session is the CLI — and otherwise "console". A CLI
 * device login is bound as a plain session, so only the CLI route's own word can say "cli" for it.
 */
export function designSurfaceOf(actor: ResolvedScope, surface: unknown): EventVia {
	if (typeof surface === "string" && arrayIncludes(EVENT_VIA, surface)) return surface;
	return actorFromScope(actor).via ?? "console";
}

/** The Design history entry of one write: who, through what, under which approval, and what changed. */
export function designChangeRecord(ctx: DesignChangeContext, components: readonly DesignComponentChange[]): DesignChangeRecord {
	const actor = actorFromScope(ctx.actor);
	const diff = bound(components);
	return {
		environment_id: ctx.environmentId,
		surface: designSurfaceOf(ctx.actor, ctx.surface),
		actor: { kind: actor.kind, via: actor.via, credential_ref: actor.credentialRef },
		approval_id: ctx.approvalId ?? null,
		components: diff.components,
		truncated: diff.truncated,
	};
}

/**
 * The entry's changes as the Activity event's field-level diff (`design.changed`, `details.changes`):
 * each field named `<kind>.<component>.<field>`, an added or removed component as one field, bounded to
 * one component's worth of fields. Redaction carries over unchanged.
 */
export function designActivityChanges(record: DesignChangeRecord): EventChange[] {
	const out: EventChange[] = [];
	for (const c of record.components) {
		const subject = `${c.kind}.${c.name ?? c.kind}`;
		if (c.op === "added") out.push({ field: subject, from: null, to: "added" });
		else if (c.op === "removed") out.push({ field: subject, from: "present", to: null });
		else for (const f of c.fields) out.push({ ...f, field: `${subject}.${f.field}` });
	}
	return out.slice(0, DESIGN_DIFF_LIMITS.fieldsPerComponent);
}
