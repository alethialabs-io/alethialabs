// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Typed JSONB shapes for the event contract (#10665): the structured detail an Activity row carries in
// `authz_activity_log.details`. The beta seams change (#10663) created this file and re-exported it from
// types/jsonb.types.ts, so import these from "@/types/jsonb.types" like every other JSONB shape.
//
// A shape that claims to mirror a Go struct belongs in types/jsonb.types.ts until this file is
// enrolled in the Go mirror lock (packages/core/jsonbmirror/jsonb_mirror_test.go): that test reads
// only the files it enrols, so a claim made here would be locked by nothing. Nothing here mirrors Go.
//
// THE TABLE IS WORM. Whatever a writer puts in `details` stays for the retention window and can never
// be erased by the privacy erasure plan, so no shape here has a field for a person's name, e-mail or
// login: a person is named by user id (and only in the columns the erasure plan already pseudonymizes)
// or not at all (#6735, lib/privacy/erasure-plan.ts). A secret's VALUE is never recorded; a changed
// secret field is named with `redacted: true` (STD-07 E5).

import type { ReleaseActivityDetails } from "@/types/jsonb.types";

/** A scalar a before/after change can carry. Objects are flattened to dotted field names. */
export type EventChangeValue = string | number | boolean | null;

/**
 * One field that changed, before → after (STD-07 `changes`). `redacted` marks a secret field: its
 * name is recorded and both values are null.
 */
export interface EventChange {
	field: string;
	from: EventChangeValue;
	to: EventChangeValue;
	redacted?: true;
}

/**
 * What a change did (design, settings, policy): the field-level diff, and the monthly cost delta when
 * the change has one (in the organization's billing currency, major units).
 */
export interface ChangeEventDetails {
	kind: "change";
	changes: EventChange[];
	cost_delta_monthly?: number | null;
}

/** A plan's result: the digest a later apply is bound to, and its monthly cost delta. */
export interface PlanEventDetails {
	kind: "plan";
	plan_sha256: string;
	cost_delta_monthly: number | null;
}

/**
 * The pull request a git-driven event came from. The PR's author is the row's `actor_id` when they are a
 * member; their login is not recorded here (personal data in a WORM row).
 */
export interface PullRequestEventDetails {
	kind: "pull_request";
	provider: "github" | "gitlab" | "bitbucket";
	number: number;
	commit_sha: string | null;
}

/** A refusal: the machine code and the next step the person is offered (team views, the row's modal). */
export interface RefusalEventDetails {
	kind: "refusal";
	code: string;
	next_step: string | null;
}

/**
 * Alethia staff acting in the organization: who in the organization granted the access (a user id) and
 * the reason given. The staff member's own identity is not recorded here; the actor is STAFF_ACTOR_ID
 * (lib/events/actor.ts).
 */
export interface StaffAccessEventDetails {
	kind: "staff_access";
	granted_by: string | null;
	reason: string;
}

/**
 * Repeated routine events a writer has already folded (R-36 Q4): the instants of each occurrence. A
 * reader folds most repeats itself from `event` and the resource; this is for a writer that records
 * one row for a run of checks.
 */
export interface FoldedEventDetails {
	kind: "folded";
	occurred_at: string[];
}

/**
 * The structured detail an Activity row can carry (`authz_activity_log.details`): a discriminated union
 * on `kind`. The release record (#6927) is the first member and keeps its shape.
 */
export type EventDetails =
	| ReleaseActivityDetails
	| ChangeEventDetails
	| PlanEventDetails
	| PullRequestEventDetails
	| RefusalEventDetails
	| StaffAccessEventDetails
	| FoldedEventDetails;
