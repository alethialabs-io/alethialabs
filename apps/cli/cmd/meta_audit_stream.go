// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaAuditStream is the registry's entries for audit-log streaming (#8660): the status and the
// published egress addresses, the destinations and their delivery state, and creating, editing,
// re-validating, pausing, resuming and deleting a destination.
//
// The family's commands hang under `alethia audit-stream`, which sits in the Organization help
// group, and register through the init() of their own audit_stream*.go files. No command prints a
// secret: a destination's secret goes in (--secret-stdin, or a hidden field) and never comes out, so
// every entry's output is an ordinary table.
//
// Personal second-factor enrolment (TOTP, passkeys) is console-only and has no command here.
var metaAuditStream = []cmdmeta.Meta{
	{Path: "alethia audit-stream", Group: groupOrganization},
	{
		Path: "alethia audit-stream status", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia audit-stream status", Note: "Whether streaming is available, and the egress addresses for a firewall rule"},
			{Cmd: "alethia audit-stream status --output json"},
		},
	},
	{
		Path: "alethia audit-stream list", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia audit-stream list", Note: "Each destination, its state and its last delivery"},
			{Cmd: "alethia audit-stream list --output json"},
		},
	},
	{
		Path: "alethia audit-stream show", Idempotent: true, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia audit-stream show", Note: "Pick a destination; see its settings, state and last error"},
			{Cmd: "alethia audit-stream show SIEM --output json"},
		},
	},
	{
		Path: "alethia audit-stream create", Mutates: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia audit-stream create", Note: "Answer the questions; the secret is typed into a hidden field"},
			{Cmd: `printf %s "$SIEM_SIGNING_KEY" | alethia audit-stream create --name SIEM --kind webhook --url https://siem.example.com/alethia --secret-stdin`, Note: "A webhook, with its signing key piped in"},
			{Cmd: "alethia audit-stream create --name Archive --kind s3 --bucket acme-audit --region eu-central-1 --prefix alethia/ --role-arn arn:aws:iam::123456789012:role/alethia-audit", Note: "An S3 destination: no secret, Alethia assumes the role"},
			{Cmd: "alethia audit-stream create --name Archive --kind s3 --bucket acme-audit --region eu-central-1 --role-arn arn:aws:iam::123456789012:role/alethia-audit --dry-run", Note: "Check the input and send nothing"},
		},
	},
	{
		Path: "alethia audit-stream update", Mutates: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia audit-stream update", Note: "Pick a destination; edit it in a form, a new secret in a hidden field"},
			{Cmd: `printf %s "$SIEM_SIGNING_KEY" | alethia audit-stream update SIEM --secret-stdin`, Note: "Replace the secret"},
			{Cmd: "alethia audit-stream update SIEM --url https://siem.example.com/v2/alethia", Note: "Change the URL; the stored secret is kept"},
		},
	},
	{
		Path: "alethia audit-stream revalidate", Mutates: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia audit-stream revalidate SIEM", Note: "Try an invalid destination again once its receiving end is fixed"},
		},
	},
	{
		Path: "alethia audit-stream pause", Mutates: true, Destructive: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia audit-stream pause SIEM", Note: "Stop sending; you confirm"},
			{Cmd: "alethia audit-stream pause SIEM --yes"},
		},
	},
	{
		Path: "alethia audit-stream resume", Mutates: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia audit-stream resume SIEM", Note: "Send again, from where it stopped"},
		},
	},
	{
		Path: "alethia audit-stream delete", Mutates: true, Destructive: true, Idempotent: true, DryRun: cmdmeta.DryRunClient, Output: cmdmeta.OutputTable,
		Examples: []cmdmeta.Example{
			{Cmd: "alethia audit-stream delete", Note: "Pick a destination and delete it; you confirm"},
			{Cmd: "alethia audit-stream delete SIEM --dry-run", Note: "Name the destination and delete nothing"},
		},
	},
}
