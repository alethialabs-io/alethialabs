// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The design-write half of the one-database, one-cache limit (./data-service-limits.ts). A design
// does not carry its cloud: it names cloud accounts, so this reads the provider of each account the
// design's databases and caches land on and refuses the write when a limited cloud would get a
// second one. Every design write runs it before it writes — the board's save and stage, the CLI's
// design route and the MCP design tools all go through `updateProjectDesign`, `stageChanges` or
// `createProject` — so a design the board marks is a design no surface can store.

import "server-only";
import { eq } from "drizzle-orm";
import type { Tx } from "@/lib/db";
import { cloudIdentities, projects } from "@/lib/db/schema";
import { designDataServiceLimitIssues } from "./data-service-limits";

/** A design refused for holding a database or cache its cloud would not build. */
export class DataServiceLimitRefusedError extends Error {
	/** Builds the refusal from the offending component's label and the sentence that says why. */
	constructor(
		readonly where: string,
		reason: string,
	) {
		super(`${where}: ${reason}`);
		this.name = "DataServiceLimitRefusedError";
	}
}

/**
 * Throws {@link DataServiceLimitRefusedError} when `design` puts a second database or a second
 * cache on a cloud whose template builds only the first. Each one lands on its own cloud account,
 * else the design's project account, else (for an edit of `projectId`) the account the project
 * already stores. A component whose cloud cannot be read is not refused here: the deploy's own
 * check (`validateSingleDataServices`, packages/core/cloud/validate.go) still stands behind it.
 * A design with at most one of each costs no account read.
 */
export async function assertDataServiceLimits(
	tx: Tx,
	design: unknown,
	projectId?: string,
): Promise<void> {
	const storedIdentity = async (): Promise<string | null> => {
		if (!projectId) return null;
		const [row] = await tx
			.select({ id: projects.cloud_identity_id })
			.from(projects)
			.where(eq(projects.id, projectId))
			.limit(1);
		return row?.id ?? null;
	};
	const providerOf = async (identityId: string): Promise<string | null> => {
		const [row] = await tx
			.select({ provider: cloudIdentities.provider })
			.from(cloudIdentities)
			.where(eq(cloudIdentities.id, identityId))
			.limit(1);
		return row?.provider ?? null;
	};
	// The board's save may carry no project account (#7272); an edit then falls back to the stored one.
	const named = typeof design === "object" && design !== null && "project" in design ? design.project : null;
	const namesAccount =
		typeof named === "object" && named !== null && "cloud_identity_id" in named && typeof named.cloud_identity_id === "string" && named.cloud_identity_id !== "";
	const fallback = namesAccount ? null : await storedIdentity();
	const [first] = await designDataServiceLimitIssues(design, providerOf, fallback);
	if (!first) return;
	const label = first.name ? `${first.kind} "${first.name}"` : `${first.kind} ${first.index + 1}`;
	throw new DataServiceLimitRefusedError(label, first.message);
}
