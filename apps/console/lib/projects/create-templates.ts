// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The templates a create may start from, by name: the Create project page's own three
// (components/create-project/templates.ts). One list for MCP's `create_project`, the CLI route and
// `alethia project create --template`, so no surface offers a template another refuses. A plain
// module, so the tool contract can read it without the create's code.

/** The templates a create may start from. */
export const CREATE_TEMPLATES = ["standard", "ai", "custom"] as const;

/** One of {@link CREATE_TEMPLATES}. */
export type CreateTemplate = (typeof CREATE_TEMPLATES)[number];

/**
 * What `alethia project create --template` takes: the templates, and `blank`, the page's empty
 * project with one production environment. (MCP's `create_project` says blank by naming neither a
 * template nor scans.) apps/cli/cmd's `createTemplates` is held equal to this list by a Go test.
 */
export const CREATE_STARTS = ["standard", "ai", "custom", "blank"] as const;

/** One of {@link CREATE_STARTS}. */
export type CreateStart = (typeof CREATE_STARTS)[number];
