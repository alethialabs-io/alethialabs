// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/spf13/cobra"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/spec"
)

// The field spec for the governance group — protection, promotion, classification, activity,
// alerts, channels, probes, fleet.
//
// A CLI command that takes a value renders that value FOUR times: as a flag or a positional, as a
// question in an interactive form, as a key on the wire, and as a row in the docs. Nothing made
// those four agree here, and they had already drifted:
//
//   - `channels create --type` advertised its types with a trailing ellipsis that hid more than
//     half of them, so a user could only discover the product's chat integrations by reading the
//     console.
//   - `alerts create --severity` took free text with a default of "warning" and no list at all.
//   - `channels verify`, `channels delete` and `alerts delete` each demanded an opaque id whose
//     only source was another command's table, and the docs stood an ellipsis in for it.
//
// This is the one place the group's fields are described. The forms READ their titles and
// descriptions from here rather than repeating them, so the form and the spec cannot disagree by
// construction; hyg_cli_govform_test.go checks the other two renderings — that the flag or
// positional named here exists on the real command, and that the docs page named here carries the
// same rows in the same order.
//
// It deliberately mirrors authFields (auth_fields.go) rather than generalising it. The general
// field-spec kit is #3661's; two groups describing their own fields the same way is what tells
// that lane what the shape should be.
// govField is spec.Field. The struct declared here was one of five near-identical copies across the
// noun groups, each carrying a comment naming #3661 as where they converge. This is that
// convergence; an ALIAS rather than a new type so every literal in this file and every call site
// elsewhere reads unchanged. What the columns mean is documented once, on spec.Field.
type govField = spec.Field

// Field keys. Constants rather than literals so a typo is a compile error and a rename reaches the
// form and the spec together. Prefixed by their command because this package already holds the
// auth group's keys and a bare `name` would be two different questions under one identifier.
const (
	fieldKeyGovProject = "project"
	fieldKeyGovEnv     = "env"
	fieldKeyGovLimit   = "limit"

	fieldKeyChannelName       = "channel-name"
	fieldKeyChannelType       = "channel-type"
	fieldKeyChannelRecipient  = "channel-recipient"
	fieldKeyChannelURL        = "channel-url"
	fieldKeyChannelRoutingKey = "channel-routing-key"

	fieldKeyChannelRoutingKeyStdin = "channel-routing-key-stdin"
	fieldKeyChannelRef             = "channel-ref"

	fieldKeyAlertName     = "alert-name"
	fieldKeyAlertEvent    = "alert-event"
	fieldKeyAlertChannel  = "alert-channel"
	fieldKeyAlertSeverity = "alert-severity"
	fieldKeyAlertThrottle = "alert-throttle"
	fieldKeyAlertRef      = "alert-ref"
	fieldKeyRaisedAlertID = "raised-alert-id"

	fieldKeyPromotionRef = "promotion-ref"

	fieldKeyClassKind      = "class-kind"
	fieldKeyClassID        = "class-id"
	fieldKeyClassDimension = "class-dimension"
	fieldKeyClassValue     = "class-value"

	fieldKeyFleetProvider = "fleet-provider"
	fieldKeyFleetWarmMin  = "fleet-warm-min"
	fieldKeyFleetMax      = "fleet-max"
	fieldKeyFleetSlots    = "fleet-slots"
	fieldKeyFleetEnabled  = "fleet-enabled"
	fieldKeyFleetChannel  = "fleet-channel"
	fieldKeyFleetVersion  = "fleet-version"
)

// Docs pages, relative to the repository root.
const (
	docsProtectionPage     = "apps/docs/content/docs/reference/cli/protection.mdx"
	docsPromotionsPage     = "apps/docs/content/docs/reference/cli/promotions.mdx"
	docsProbesPage         = "apps/docs/content/docs/reference/cli/probes.mdx"
	docsNotificationsPage  = "apps/docs/content/docs/reference/cli/notifications.mdx"
	docsClassificationPage = "apps/docs/content/docs/reference/cli/classification.mdx"
	docsFleetPage          = "apps/docs/content/docs/reference/cli/billing.mdx"
)

// govFields is the spec. One entry per value a command in this group takes from a person, in the
// order the docs table and the form present them.
//
// `alethia classification dimensions`, `alethia channels list`, `alethia alerts list` and
// `alethia fleet list` have no entry because they take no value of their own — a deliberate
// absence, recorded in govFormLeafTakesInput so it cannot be an oversight.
var govFields = []govField{
	// ── protection ───────────────────────────────────────────────────────────────────────────
	{
		Command:     "alethia protection list",
		Key:         fieldKeyGovProject,
		Title:       "Project",
		Description: "Whose environments' promotion gates to read",
		Flag:        "project",
		Page:        docsProtectionPage,
	},

	// ── probes ───────────────────────────────────────────────────────────────────────────────
	{
		Command:     "alethia probes list",
		Key:         fieldKeyGovProject,
		Title:       "Project",
		Description: "Whose environments to report the latest cluster probe for",
		Flag:        "project",
		Page:        docsProbesPage,
	},

	// ── promotion ────────────────────────────────────────────────────────────────────────────
	{
		Command:     "alethia promotion list",
		Key:         fieldKeyGovProject,
		Title:       "Project",
		Description: "Whose promotions to list",
		Flag:        "project",
		Page:        docsPromotionsPage,
	},
	{
		Command:     "alethia promotion list",
		Key:         fieldKeyGovEnv,
		Title:       "Target environment",
		Description: "Show only promotions INTO this environment, by id, name or stage (an exact name wins over a stage)",
		Flag:        "env",
		Page:        docsPromotionsPage,
	},
	{
		Command:     "alethia promotion get",
		Key:         fieldKeyGovProject,
		Title:       "Project",
		Description: "Which project the promotion belongs to",
		Flag:        "project",
		Page:        docsPromotionsPage,
	},
	{
		Command:     "alethia promotion get",
		Key:         fieldKeyPromotionRef,
		Title:       "Promotion",
		Description: "The promotion to open, by id or id prefix; omit it to choose from the list",
		Arg:         "[promotion]",
		Page:        docsPromotionsPage,
	},

	// ── activity ─────────────────────────────────────────────────────────────────────────────
	{
		Command:     "alethia activity",
		Key:         fieldKeyGovLimit,
		Title:       "Rows",
		Description: "How many entries to read back, newest first",
		Flag:        "limit",
		Page:        docsNotificationsPage,
	},

	// ── channels ─────────────────────────────────────────────────────────────────────────────
	{
		Command:     "alethia channels create",
		Key:         fieldKeyChannelName,
		Title:       "Name",
		Description: "What this destination is, so a list of channels is a list of destinations",
		Arg:         "[name]",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia channels create",
		Key:         fieldKeyChannelType,
		Title:       "Type",
		Description: "Which integration delivers it; it decides which destination is asked for next",
		Flag:        "type",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia channels create",
		Key:         fieldKeyChannelRecipient,
		Title:       "Recipients",
		Description: "Where an email channel delivers; repeat the flag, or separate them with commas",
		Flag:        "recipient",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia channels create",
		Key:         fieldKeyChannelURL,
		Title:       "Webhook URL",
		Description: "Where a webhook or chat channel posts; for Microsoft Teams, a Teams Workflows webhook URL; for incident.io, the HTTP alert source URL with its secret token appended as ?token=…. The endpoint is called before the channel is saved",
		Flag:        "url",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia channels create",
		Key:         fieldKeyChannelRoutingKey,
		Title:       "Routing key",
		Description: "The PagerDuty Events API integration key the incident is raised against",
		Flag:        "routing-key",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia channels create",
		Key:         fieldKeyChannelRoutingKeyStdin,
		Title:       "Routing key from stdin",
		Description: "Read the routing key from stdin instead of a flag value, which lands in shell history",
		Flag:        "routing-key-stdin",
		Bool:        true,
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia channels verify",
		Key:         fieldKeyChannelRef,
		Title:       "Channel",
		Description: "The channel to send a test event through, by name or id; omit it to choose from the list",
		Arg:         "[channel]",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia channels delete",
		Key:         fieldKeyChannelRef,
		Title:       "Channel",
		Description: "The channel to remove, by name or id; omit it to choose from the list",
		Arg:         "[channel]",
		Page:        docsNotificationsPage,
	},

	// ── alerts ───────────────────────────────────────────────────────────────────────────────
	{
		Command:     "alethia alerts create",
		Key:         fieldKeyAlertName,
		Title:       "Name",
		Description: "What this rule is for, so a list of rules is a list of intentions",
		Arg:         "[name]",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia alerts create",
		Key:         fieldKeyAlertEvent,
		Title:       "Event patterns",
		Description: "Which event keys fire it, e.g. system.deploy.failed or authz.*.denied",
		Flag:        "event",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia alerts create",
		Key:         fieldKeyAlertChannel,
		Title:       "Channels",
		Description: "Where it delivers, by channel name or id; omit them to choose from the list",
		Flag:        "channel",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia alerts create",
		Key:         fieldKeyAlertSeverity,
		Title:       "Severity",
		Description: "How loud the delivery is; one of the alert_severity values",
		Flag:        "severity",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia alerts create",
		Key:         fieldKeyAlertThrottle,
		Title:       "Throttle",
		Description: "The least number of seconds between two deliveries of this rule; 0 delivers every match",
		Flag:        "throttle",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia alerts delete",
		Key:         fieldKeyAlertRef,
		Title:       "Alert rule",
		Description: "The rule to remove, by name or id; omit it to choose from the list",
		Arg:         "[rule]",
		Page:        docsNotificationsPage,
	},
	{
		Command:     "alethia alerts show",
		Key:         fieldKeyRaisedAlertID,
		Title:       "Alert",
		Description: "The alert to show, by id; omit it to choose from the open ones",
		Arg:         "[alert_id]",
		Page:        docsNotificationsPage,
	},

	// ── classification ───────────────────────────────────────────────────────────────────────
	// `show`'s two positionals are OPTIONAL where `assign`'s and `unassign`'s are required, and
	// the bracket spelling is the difference. Both are asked for on a terminal (#4454), so both
	// are `[…]`; the angle brackets on the other two verbs still mean what they say, because a
	// verb that WRITES needs to know its target before it opens any form.
	{
		Command:     "alethia classification show",
		Key:         fieldKeyClassKind,
		Title:       "Resource kind",
		Description: "The record type being labelled, e.g. project_environment",
		Arg:         "[kind]",
		Page:        docsClassificationPage,
	},
	{
		Command:     "alethia classification show",
		Key:         fieldKeyClassID,
		Title:       "Resource id",
		Description: "The UUID of the resource whose labels to read",
		Arg:         "[id]",
		Page:        docsClassificationPage,
	},
	{
		Command:     "alethia classification assign",
		Key:         fieldKeyClassKind,
		Title:       "Resource kind",
		Description: "The record type being labelled, e.g. project_environment",
		Arg:         "<kind>",
		Page:        docsClassificationPage,
	},
	{
		Command:     "alethia classification assign",
		Key:         fieldKeyClassID,
		Title:       "Resource id",
		Description: "The UUID of the resource to label",
		Arg:         "<id>",
		Page:        docsClassificationPage,
	},
	{
		Command:     "alethia classification assign",
		Key:         fieldKeyClassDimension,
		Title:       "Dimension",
		Description: "Which axis to set, by its key; omit it to choose from the org's taxonomy",
		Arg:         "[dimension-key]",
		Page:        docsClassificationPage,
	},
	{
		Command:     "alethia classification assign",
		Key:         fieldKeyClassValue,
		Title:       "Value",
		Description: "The value slug to pin, from that dimension's allowed values",
		Arg:         "[value-slug]",
		Page:        docsClassificationPage,
	},
	{
		Command:     "alethia classification unassign",
		Key:         fieldKeyClassKind,
		Title:       "Resource kind",
		Description: "The record type being labelled, e.g. project_environment",
		Arg:         "<kind>",
		Page:        docsClassificationPage,
	},
	{
		Command:     "alethia classification unassign",
		Key:         fieldKeyClassID,
		Title:       "Resource id",
		Description: "The UUID of the resource to clear a value from",
		Arg:         "<id>",
		Page:        docsClassificationPage,
	},
	{
		Command:     "alethia classification unassign",
		Key:         fieldKeyClassValue,
		Title:       "Value",
		Description: "The value slug to clear; omit it to choose from what the resource actually carries",
		Arg:         "[value-slug]",
		Page:        docsClassificationPage,
	},

	// ── fleet ────────────────────────────────────────────────────────────────────────────────
	{
		Command:     "alethia fleet set",
		Key:         fieldKeyFleetProvider,
		Title:       "Provider",
		Description: "Which cloud's warm pool to configure; omit it to choose from the clouds Alethia supports",
		Arg:         "[provider]",
		Page:        docsFleetPage,
	},
	{
		Command:     "alethia fleet set",
		Key:         fieldKeyFleetWarmMin,
		Title:       "Warm floor",
		Description: "How many runners stay provisioned with no work to do",
		Flag:        "warm-min",
		Page:        docsFleetPage,
	},
	{
		Command:     "alethia fleet set",
		Key:         fieldKeyFleetMax,
		Title:       "Ceiling",
		Description: "The most instances the controller may ever run for this cloud",
		Flag:        "max",
		Page:        docsFleetPage,
	},
	{
		Command:     "alethia fleet set",
		Key:         fieldKeyFleetSlots,
		Title:       "Slots per runner",
		Description: "How many provisioning jobs one runner takes at once",
		Flag:        "slots",
		Page:        docsFleetPage,
	},
	{
		Command:     "alethia fleet set",
		Key:         fieldKeyFleetEnabled,
		Title:       "Enabled",
		Description: "Whether the controller provisions for this cloud at all; disabling drains it",
		Flag:        "enabled",
		Page:        docsFleetPage,
	},
	{
		Command:     "alethia fleet set",
		Key:         fieldKeyFleetChannel,
		Title:       "Release channel",
		Description: "A runner channel to track, e.g. stable; mutually exclusive with a pinned version",
		Flag:        "channel",
		Page:        docsFleetPage,
	},
	{
		Command:     "alethia fleet set",
		Key:         fieldKeyFleetVersion,
		Title:       "Pinned version",
		Description: "An exact runner version to hold this pool at; setting it clears the channel",
		Flag:        "version",
		Page:        docsFleetPage,
	},
}

// mustGovField returns the spec for one field.
//
// It panics on a miss, and that is the right failure: both arguments are constants in this
// package, so a miss is a programming error, and the alternative — a zero govField — is a form
// that opens with an empty title and an empty description and asks the user for something
// unnamed. TestHygCliGovForm_EveryFormFieldResolves drives every lookup the forms make, so an
// unresolvable key cannot ship.
func mustGovField(command, key string) govField {
	return governanceGroup().Must(command, key)
}

// governanceGroup wraps the governance group's table in the shared kit, so the lookup, the flag
// registration and the docs rendering are the ones every other group uses rather than five copies
// of each.
func governanceGroup() spec.Group {
	return spec.Group{Name: "governance", Source: "governance_fields.go", Fields: govFields}
}

// govGroupRoots are the top-level commands this noun group owns. Used to derive the group's leaves
// from the live command tree, so a new subcommand joins the guards without anyone remembering to
// add it.
var govGroupRoots = []string{
	"protection", "promotion", "classification", "activity", "alerts", "channels", "probes", "fleet",
}

// govGroupCommands returns every RUNNABLE command under govGroupRoots.
//
// Derived from the tree rather than listed, for the reason hyg_cli_render_test.go records at
// length: a hand-written list of what a guard watches stops covering silently. "Runnable", not
// "leaf" — `alethia activity` is a top-level command with a Run and no subcommands, so a
// leaf-only walk that descended into children would see nothing for it at all.
func govGroupCommands(root *cobra.Command) []*cobra.Command {
	inGroup := map[string]bool{}
	for _, r := range govGroupRoots {
		inGroup[r] = true
	}
	var out []*cobra.Command
	for _, top := range root.Commands() {
		if !inGroup[top.Name()] {
			continue
		}
		var walk func(c *cobra.Command)
		walk = func(c *cobra.Command) {
			if c.Run != nil || c.RunE != nil {
				out = append(out, c)
			}
			for _, child := range c.Commands() {
				walk(child)
			}
		}
		walk(top)
	}
	return out
}

// ── the closed sets ───────────────────────────────────────────────────────────────────────────
//
// Both come from packages/core/types, which is generated from the drizzle enum SSOT. Through the
// generated constants and not string literals, because a hand-written list of a finite known set
// stops covering silently: `--type`'s help text was such a list, and it ended in an ellipsis that
// told the reader nothing about most of the set.
//
// Both slices are also what the forms offer and what the validators accept, so the flag help, the
// picker and the refusal message say the same thing.

// creatableChannelTypes are the alert_channel_type values a new channel may be created with, in
// the order the console offers them.
//
// A SUBSET of the enum, on purpose. The enum still carries slack, rocketchat and discord because
// channels of those types already exist and stay listed (disabled); the control plane refuses to
// create new ones. Listing them is the read path's business — `channels list` prints whatever type
// a row carries — and offering them here would offer a choice the server refuses.
var creatableChannelTypes = []types.AlertChannelType{
	types.AlertChannelTypeEmail,
	types.AlertChannelTypeWebhook,
	types.AlertChannelTypePagerduty,
	types.AlertChannelTypeIncidentIo,
	types.AlertChannelTypeTeams,
	types.AlertChannelTypeGooglechat,
	types.AlertChannelTypeMattermost,
}

// retiredChannelTypes are the alert_channel_type values that may still be listed but can no longer
// be created. A --type naming one is refused with the control plane's own sentence.
var retiredChannelTypes = []types.AlertChannelType{
	types.AlertChannelTypeSlack,
	types.AlertChannelTypeRocketchat,
	types.AlertChannelTypeDiscord,
}

// errRetiredChannelTypeText is the control plane's refusal for a retired channel type, repeated
// here so a scripted caller reads the same sentence without a round trip.
const errRetiredChannelTypeText = "Slack, Rocket.Chat and Discord destinations are no longer offered. " +
	"Use email, a webhook, PagerDuty, incident.io, Microsoft Teams, Google Chat or Mattermost."

// channelTypeNames is every channel type `channels create` accepts, in the console's order.
func channelTypeNames() []string {
	out := make([]string, len(creatableChannelTypes))
	for i, t := range creatableChannelTypes {
		out[i] = string(t)
	}
	return out
}

// alertSeverityNames is every alert_severity value, in schema order.
func alertSeverityNames() []string {
	out := make([]string, len(types.AllAlertSeveritys))
	for i, s := range types.AllAlertSeveritys {
		out[i] = string(s)
	}
	return out
}

// cloudProviderNames is every cloud this build offers, in the catalog's order: AWS, GCP, Azure and
// Hetzner unless an operator re-enabled a hidden one. It is what the `fleet set` picker offers and
// what its refusal lists.
//
// The offered set and not the whole cloud_provider enum: the enum carries clouds the product does
// not offer, and a picker that listed them offered a choice the control plane refuses. Nothing is
// validated against this list — a provider typed as the argument is still sent as written.
func cloudProviderNames() []string {
	offered := EnabledCloudProviders()
	out := make([]string, len(offered))
	for i, p := range offered {
		out[i] = string(p)
	}
	return out
}
