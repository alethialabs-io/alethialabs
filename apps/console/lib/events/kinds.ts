// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The closed sets of the event contract (#10665). Pure, with no imports, so the drizzle schema, the
// client-side feed and the census can all read them. The database holds the same sets as CHECK
// constraints (lib/db/schema/authz.ts) and scripts/beta-checks/event-catalogue.mjs holds them for the
// catalogue; tests/lib/events/kinds.test.ts fails when either drifts from these.

/**
 * Who acted (DECISIONS A-32). The `actor_id` beside it is always the accountable person, read by kind:
 *
 * | kind     | actor_id is                                   | reads as                                   |
 * |----------|-----------------------------------------------|--------------------------------------------|
 * | `person` | the person                                    | "Dana Okoye"                               |
 * | `agent`  | the person the agent acts for                 | "Claude Code (agent) for Dana Okoye"       |
 * | `token`  | the person who minted the service token       | "ci-deploy (token) minted by Rafael Costa" |
 * | `git`    | the PR author when a member, else the system  | "PR #482 (git) by Mei Lin"                 |
 * | `system` | SYSTEM_ACTOR_ID                               | "Alethia"                                  |
 * | `staff`  | STAFF_ACTOR_ID                                | "Alethia support (staff)"                  |
 */
export const ACTOR_KINDS = ["person", "agent", "token", "git", "system", "staff"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

/** The surface an event arrived through (team views: "Through"). */
export const EVENT_VIA = ["console", "cli", "mcp", "assistant", "api", "git", "schedule", "runner"] as const;
export type EventVia = (typeof EVENT_VIA)[number];

/** The places a person has a "seen up to here" mark (`activity_last_seen.surface`). */
export const LAST_SEEN_SURFACES = ["activity", "notifications"] as const;
export type LastSeenSurface = (typeof LAST_SEEN_SURFACES)[number];

/** Whether a catalogued event names an environment. */
export const EVENT_ENVIRONMENT = ["required", "optional", "none"] as const;
export type EventEnvironment = (typeof EVENT_ENVIRONMENT)[number];
