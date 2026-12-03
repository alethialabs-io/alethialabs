// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The database half of the pull-request plan setting (#8483; the pure half is plan-environments.ts):
// the environments a project has, which the setting's names are resolved against and its ids are
// named from.
//
// SERVICE ROLE, ORG-SCOPED BY AN EXPLICIT PREDICATE. The settings route resolves the project as the
// caller and authorizes it first; this read then names the caller's org as well as the project, as
// the route's own reads do, because the service connection bypasses RLS and that predicate is the
// tenancy wall.

import { and, asc, eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { projectEnvironments } from "@/lib/db/schema";
import type { ProjectEnvironmentRef } from "./plan-environments";

/** The environments of project `projectId` in org `orgId`, by name. */
export async function projectEnvironmentRefs(projectId: string, orgId: string): Promise<ProjectEnvironmentRef[]> {
	return getServiceDb()
		.select({ id: projectEnvironments.id, name: projectEnvironments.name })
		.from(projectEnvironments)
		.where(and(eq(projectEnvironments.project_id, projectId), eq(projectEnvironments.org_id, orgId)))
		.orderBy(asc(projectEnvironments.name));
}
