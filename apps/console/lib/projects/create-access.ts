// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Whether the viewer may create a project in the active organization, asked when the create page
// LOADS rather than when Create is pressed.
//
// `createProject` refuses either way (authorizeDeferred, which records the denial). What this adds
// is that the person is told before they fill in a form they cannot submit: a role that may not
// create sees who can, and an organization whose plan lapsed sees the form read-only with the way
// to renew. The question is asked with the PDP's quiet `can()`, so opening the page writes nothing
// to the activity log; the denial is recorded when a create is actually attempted.

import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { currentActor } from "@/lib/authz/guard";
import { getPdp } from "@/lib/authz";
import { PLAN_LAPSED_READ_ONLY } from "@/lib/authz/scope-ceiling";
import { getServiceDb } from "@/lib/db";
import { member, organization, user } from "@/lib/db/schema";

/** What the create page may offer the viewer. */
export type CreateAccess =
	| { readonly kind: "allowed" }
	/** The plan lapsed: the organization is read-only, so the form is shown but cannot be submitted. */
	| { readonly kind: "read_only"; readonly orgName: string }
	/** The viewer's role may not create projects. `admins` can, and can change the role. */
	| { readonly kind: "forbidden"; readonly orgName: string; readonly admins: readonly string[] };

/** The active organization's display name, or `""` when it has none. */
async function orgName(orgId: string): Promise<string> {
	const [row] = await getServiceDb()
		.select({ name: organization.name })
		.from(organization)
		.where(eq(organization.id, orgId))
		.limit(1);
	return row?.name ?? "";
}

/** The names of the organization's owners and admins, who may create projects and change roles. */
async function orgAdmins(orgId: string): Promise<string[]> {
	const rows = await getServiceDb()
		.select({ name: user.name, username: user.username })
		.from(member)
		.innerJoin(user, eq(user.id, member.userId))
		.where(
			and(eq(member.organizationId, orgId), eq(member.status, "active"), inArray(member.role, ["owner", "admin"])),
		)
		.limit(6);
	return rows.map((r) => r.name || r.username || "").filter((name) => name !== "");
}

/** Whether the current viewer may create a project in the active organization, and if not, why. */
export async function createAccess(): Promise<CreateAccess> {
	const actor = await currentActor();
	const decision = await getPdp().can(actor, "create", { type: "project" });
	if (decision.allowed) return { kind: "allowed" };
	if (decision.reason === PLAN_LAPSED_READ_ONLY) return { kind: "read_only", orgName: await orgName(actor.orgId) };
	const [name, admins] = await Promise.all([orgName(actor.orgId), orgAdmins(actor.orgId)]);
	return { kind: "forbidden", orgName: name, admins };
}
