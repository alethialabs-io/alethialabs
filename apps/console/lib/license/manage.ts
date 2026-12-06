// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// WHO MAY MANAGE THE INSTANCE LICENSE (EDN-E4, #6939): see who it is issued to, check a pasted
// license, and read the install steps. Everyone with `org:view` reads its status, tier and expiry.
//
// THE PROBLEM. A license is ONE per instance and applies to every organization on it, but the
// License page sits under one org's settings, and every grant in the PDP is scoped to one org. An
// org-scoped verb alone would hand the install steps and the licensee to the owner of ANY org — and
// on a self-managed instance every person who signs up gets an org of their own
// (lib/auth/onboarding.ts `provisionPrimaryOrg`), so "any org's owner" can mean "anyone".
//
// WHAT SELF-HOSTED LEADERS DO. Each models the person who runs the instance as a principal ABOVE
// the organizations, and puts the license behind it:
//   · Grafana: "The server administrator role is distinct from the organization administrator
//     role." The Enterprise license is uploaded by "a Grafana server administrator" under
//     Administration > General > Stats and license, and the fixed role `fixed:licensing:writer` is
//     assigned by default to the Grafana Admin basic role and not to the org Admin role.
//     https://grafana.com/docs/grafana/latest/administration/roles-and-permissions/
//     https://grafana.com/docs/grafana/latest/administration/enterprise-licensing/
//     https://grafana.com/docs/grafana/latest/administration/roles-and-permissions/access-control/rbac-fixed-basic-role-definitions/
//   · GitLab: "Sign in to GitLab as an administrator … select Admin … Add License": the license
//     lives in the instance Admin area, not under any group.
//     https://docs.gitlab.com/administration/license_file/
//
// THE DECISION. `license:manage` is a PDP verb (lib/authz/registry.ts), and it is decided at
// INSTANCE scope, here, in two arms:
//   1. An INSTANCE ADMIN holds it — the principal set this console already has for the other
//      instance-wide thing, the GitHub App (lib/git/app-registration/instance-admins.ts, founder
//      ruling 2026-12-04): `ALETHIA_INSTANCE_ADMINS`, verified emails only. That is Grafana's
//      server admin and GitLab's instance admin.
//   2. On an instance with ONE organization, that organization IS the instance, so the PDP's
//      answer for `license:manage` in it stands: its owners by default (owner carries every key,
//      admin does not carry this one), or any custom role that carries the verb. Never a role name
//      compared here.
// On an instance with more than one organization, arm 2 does not apply: no single org's grant
// can stand for the instance, so only instance admins manage the license, and an instance that
// names none has nobody who can until its operator sets `ALETHIA_INSTANCE_ADMINS`.
//
// The hosted service has no license page (design Q5): nobody manages a license there.

import { getServiceDb } from "@/lib/db";
import { organization } from "@/lib/db/schema";
import { deploymentMode } from "@/lib/billing/config";
import { getPdp } from "@/lib/authz";
import type { Actor } from "@/lib/authz/types";
import { instanceAdminEmails, isInstanceAdmin } from "@/lib/git/app-registration/instance-admins";

/** Who someone without `license:manage` should ask, for the page's one line. */
export type LicenseContact =
	/** The instance names its admins: ask one of them. */
	| { kind: "instance-admins"; emails: string[] }
	/** One organization, no admins named: ask its owners. */
	| { kind: "org-owners" }
	/** More than one organization and no admins named: the operator has to name one first. */
	| { kind: "nobody" };

/** Whether the viewer may manage the license, and who to ask when they may not. */
export interface LicenseManagement {
	canManage: boolean;
	contact: LicenseContact;
}

/** The facts {@link decideLicenseManagement} decides from, so every arm is testable without a database. */
export interface LicenseManagementFacts {
	hosted: boolean;
	/** The viewer is an instance admin. */
	instanceAdmin: boolean;
	/** The instance has at most one organization. */
	singleOrganization: boolean;
	/** The PDP's answer for `license:manage` in the viewer's org. Asked only when it can matter. */
	holdsVerb: () => Promise<boolean>;
	/** The instance admins' emails, in the order the operator wrote them. */
	adminEmails: string[];
}

/** Decides {@link LicenseManagement} from its facts. Pure apart from the PDP question it is handed. */
export async function decideLicenseManagement(facts: LicenseManagementFacts): Promise<LicenseManagement> {
	const contact: LicenseContact =
		facts.adminEmails.length > 0
			? { kind: "instance-admins", emails: facts.adminEmails }
			: facts.singleOrganization
				? { kind: "org-owners" }
				: { kind: "nobody" };
	if (facts.hosted) return { canManage: false, contact };
	if (facts.instanceAdmin) return { canManage: true, contact };
	if (!facts.singleOrganization) return { canManage: false, contact };
	return { canManage: await facts.holdsVerb(), contact };
}

/** Whether the instance has at most one organization. Reads two rows at most. */
async function hasOneOrganization(): Promise<boolean> {
	const rows = await getServiceDb().select({ id: organization.id }).from(organization).limit(2);
	return rows.length <= 1;
}

/**
 * Whether `actor` may manage the instance license, and who they should ask when they may not.
 * A probe that cannot answer is "no": the page then shows the read-only view.
 */
export async function licenseManagementFor(actor: Actor): Promise<LicenseManagement> {
	const hosted = deploymentMode() === "hosted";
	const adminEmails = instanceAdminEmails();
	try {
		const [instanceAdmin, singleOrganization] = await Promise.all([
			actor.credential === "session" ? isInstanceAdmin(actor.userId) : Promise.resolve(false),
			hasOneOrganization(),
		]);
		return await decideLicenseManagement({
			hosted,
			instanceAdmin,
			singleOrganization,
			adminEmails,
			holdsVerb: async () => (await getPdp().can(actor, "manage", { type: "license" })).allowed,
		});
	} catch {
		return { canManage: false, contact: adminEmails.length > 0 ? { kind: "instance-admins", emails: adminEmails } : { kind: "nobody" } };
	}
}
