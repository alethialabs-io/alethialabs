// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Whether the viewer may create a project here, asked on the server before the create form paints.
// The create itself asks again behind its own guard (lib/projects/create-for-caller.ts); this only
// decides what the page shows, so a viewer who cannot create never fills in a form for nothing.

import "server-only";
import { eq } from "drizzle-orm";
import { authorizeQuiet, currentActor } from "@/lib/authz/guard";
import { PLAN_LAPSED_READ_ONLY } from "@/lib/authz/scope-ceiling";
import { ForbiddenError } from "@/lib/authz/types";
import { getServiceDb } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import { listOrgMembers } from "@/lib/rpc/procedures/members";

/** What the page shows: the form, the form read-only, or that the viewer cannot create. */
export type CreateGate =
	| { kind: "ok" }
	| { kind: "read_only"; orgName: string }
	| { kind: "forbidden"; orgName: string; creators: string[] };

/** The member roles that can create a project in any organization. */
const CREATOR_ROLES = new Set(["owner", "admin"]);

/**
 * Asks the PDP whether the viewer may create a project, without recording an allowed check (the
 * page is read on every visit). A refusal for a lapsed plan is read-only; any other refusal names
 * the active owners and admins, who can create one or change the viewer's role.
 */
export async function readCreateGate(): Promise<CreateGate> {
	try {
		await authorizeQuiet("create", { type: "project" });
		return { kind: "ok" };
	} catch (err) {
		if (!(err instanceof ForbiddenError)) throw err;
		const [members, orgName] = await Promise.all([listOrgMembers(), readOrgName((await currentActor()).orgId)]);
		if (err.reason === PLAN_LAPSED_READ_ONLY) return { kind: "read_only", orgName };
		return { kind: "forbidden", orgName, creators: creatorNames(members) };
	}
}

/** The active owners' and admins' names, in the order the member list gives them. */
export function creatorNames(
	members: ReadonlyArray<{ name: string | null; username: string | null; role: string; status: string }>,
): string[] {
	return members
		.filter((m) => m.status === "active" && CREATOR_ROLES.has(m.role))
		.map((m) => m.name ?? m.username ?? "")
		.filter((name) => name !== "");
}

/** An organization's display name; `""` for the personal workspace, which has no organization row. */
async function readOrgName(orgId: string): Promise<string> {
	const [org] = await getServiceDb()
		.select({ name: organization.name })
		.from(organization)
		.where(eq(organization.id, orgId))
		.limit(1);
	return org?.name ?? "";
}
