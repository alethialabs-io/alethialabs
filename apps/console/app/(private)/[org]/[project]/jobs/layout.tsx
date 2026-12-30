// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import type React from "react";
import { readDefaultOpening } from "@/components/jobs/jobs-prefetch";
import { PaneOpeningProvider } from "@/components/jobs/workspace/pane-opening";
import { resolveProjectOr404 } from "@/lib/projects/resolve-project-or-404";
import { getQueryClient } from "@/lib/query/client";

/**
 * A project's jobs layout: how the default view's job opens, for the route's skeleton — the org
 * list's layout (`~/jobs/(list)/layout.tsx`) scoped to this project. A project this viewer cannot see
 * reads nothing here; the page answers it with the project 404.
 */
export default async function ProjectJobsLayout({
	children,
	params,
}: {
	children: React.ReactNode;
	params: Promise<{ project: string }>;
}) {
	const { project } = await params;
	const projectId = await resolveProjectOr404(project);
	const opening = projectId ? await readDefaultOpening(getQueryClient(), projectId) : null;
	return <PaneOpeningProvider opening={opening}>{children}</PaneOpeningProvider>;
}
