// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The release rule (GP-D2-05): who must approve a new version of the app in one environment. This file
// READS it and nothing else. It writes nothing, gates nothing and renders nothing. The ship path, the
// change request and the pages ask it.
//
// The printed promise: "Nothing reaches production without a person, by default — and only an owner
// can change that, through an approval."
//
// | Stored `release_rule` | Stage        | The rule | Source        |
// |-----------------------|--------------|----------|---------------|
// | NULL                  | production   | person   | stage_default |
// | NULL                  | development  | on_push  | stage_default |
// | NULL                  | staging      | on_push  | stage_default |
// | person / on_push      | a known one  | as set   | set           |
// | anything else         | any          | person   | unreadable    |
// | any                   | unknown      | person   | unreadable    |
// | (row missing/failed)  |              | person   | unreadable    |
//
// What the stage default matches today. No environment ships a new version on push yet: a push only
// rescans (lib/git/rescan/webhook.ts). Today's deploy table (policy.ts, `applyRequirement`) already
// splits the stages the same way. On production, no credential deploys without a person: a service
// token's deploy is never `automatic` there. On development and staging, an owner can already let a
// service token deploy with no person (`auto_approve_environment_ids`). So `person` for production
// keeps today's behaviour exactly, and `on_push` for the other stages keeps the stage where a deploy
// can already happen with no person. tests/lib/approvals/release-rule.test.ts derives both from
// `applyRequirement`. Nothing acts on `on_push` until the ship-on-push lane wires it. Until then this
// column changes no behaviour at all.
//
// "Ships on push" covers the app image and its environment variables only (R-25). A change to cloud
// resources or cost waits for a person in every environment, whatever the rule says.
// `mayShipWithoutPerson` answers that, and `cloud_resources` is never in any rule's list.
//
// Changing the rule (A-67, A-71, A-73) is an owner's request in the console, through the same
// single-use approval as an apply, in both directions. No agent, token or tool may change it:
// `releaseRuleChangeRefusal` says so with `release_rule_person_only`.

import { eq } from "drizzle-orm";
import type { CredentialKind } from "@/lib/authz/types";
import { projectEnvironments } from "@/lib/db/schema";
import { RELEASE_RULES, type ReleaseRule } from "@/lib/db/schema/project-environments";
import type { Executor } from "./binding";

/** The rule anything not understood reads as (A-76): a person approves each release. */
export const STRICTEST_RELEASE_RULE: ReleaseRule = "person";

/** What a new version can change. Only the first two can ever ship without a person. */
export const RELEASE_CHANGES = ["image", "environment_variables", "cloud_resources"] as const;
/** One kind of change a new version carries. */
export type ReleaseChange = (typeof RELEASE_CHANGES)[number];

/** What `on_push` lets ship with no person (R-25). It never includes `cloud_resources`. */
export const ON_PUSH_SHIPS: readonly ReleaseChange[] = ["image", "environment_variables"];

/** Where a reading came from. `unreadable` always carries the strictest rule. */
export type ReleaseRuleSource = "stage_default" | "set" | "unreadable";

/** The columns the reader needs. Wider than the row type, so a raw or legacy row is accepted too. */
export interface ReleaseRuleRow {
	stage: string | null | undefined;
	release_rule: string | null | undefined;
	release_rule_set_by?: string | null;
	release_rule_set_at?: Date | null;
}

/** One environment's release rule as every caller reads it. */
export interface ReleaseRuleReading {
	rule: ReleaseRule;
	source: ReleaseRuleSource;
	/** What may ship with no person. Empty for `person`. */
	shipsWithoutPerson: readonly ReleaseChange[];
	/** Who set an explicit rule. Null for a stage default, after erasure, and when unreadable. */
	setBy: string | null;
	/** When an explicit rule was set. Null for a stage default, and when unreadable. */
	setAt: Date | null;
}

/** Who may change the rule, and how. Fixed: there is no setting for it (A-67). */
export const RELEASE_RULE_CHANGE = {
	/** The only org role that may request a change. */
	requester: "owner",
	/** The only credential that may request it: a person signed in to the console. */
	credential: "session",
	/** The only surface it may be requested from. */
	surface: "console",
	/** It always goes through a single-use approval, in both directions (A-73). */
	through: "approval",
	/** Who decides: another owner, or a sole owner after signing in again (A-71). */
	approver: "owner",
} as const;

/** Why a change request is refused before any approval is created. */
export type ReleaseRuleChangeRefusal = "release_rule_person_only" | "release_rule_owner_only";

/** Who is asking to change the rule. Strings, so that a value this file does not know is refused. */
export interface ReleaseRuleChangeRequester {
	credential: CredentialKind | string;
	/** The request said it was made on behalf of an agent (`Actor.onBehalfOfAgent`). */
	onBehalfOfAgent?: boolean;
	/** Where the request came from: `console`, `cli`, `mcp`, `api`, … */
	surface: string;
	/** The requester's built-in org role, or null when they have none. */
	role: string | null;
}

/** The rule a stage has when none was set, or null for a stage this file does not know. */
export function stageDefaultReleaseRule(stage: string | null | undefined): ReleaseRule | null {
	switch (stage) {
		case "production":
			return "person";
		case "development":
		case "staging":
			return "on_push";
		default:
			return null;
	}
}

/** `value` as a stored release rule, or null when it is not one of the closed set. */
function knownRule(value: string): ReleaseRule | null {
	return RELEASE_RULES.find((rule) => rule === value) ?? null;
}

/** What `rule` lets ship with no person. */
function shipsFor(rule: ReleaseRule): readonly ReleaseChange[] {
	return rule === "on_push" ? ON_PUSH_SHIPS : [];
}

/** The reading every unreadable case returns: a person approves each release. */
export const UNREADABLE_RELEASE_RULE: ReleaseRuleReading = {
	rule: STRICTEST_RELEASE_RULE,
	source: "unreadable",
	shipsWithoutPerson: [],
	setBy: null,
	setAt: null,
};

/**
 * One environment's release rule, from its row. Pure. NULL follows the stage's default. A stored value
 * outside the closed set, or a stage this file does not know, reads as `person` (A-76).
 */
export function releaseRuleFor(environment: ReleaseRuleRow): ReleaseRuleReading {
	const stageDefault = stageDefaultReleaseRule(environment.stage);
	if (stageDefault === null) return UNREADABLE_RELEASE_RULE;
	const stored = environment.release_rule;
	if (stored === null || stored === undefined) {
		return { rule: stageDefault, source: "stage_default", shipsWithoutPerson: shipsFor(stageDefault), setBy: null, setAt: null };
	}
	const rule = knownRule(stored);
	if (rule === null) return UNREADABLE_RELEASE_RULE;
	return {
		rule,
		source: "set",
		shipsWithoutPerson: shipsFor(rule),
		setBy: environment.release_rule_set_by ?? null,
		setAt: environment.release_rule_set_at ?? null,
	};
}

/**
 * True when a new version whose changes are `changes` may ship under `reading` with no person. A
 * change to cloud resources, an empty list, or a change kind this file does not know always needs a
 * person (R-25).
 */
export function mayShipWithoutPerson(reading: ReleaseRuleReading, changes: readonly string[]): boolean {
	if (changes.length === 0) return false;
	return changes.every((change) => reading.shipsWithoutPerson.some((allowed) => allowed === change));
}

/**
 * Why `requester` may not request a release-rule change, or null when they may (and the change then
 * waits for an approval). Pure. Anything but a person's own console session is refused with
 * `release_rule_person_only`, checked first. A person who is not an owner is refused with
 * `release_rule_owner_only`.
 */
export function releaseRuleChangeRefusal(requester: ReleaseRuleChangeRequester): ReleaseRuleChangeRefusal | null {
	if (
		requester.credential !== RELEASE_RULE_CHANGE.credential ||
		requester.onBehalfOfAgent === true ||
		requester.surface !== RELEASE_RULE_CHANGE.surface
	) {
		return "release_rule_person_only";
	}
	if (requester.role !== RELEASE_RULE_CHANGE.requester) return "release_rule_owner_only";
	return null;
}

/**
 * The release rule of environment `environmentId`, read through `db` (pass the actor-scoped
 * transaction so RLS decides what is visible). A missing row, or a read that fails, reads as `person`
 * (A-76). The ship path must never take an error for permission.
 */
export async function getReleaseRule(db: Executor, environmentId: string): Promise<ReleaseRuleReading> {
	try {
		const [row] = await db
			.select({
				stage: projectEnvironments.stage,
				release_rule: projectEnvironments.release_rule,
				release_rule_set_by: projectEnvironments.release_rule_set_by,
				release_rule_set_at: projectEnvironments.release_rule_set_at,
			})
			.from(projectEnvironments)
			.where(eq(projectEnvironments.id, environmentId))
			.limit(1);
		return row ? releaseRuleFor(row) : UNREADABLE_RELEASE_RULE;
	} catch {
		return UNREADABLE_RELEASE_RULE;
	}
}
