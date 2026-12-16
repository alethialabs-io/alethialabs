// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The ENVIRONMENT state machine (`project_environments.status`, enum `project_status`) in the shared
// table shape (./table.ts).
//
// The table itself is NOT restated here. `ENV_TRANSITIONS` in lib/db/env-status.ts stays the one
// source: it is what `transitionEnv` passes to the `set_env_status` CAS, so a copy here could only
// drift from the writes. This module adds what the table alone does not say — the states (read from
// the pgEnum, not typed again), where an environment starts and where it ends — and holds the whole
// to `machineProblems` at import, so an edit to ENV_TRANSITIONS that strands a state or opens a way
// out of RELEASED fails the first test that loads it.
//
// The write-site census (scripts/exercise/state-census.mjs) holds every write of the column to this
// table: a status write that is not a `transitionEnv` event, the CAS function, an insert of DRAFT or
// a named escape (break-glass) fails it.

import { ENV_TRANSITIONS, type EnvTransitionContext } from "@/lib/db/env-status";
import { type ProjectStatus, projectStatus } from "@/lib/db/schema/enums";
import { defineMachine, type StateMachine } from "./table";

/** The environment's events: the keys of ENV_TRANSITIONS. */
export type EnvironmentEvent = EnvTransitionContext;

/**
 * The environment machine. RELEASED is the only terminal state: Alethia stopped managing the
 * environment (#6927) and it is in no event's from-set. DESTROYED is NOT terminal: a plan or a deploy
 * may be enqueued on it again (a fresh enqueue, which is what invariant I3 asks for).
 */
export const ENVIRONMENT_MACHINE: StateMachine<ProjectStatus, EnvironmentEvent> = defineMachine({
	name: "environment (project_environments.status)",
	states: projectStatus.enumValues,
	initial: ["DRAFT"],
	terminal: ["RELEASED"],
	table: ENV_TRANSITIONS,
});

/** The events a user's action queues a job with (the server actions); every other event is a runner's or a person's settle. */
export const ENVIRONMENT_ENQUEUE_EVENTS: readonly EnvironmentEvent[] = [
	"enqueuePlan",
	"enqueueDeploy",
	"enqueueDestroy",
	"enqueueAutoHeal",
];

/** The states in which a job is in flight on the environment, so no second one may be enqueued. */
export const ENVIRONMENT_IN_FLIGHT: readonly ProjectStatus[] = ["QUEUED", "PROVISIONING", "DESTROYING"];
