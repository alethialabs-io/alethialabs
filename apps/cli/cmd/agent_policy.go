// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/spf13/cobra"
)

// `alethia agent policy` — the organization's agent policy, as Settings › Agents shows it: whether
// connected agents and the Alethia assistant may act at all, whether they are kept off production,
// and how long a request may wait to be approved and used.
//
// READ-ONLY, on purpose (org-settings design 2026-12-31, ruled that day). A pipeline can check the
// policy before it hands work to an agent; changing it stays a person's job in the console, and
// there is no write route behind this command for a script or an agent to reach. The route
// (apps/console/app/api/cli/agent-policy) runs the settings page's own read as the token's caller, so
// a service token reads it within its own scopes.

// agentPolicyReader is what `agent policy` needs of the control plane.
type agentPolicyReader interface {
	GetAgentPolicy() (*api.AgentPolicy, error)
}

var agentPolicyCmd = &cobra.Command{
	Use:   "policy",
	Short: "Show what agents may do in this organization",
	Long: `Show the organization's agent policy, as Settings › Agents shows it: whether connected agents
(Claude Code, Cursor and other MCP apps) and the Alethia assistant may act at all, whether an agent's
request to deploy or destroy production is refused at once, and how long a request may wait to be
approved and used.

This command only reads. The policy is changed by a person in the console, in Settings › Agents; it
also says whether you can change it there and, if you cannot, who can. A service token may read it
within its scopes, so a pipeline can check the policy before it hands work to an agent.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}
		if err := runAgentPolicy(api.NewClient(token), printer.Out, outputFormat(cmd)); err != nil {
			fail(governanceError(err))
		}
	},
}

// runAgentPolicy fetches the policy and prints it as a card.
func runAgentPolicy(c agentPolicyReader, out io.Writer, format string) error {
	var policy *api.AgentPolicy
	var err error
	runSpinner("Fetching the agent policy...", func() { policy, err = c.GetAgentPolicy() })
	if err != nil {
		return err
	}
	if policy == nil {
		// A success that carried no policy is the control plane's failure, said as one, not the
		// unclassified exit 1 (px-l3-incomplete-answer-exit-1).
		return clierr.New(clierr.CodeOperationFailed, "the control plane answered without the agent policy")
	}
	return ui.RenderCard(out, format, "Agent policy", agentPolicyRows(policy, format), policy)
}

// agentPolicyRows are the policy's fields as a card's rows, in the order the settings page shows them.
func agentPolicyRows(p *api.AgentPolicy, outFmt string) [][]string {
	rows := [][]string{
		{"Organization", ui.OrDash(ui.Wire(p.Organization))},
		{"Agent access", ui.Cell(outFmt, ui.WireBool(p.AgentAccessEnabled), apOnOff(p.AgentAccessEnabled))},
		{"Kept off production", ui.Cell(outFmt, ui.WireBool(p.AgentsKeptOffProduction), apOnOff(p.AgentsKeptOffProduction))},
		{"Request lifetime", ui.Cell(outFmt, strconv.Itoa(p.ApprovalTTLMinutes), apRequestLifetime(p.ApprovalTTLMinutes))},
		{"Enterprise controls", ui.Cell(outFmt, ui.WireBool(p.EnterpriseControls), apEnterpriseControls(p.EnterpriseControls))},
		{"You can change it", ui.Cell(outFmt, ui.WireBool(p.CanManage), apCanChange(p.CanManage))},
	}
	if !p.CanManage {
		rows = append(rows, []string{"Who can change it", apWhoCanChange(p.ManagedBy)})
	}
	return append(rows, []string{"Last changed", apLastChanged(p, outFmt)})
}

// apOnOff is a switch's value as the settings page labels it.
func apOnOff(on bool) string {
	if on {
		return "On"
	}
	return "Off"
}

// apRequestLifetime is the request lifetime as the settings page labels its presets.
func apRequestLifetime(minutes int) string {
	switch {
	case minutes < 60:
		return fmt.Sprintf("%d min", minutes)
	case minutes == 60:
		return "1 hour"
	case minutes%60 == 0:
		return fmt.Sprintf("%d hours", minutes/60)
	default:
		return fmt.Sprintf("%d min", minutes)
	}
}

// apEnterpriseControls says whether the plan has the Enterprise agent controls.
func apEnterpriseControls(entitled bool) string {
	if entitled {
		return "Included in the plan"
	}
	return "Not in this plan"
}

// apCanChange says whether, and where, the caller can change the policy.
func apCanChange(can bool) string {
	if can {
		return "Yes, in the console: Settings › Agents"
	}
	return "No"
}

// apWhoCanChange names who holds the Manage agents permission, as far as the caller may see names.
func apWhoCanChange(m *api.AgentPolicyManagers) string {
	if m == nil || len(m.Names) == 0 {
		return "Someone with the Manage agents permission"
	}
	names := strings.Join(m.Names, ", ")
	switch m.More {
	case 0:
		return names
	case 1:
		return names + " and 1 other"
	default:
		return fmt.Sprintf("%s and %d others", names, m.More)
	}
}

// apLastChanged is who changed the policy and when; for csv, the instant itself.
func apLastChanged(p *api.AgentPolicy, outFmt string) string {
	if p.UpdatedAt == nil {
		return ui.Cell(outFmt, "", "Never: every setting is the default")
	}
	when := ui.RelativeTime(*p.UpdatedAt)
	human := when
	if p.UpdatedBy != nil && *p.UpdatedBy != "" {
		human = *p.UpdatedBy + " · " + when
	}
	return ui.Cell(outFmt, *p.UpdatedAt, human)
}

func init() {
	agentCmd.AddCommand(agentPolicyCmd)
}
