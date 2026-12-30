// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { CreateProjectSkeleton } from "@/components/create-project/create-project-skeletons";

/**
 * Instant skeleton for the new-project route, in the form's shape: the tiles, then the rows.
 * Synchronous: it waits on no read, because nothing in that shape depends on one.
 */
export default function NewProjectLoading() {
	return <CreateProjectSkeleton />;
}
