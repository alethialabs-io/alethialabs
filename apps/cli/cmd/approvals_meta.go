// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaApprovals is the registry's entries for `alethia approvals` (approvals.go).
//
// Both commands only read. They are in the inspect group, so the local MCP server offers them as
// read-only tools at every tool set; deciding a request is never a tool (internal/mcp/tools.go), and
// nothing here can decide one.
var metaApprovals = []cmdmeta.Meta{
	{Path: "alethia approvals", Group: groupInspect},
	{
		Path: "alethia approvals list", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia approvals list", Note: "The requests waiting for a person, newest first"},
			{Cmd: "alethia approvals list --status every --operation destroy", Note: "Every destroy request, decided or not"},
			{Cmd: "alethia approvals list --status approved,consumed --all -o json", Note: "Every approved request, as one JSON document"},
		},
	},
	{
		Path: "alethia approvals get", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia approvals get", Note: "Pick a waiting request and show it in full"},
			{Cmd: "alethia approvals get 6b21d8f4-0c5e-4a93-9f27-3d81b6e5c704 -o json", Note: "The request a deploy printed, with its note and the page to approve it at"},
		},
	},
}
