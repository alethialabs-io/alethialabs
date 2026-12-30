// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The one writer of a project's CREATED audit row, whatever surface made the project.
//
// Every surface creates through `createProjectFromRequest` (lib/projects/create.ts), which calls this
// inside the transaction that inserted the project, so a create that rolls back leaves no row and a
// create that commits always has one.
//
// What the row records, besides the name and the environment:
//   · `credential` — the kind of credential the creator acted with (`session`, `service_token`,
//     `agent_oauth`, …), so a person can tell a project an agent made on their behalf from one they
//     made themselves;
//   · `credential_ref` — WHICH credential of that kind, when the kind has more than one per person:
//     the service token's id, the agent connection's OAuth client id, the in-app assistant's thread.
//     None of them is a secret;
//   · `surface` — which front door it came through, read from the credential (`surfaceOf`);
//   · `idempotency_key` — a SHA-256 the caller derived from the organisation, the person and its own
//     key, never the raw key;
//   · `request_sha256` — the SHA-256 of the whole request the key was sent with, so a repeat of the
//     key with a different request can be told apart from a retry of the same one.
// The two hashes are recorded only when they are 64 lowercase hex characters; anything else is
// dropped rather than stored, because this column is append-only.

import "server-only";
import type { Tx } from "@/lib/db";
import { auditLog } from "@/lib/db/schema";
import type { CredentialKind } from "@/lib/authz/types";
import type { ProjectCreatedAuditChanges } from "@/types/jsonb.types";

/** The front door a project was created through. */
export type ProjectCreateSurface = "console" | "assistant" | "mcp" | "cli";

/**
 * The front door a credential of this kind comes through. A `switch` with a `never` default, so a new
 * credential kind is a type error here until it is given a surface.
 */
export function surfaceOf(credential: CredentialKind): ProjectCreateSurface {
	switch (credential) {
		case "session":
			return "console";
		case "agent_in_app":
			return "assistant";
		case "agent_oauth":
			return "mcp";
		case "cli_session":
		case "service_token":
			return "cli";
		default: {
			const unknown: never = credential;
			return unknown;
		}
	}
}

/** What a CREATED row says about the create. */
export interface ProjectCreatedRecord {
	projectId: string;
	userId: string;
	projectName: string;
	/** The stage of the project's first environment. */
	environmentStage: string;
	/** The environment whose design this create wrote; a design revision is counted per environment. */
	environmentId: string;
	credential: CredentialKind;
	/** Which credential of its kind acted (`Actor.credentialRef`), when the kind has more than one. */
	credentialRef?: string;
	surface: ProjectCreateSurface;
	idempotencyKey?: string;
	requestSha256?: string;
}

/** A SHA-256 hex digest: the only shape a key or a request hash is recorded in. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** `value` when it is a SHA-256 hex digest, else undefined. */
function digestOrNothing(value: string | undefined): string | undefined {
	return value !== undefined && SHA256_HEX.test(value) ? value : undefined;
}

/**
 * The `changes` member of a CREATED row for `record`. Exported for the tests; a caller writes the row
 * with {@link recordProjectCreated}.
 */
export function projectCreatedChanges(record: ProjectCreatedRecord): ProjectCreatedAuditChanges {
	const changes: ProjectCreatedAuditChanges = {
		project_name: record.projectName,
		environment: record.environmentStage,
		environment_id: record.environmentId,
		credential: record.credential,
		surface: record.surface,
	};
	if (record.credentialRef) changes.credential_ref = record.credentialRef;
	const key = digestOrNothing(record.idempotencyKey);
	if (key) changes.idempotency_key = key;
	const request = digestOrNothing(record.requestSha256);
	if (request) changes.request_sha256 = request;
	return changes;
}

/** Writes the CREATED audit row of a project inside the transaction that created it. */
export async function recordProjectCreated(tx: Tx, record: ProjectCreatedRecord): Promise<void> {
	await tx.insert(auditLog).values({
		project_id: record.projectId,
		user_id: record.userId,
		action: "CREATED",
		changes: projectCreatedChanges(record),
	});
}
