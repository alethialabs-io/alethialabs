// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The event catalogue (#10665, DECISIONS A-65, STD-07 E1): every event the Activity log can hold, with
// its sentence, an example, the actor kinds that may cause it, the surfaces it arrives through, whether
// it names an environment, and whether its repeats fold into one row.
//
// The data is `catalogue.json` beside this file, so the census (scripts/beta-checks/event-catalogue.mjs,
// `pnpm check:beta`) can read it without a TypeScript loader. That census proves it in both directions:
// every event the code writes is listed, and every listed event is written (or is named debt in
// `catalogue-debt.json` with the issue that lifts it). This module parses it once with zod, so a
// malformed entry fails at import, in every test that touches it.
//
// Pure (no I/O beyond the JSON import), so the feed's client-side code can read it.

import { z } from "zod";
import catalogueJson from "@/lib/events/catalogue.json";
import { ACTOR_KINDS, EVENT_ENVIRONMENT, EVENT_VIA } from "@/lib/events/kinds";

const EVENT_ID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

const eventSpecSchema = z
	.object({
		/** Past tense, after the actor: "deployed project {resource}". */
		sentence: z.string().min(1),
		/** One whole example line, as the feed would render it. */
		example: z.string().min(1),
		actor_kinds: z.array(z.enum(ACTOR_KINDS)).min(1),
		via: z.array(z.enum(EVENT_VIA)).min(1),
		environment: z.enum(EVENT_ENVIRONMENT),
		/** Repeats of this event on one resource fold into one row (R-36 Q4). */
		fold: z.boolean(),
		/** A read the PDP records only when it is refused. */
		denied_only: z.boolean().optional(),
		/** The named event a new writer records instead of this legacy one (A-34). */
		replaced_by: z.string().regex(EVENT_ID).optional(),
	})
	.strict();

/** One catalogued event. */
export type EventSpec = z.infer<typeof eventSpecSchema>;

const catalogueSchema = z.object({ events: z.record(z.string().regex(EVENT_ID), eventSpecSchema) });

/** Every catalogued event, by id. Parsed once; a malformed catalogue throws here. */
export const EVENT_CATALOGUE: ReadonlyMap<string, EventSpec> = new Map(
	Object.entries(catalogueSchema.parse(catalogueJson).events),
);

/** The catalogued event `id`, or undefined. */
export function catalogueEntry(id: string): EventSpec | undefined {
	return EVENT_CATALOGUE.get(id);
}

/**
 * An event id from an action and a resource type, for a row with no `event` column: the action alone
 * when it is already dotted (`verify_exception.created`), else `<resource_type>.<action>`. The census
 * names sites with the same rule.
 */
export function legacyEventId(action: string, resourceType: string): string {
	return action.includes(".") ? action : `${resourceType}.${action}`;
}

/** The columns of a row {@link eventIdOf} reads. */
export interface EventColumns {
	event: string | null;
	action: string;
	resource_type: string;
}

/** A row's event id: its `event` column, or the legacy name of its action and resource type. */
export function eventIdOf(row: EventColumns): string {
	return row.event ?? legacyEventId(row.action, row.resource_type);
}

/**
 * Whether a row may fold with its repeats (R-36 Q4): only when its event is catalogued as foldable and
 * the row records something that happened as expected. A refusal is never folded, and a writer marks a
 * failed check with its own event (`drift.found`), which is not foldable.
 */
export function isFoldable(row: EventColumns & { decision: boolean }): boolean {
	if (!row.decision) return false;
	return catalogueEntry(eventIdOf(row))?.fold === true;
}
