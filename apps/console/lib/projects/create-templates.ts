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
