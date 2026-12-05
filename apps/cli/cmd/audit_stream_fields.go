// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

// The fields of the `alethia audit-stream` commands (#8660): what each takes, said once, read by the
// forms, the refusals and the docs tables on docsAuditStreamPage.
//
// They join orgFields from this file's init rather than from the shared table, so this unit adds its
// rows without editing a list another unit owns, and they answer to the guards every orgFields row
// answers to: a field names a real flag or positional (hyg_cli_orgform_test.go), and the docs table
// after `{/* fieldspec: <command> */}` mirrors the spec. Nothing reads orgFields while package
// variables are initialized for these commands: every lookup below runs inside a command, after init.

// docsAuditStreamPage is the reference page of the audit-stream commands, from the repository root.
const docsAuditStreamPage = "apps/docs/content/docs/reference/cli/identity/audit-stream.mdx"

// The audit-stream commands that take a value, by path.
const (
	asCmdShow       = "alethia audit-stream show"
	asCmdCreate     = "alethia audit-stream create"
	asCmdUpdate     = "alethia audit-stream update"
	asCmdRevalidate = "alethia audit-stream revalidate"
	asCmdPause      = "alethia audit-stream pause"
	asCmdResume     = "alethia audit-stream resume"
	asCmdDelete     = "alethia audit-stream delete"
)

// Field keys of the audit-stream commands.
const (
	asKeyDestination = "as-destination"
	asKeyName        = "as-name"
	asKeyKind        = "as-kind"
	asKeyURL         = "as-url"
	asKeyFormat      = "as-format"
	asKeyIndex       = "as-index"
	asKeySourcetype  = "as-sourcetype"
	asKeySource      = "as-source"
	asKeySite        = "as-site"
	asKeyService     = "as-service"
	asKeyTags        = "as-tags"
	asKeyBucket      = "as-bucket"
	asKeyRegion      = "as-region"
	asKeyPrefix      = "as-prefix"
	asKeyRoleARN     = "as-role-arn"
	asKeySecret      = "as-secret"
)

// asDestinationDescription is how every command that acts on one destination asks which.
const asDestinationDescription = "Which destination, by its name or id; on a terminal, pick it from the organization's destinations"

// asSettingFields are the settings of a destination, in form order, for the command that takes them.
// update says that a setting left out is kept.
func asSettingFields(command string, update bool) []orgField {
	keep := ""
	if update {
		keep = "; kept when left out"
	}
	return []orgField{
		{Command: command, Key: asKeyURL, Title: "URL", Flag: "url", Page: docsAuditStreamPage,
			Description: "Webhook and Splunk HEC: the https:// URL events are sent to" + keep},
		{Command: command, Key: asKeyFormat, Title: "Format", Flag: "format", Page: docsAuditStreamPage,
			Description: "Webhook: json_array (one JSON array per request) or ndjson (one event per line); json_array when left out" + keep},
		{Command: command, Key: asKeyIndex, Title: "Splunk index", Flag: "index", Page: docsAuditStreamPage,
			Description: "Splunk HEC: the index events are written to; the token's default when left out"},
		{Command: command, Key: asKeySourcetype, Title: "Splunk sourcetype", Flag: "sourcetype", Page: docsAuditStreamPage,
			Description: "Splunk HEC: the sourcetype of each event; the token's default when left out"},
		{Command: command, Key: asKeySource, Title: "Splunk source", Flag: "source", Page: docsAuditStreamPage,
			Description: "Splunk HEC: the source of each event; the token's default when left out"},
		{Command: command, Key: asKeySite, Title: "Datadog site", Flag: "site", Page: docsAuditStreamPage,
			Description: "Datadog: datadoghq.com, us3.datadoghq.com, us5.datadoghq.com, datadoghq.eu or ap1.datadoghq.com; datadoghq.com when left out" + keep},
		{Command: command, Key: asKeyService, Title: "Datadog service", Flag: "service", Page: docsAuditStreamPage,
			Description: "Datadog: the service of each log entry"},
		{Command: command, Key: asKeyTags, Title: "Datadog tags", Flag: "tag", Page: docsAuditStreamPage,
			Description: "Datadog: a tag added to each log entry, key:value; repeat the flag for more"},
		{Command: command, Key: asKeyBucket, Title: "S3 bucket", Flag: "bucket", Page: docsAuditStreamPage,
			Description: "S3: the bucket events are written to" + keep},
		{Command: command, Key: asKeyRegion, Title: "S3 region", Flag: "region", Page: docsAuditStreamPage,
			Description: "S3: the bucket's AWS region, such as eu-central-1" + keep},
		{Command: command, Key: asKeyPrefix, Title: "S3 prefix", Flag: "prefix", Page: docsAuditStreamPage,
			Description: "S3: a key prefix that ends in /, such as alethia/"},
		{Command: command, Key: asKeyRoleARN, Title: "IAM role ARN", Flag: "role-arn", Page: docsAuditStreamPage,
			Description: "S3: the IAM role Alethia assumes to write to the bucket" + keep},
		{Command: command, Key: asKeySecret, Title: "Secret", Flag: "secret-stdin", Page: docsAuditStreamPage,
			Description: asSecretDescription(update)},
	}
}

// asSecretDescription says how a secret is given: never as a flag value, which lands in the shell
// history and the process list.
func asSecretDescription(update bool) string {
	what := "Webhook: the signing key; Splunk HEC: the HEC token; Datadog: the API key. At least 16 characters. " +
		"Read from stdin with --secret-stdin, or typed hidden on a terminal; S3 takes none"
	if update {
		return what + "; the stored one is kept when left out"
	}
	return what
}

// asDestinationField is the "which destination" field of command.
func asDestinationField(command string) orgField {
	return orgField{
		Command: command, Key: asKeyDestination, Title: "Destination",
		Description: asDestinationDescription, Arg: "[destination]", Page: docsAuditStreamPage,
	}
}

// auditStreamFields are the audit-stream commands' fields, in each command's form order.
func auditStreamFields() []orgField {
	fields := []orgField{
		asDestinationField(asCmdShow),
		{Command: asCmdCreate, Key: asKeyName, Title: "Name", Flag: "name", Page: docsAuditStreamPage,
			Description: "The destination's name, as the console and the alerts show it"},
		{Command: asCmdCreate, Key: asKeyKind, Title: "Kind", Flag: "kind", Page: docsAuditStreamPage,
			Description: "Where events go: webhook, splunk_hec, datadog or s3"},
	}
	fields = append(fields, asSettingFields(asCmdCreate, false)...)
	fields = append(fields,
		asDestinationField(asCmdUpdate),
		orgField{Command: asCmdUpdate, Key: asKeyName, Title: "Name", Flag: "name", Page: docsAuditStreamPage,
			Description: "A new name; kept when left out"},
	)
	fields = append(fields, asSettingFields(asCmdUpdate, true)...)
	return append(fields,
		asDestinationField(asCmdRevalidate),
		asDestinationField(asCmdPause),
		asDestinationField(asCmdResume),
		asDestinationField(asCmdDelete),
	)
}

func init() {
	orgFields = append(orgFields, auditStreamFields()...)
}
