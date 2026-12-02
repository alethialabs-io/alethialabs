// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Writing a candidate design inside a transaction that is then ROLLED BACK (spec git-app-pr-loop.md
// §4.4, problem 12, GIT-G5).
//
// A pull request's plan must be the plan of the design a merge of that head would produce. The
// snapshot a PLAN job runs is read from the component tables (`buildConfigSnapshot`,
// app/server/actions/projects.ts), so the candidate is written into those tables — through the CLI's
// own component write path (lib/cli/project-components.ts), the one `alethia apply` and the sync
// after a merge use — the snapshot is read in the same transaction, and the transaction is rolled
// back. Nothing the candidate wrote is ever committed; the snapshot is all that leaves.
//
// Writing through the same path is the point. A second, in-memory overlay of fifteen component
// tables would be a second opinion of what a write stores (defaults, the cluster's one-writer rule,
// the provider_config merge, a dedicated cluster's Fabric link), and the first drift would be a plan
// whose digest no deploy after the merge could match.
//
// Every write is validated the way the CLI routes validate it: `validateComponentFields` against the
// kind's settable fields, and `componentIdentityAllowed` so a file cannot point a component at a
// cloud account outside the actor's reach.

import type { Actor } from "@/lib/authz/types";
import { personalIdentityAuthor } from "@/lib/authz/actor-credential";
import {
	componentIdentityAllowed,
	getKindDef,
	insertProjectComponent,
	isSingletonKind,
	updateProjectComponent,
	validateComponentFields,
} from "@/lib/cli/project-components";
import type { Tx, Scope } from "@/lib/db";
import { withScope } from "@/lib/db";
import { assertComponentWritable } from "@/lib/management-mode/gate";
import type { CandidateComponentWrite } from "./candidate";

/** A candidate write the component write path refused. The message names the component, never a value. */
export class CandidateWriteRefusedError extends Error {
	readonly component: string;

	/** Builds the refusal for component `component` (`kind` or `kind/name`). */
	constructor(component: string, why: string) {
		super(`the candidate design could not write ${component}: ${why}`);
		this.name = "CandidateWriteRefusedError";
		this.component = component;
	}
}

/** `kind` or `kind/name`, how a refusal names a component. */
function label(write: CandidateComponentWrite): string {
	return write.name ? `${write.kind}/${write.name}` : write.kind;
}

/**
 * Makes `writes` in environment `environmentId` of project `projectId`, on `tx`, in order, through the
 * CLI's component write path. Throws {@link CandidateWriteRefusedError} for a write that path refuses
 * before writing (an unknown kind, an unsettable field, a cloud account the actor may not use, a named
 * component the update cannot find), and lets a database refusal propagate: either way the caller's
 * transaction is abandoned. `writer` is who the gate is told is writing: the rolled-back candidate, or
 * the committed sync of a merged design.
 */
export async function applyCandidateWrites(
	tx: Tx,
	actor: Actor,
	projectId: string,
	environmentId: string,
	writes: readonly CandidateComponentWrite[],
	writer: "candidate" | "sync" = "candidate",
): Promise<void> {
	// Through the management-mode gate like every component write: as the rolled-back `candidate`, or
	// as the `sync` after a merge (lib/git/sync/writes.ts), the two writers a git-managed project
	// admits (lib/management-mode/gate.ts).
	await assertComponentWritable(tx, projectId, writer);
	for (const write of writes) {
		if (!getKindDef(write.kind)) throw new CandidateWriteRefusedError(label(write), "unknown component kind");
		const singleton = isSingletonKind(write.kind);
		if (!singleton && !write.name) throw new CandidateWriteRefusedError(label(write), "a named component has no name");
		const validated = validateComponentFields(write.kind, { ...write.fields });
		if (!validated.ok) throw new CandidateWriteRefusedError(label(write), "a field is not settable or not valid");
		if (!(await componentIdentityAllowed(validated.values, actor.orgId, personalIdentityAuthor(actor)))) {
			throw new CandidateWriteRefusedError(label(write), "the cloud account it names is not one this project may use");
		}
		// A create, and a singleton's update, go through the add path — the singleton's update IS its
		// upsert, exactly as `alethia apply` sends it. A named component's update is the PATCH path.
		if (write.action === "create" || singleton) {
			await insertProjectComponent(write.kind, projectId, environmentId, write.name, validated.values, undefined, tx);
			continue;
		}
		const updated = await updateProjectComponent(
			write.kind,
			projectId,
			environmentId,
			write.name,
			validated.values,
			undefined,
			tx,
		);
		if (!updated) throw new CandidateWriteRefusedError(label(write), "no component of that name exists");
	}
}

/** The signal that ends a rolled-back scope. Never escapes {@link withRolledBackScope}. */
class RolledBack extends Error {
	/** Builds the signal. */
	constructor() {
		super("rolled back on purpose");
		this.name = "RolledBack";
	}
}

/**
 * Runs `fn` in a scoped transaction (`withScope`) and ROLLS IT BACK, returning what `fn` returned.
 * When `rollback` is false it is `withScope` itself. Whatever `fn` wrote is never committed; an error
 * `fn` throws propagates as it would from `withScope`.
 */
export async function withRolledBackScope<T>(
	scope: Scope,
	rollback: boolean,
	fn: (tx: Tx) => Promise<T>,
): Promise<T> {
	if (!rollback) return withScope(scope, fn);
	const results: T[] = [];
	try {
		await withScope(scope, async (tx) => {
			results.push(await fn(tx));
			throw new RolledBack();
		});
	} catch (err) {
		if (!(err instanceof RolledBack)) throw err;
	}
	if (results.length !== 1) throw new Error("a rolled-back scope ended without a result");
	return results[0];
}
