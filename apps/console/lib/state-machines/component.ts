// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The COMPONENT state machine (`component_status` on every project component table — the cluster,
// network, DNS, databases, caches, queues, add-ons, BYO IaC sources and the rest) in the shared table
// shape (./table.ts). PX-L5b, #9388; spec §4.4, ruling D6.
//
// WHAT THE TABLE SAYS, AND WHY IT IS SO PERMISSIVE. A component row has no lifecycle of its own: it
// is a PROJECTION of its environment's machine. No write of the column tests the column — the census
// (docs/exercise/state-machines.md) lists every one as `unguarded` — because each is gated on the
// ENVIRONMENT instead:
//
//   * a deploy's writeback (finalizeDeployment) runs only when the environment's `deploySuccess` CAS
//     moved it, so a straggler success after a teardown writes nothing;
//   * a teardown's writeback runs only while the environment is still in `destroySuccess`'s from-set;
//   * the BYO module's in-flight states are written by the jobs status route as the job moves.
//
// So every event below fires from ANY state, and that is the honest declaration: a redeploy takes a
// DESTROYED component back to ACTIVE, a re-enabled add-on goes back to PENDING from wherever it was.
// What binds the machine is therefore not its own from-sets but its coupling to the environment, and
// that is invariant I8 — "no component is ACTIVE under an environment that is DESTROYED" — which the
// model test (tests/exercise/state/component-model.test.ts) checks over the joint machine, and the
// database tier (tests/integration/exercise-state-component.test.ts) against the real finalizer.
//
// UPDATING is in the enum and NOTHING writes it (the census finds no site); the UI and the CLI only
// read it. It is declared unwritten rather than given an event nobody fires: a state the machine
// cannot reach would fail `machineProblems`, and an event invented to reach it would be a table
// that disagrees with the code. The model test holds the census to this: the day a write of
// UPDATING appears, it fails and names the event to add.
//
// The write-site census (scripts/exercise/state-census.mjs, DECLARED) holds every write of the
// column to this table: an unguarded write must name a target an event reaches from every state, a
// computed target must come through `componentTarget`, an insert must write the initial state, and
// anything else is a named escape with its reason.

import { type ComponentStatus, componentStatus } from "@/lib/db/schema/enums";
import { defineMachine, type StateMachine, type TransitionTable } from "./table";

/** Why a component's status changes. */
export type ComponentEvent =
	| "reattach"
	| "applyStart"
	| "applySucceeded"
	| "applyFailed"
	| "destroyStart"
	| "destroySucceeded";

/** The states of the enum that no code path writes (see the file header). */
export const COMPONENT_UNWRITTEN: readonly ComponentStatus[] = ["UPDATING"];

/**
 * The events. Each fires from every written state — the column carries no guard of its own; the
 * environment's CAS is the guard (see the file header).
 */
export const COMPONENT_EVENTS = {
	// An add-on or BYO chart is (re-)enabled: its row is upserted back to PENDING.
	reattach: { from: ["PENDING", "CREATING", "ACTIVE", "FAILED", "DESTROYING", "DESTROYED"], to: "PENDING" },
	// An apply began (a BYO module's deploy started), or an in-cluster service is still converging
	// (ArgoCD reports it Progressing).
	applyStart: { from: ["PENDING", "CREATING", "ACTIVE", "FAILED", "DESTROYING", "DESTROYED"], to: "CREATING" },
	// The deploy succeeded (or ArgoCD reports the service Healthy). From DESTROYED too: a redeploy.
	applySucceeded: { from: ["PENDING", "CREATING", "ACTIVE", "FAILED", "DESTROYING", "DESTROYED"], to: "ACTIVE" },
	// The job failed (a BYO module), or ArgoCD reports the service Degraded or Missing.
	applyFailed: { from: ["PENDING", "CREATING", "ACTIVE", "FAILED", "DESTROYING", "DESTROYED"], to: "FAILED" },
	// A teardown began (a BYO module's destroy started).
	destroyStart: { from: ["PENDING", "CREATING", "ACTIVE", "FAILED", "DESTROYING", "DESTROYED"], to: "DESTROYING" },
	// The teardown succeeded, or a person recorded the environment's missing cluster as destroyed.
	destroySucceeded: { from: ["PENDING", "CREATING", "ACTIVE", "FAILED", "DESTROYING", "DESTROYED"], to: "DESTROYED" },
} satisfies TransitionTable<ComponentStatus, ComponentEvent>;

/** The written states: the enum, less the states nothing writes. */
const WRITTEN_STATES: readonly ComponentStatus[] = componentStatus.enumValues.filter((s) => !COMPONENT_UNWRITTEN.includes(s));

/**
 * The component machine. No terminal state: a destroyed component is brought back by a redeploy of
 * its environment (the environment's own DESTROYED is not terminal either — ENV_TRANSITIONS).
 */
export const COMPONENT_MACHINE: StateMachine<ComponentStatus, ComponentEvent> = defineMachine({
	name: "component (component_status)",
	states: WRITTEN_STATES,
	initial: ["PENDING"],
	terminal: [],
	table: COMPONENT_EVENTS,
});

/**
 * The status `event` writes. A write whose target is computed takes it from here, so the value is a
 * state of the table by construction (the census counts such a write as checked by this function).
 */
export function componentTarget(event: ComponentEvent): ComponentStatus {
	return COMPONENT_EVENTS[event].to;
}

/**
 * The event an ArgoCD health reading fires on an in-cluster component, or null when the reading says
 * nothing about it (no Application by that name, or an unknown health). Healthy settles it ACTIVE,
 * Progressing means it is still converging, Degraded means it failed.
 */
export function componentEventForHealth(health: string | undefined): ComponentEvent | null {
	switch (health) {
		case "Healthy":
			return "applySucceeded";
		case "Progressing":
			return "applyStart";
		case "Degraded":
			return "applyFailed";
		default:
			return null;
	}
}
