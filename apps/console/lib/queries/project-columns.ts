// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { getTableColumns } from "drizzle-orm";
import { projects } from "@/lib/db/schema";

/**
 * Every column of `projects` except the create key and its request hash: what a read that hands a
 * project row to anyone selects instead of the whole table.
 *
 * The two digests exist only so that a create can find its own earlier result
 * (lib/projects/create.ts); nothing a person or a client is shown needs them. A read that returns a
 * whole row (`select()`, `project: projects`, `returning()`) would carry them into a page, an API
 * body or an agent's context, so those reads select this instead.
 */
const { create_key_sha256: _createKey, create_request_sha256: _createRequest, ...projectColumns } =
	getTableColumns(projects);

export { projectColumns };
