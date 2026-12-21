// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/internal/cloudshell"
	"github.com/alethialabs-io/alethialabs/apps/cli/internal/connector"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

var (
	connectorAzureSubscription string
	connectorAzureTenantID     string
	connectorAzureClientID     string
	connectorAzureManual       bool
)

// azureConnector is the Azure entry of the parent command's help.
var azureConnector = registerConnector(connectorInfo{
	Slug:    "azure",
	Keyless: "an Azure federated identity",
})

var connectorAzureCmd = &cobra.Command{
	Use:   "azure",
	Short: "Connect an Azure subscription",
	Long: `Connect an Azure subscription with a federated identity. Run it once per
subscription, before the first deploy into that subscription.

The setup creates a user-assigned managed identity in your subscription (a plain ARM
resource — no App Registration, no client secret) with a federated credential trusting
Alethia's OIDC issuer, and grants it a least-privilege role. There is no platform Entra
app: Alethia authenticates AS your managed identity, whose client id the setup prints.

By default the setup runs with your local az CLI. Use --manual to run it in
Azure Cloud Shell and paste back the tenant, client, and subscription IDs, or pass
--tenant-id and --client-id for a managed identity you already created — the flag
form of that same paste, so the command works under --no-input with no az CLI on the
machine.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runConnect(cmd, azureConnectFlow()); err != nil {
			fail(err)
		}
	},
}

// azureConnectFlow is the Azure half of the connection pipeline, for the flags this invocation
// gave.
func azureConnectFlow() connectFlow {
	flagIDs := strings.TrimSpace(connectorAzureTenantID) != "" || strings.TrimSpace(connectorAzureClientID) != ""
	mode := "local"
	switch {
	case flagIDs:
		mode = "identity-ids"
	case connectorAzureManual:
		mode = "manual"
	}

	var ids *cloudshell.AzureIDs
	return connectFlow{
		Provider: azureConnector.Slug,
		Mode:     mode,
		Steps:    []string{"Subscription", "Create managed identity", "Connection test"},
		Check: func() error {
			if err := refuseMultipleModes(
				modeFlag{"--tenant-id/--client-id", flagIDs},
				modeFlag{"--manual", connectorAzureManual},
			); err != nil {
				return err
			}
			subscription := strings.TrimSpace(connectorAzureSubscription)
			if subscription == "" {
				if err := requireInteractiveForm(); err != nil {
					return inputRequiredError(err, "no subscription given: pass --subscription")
				}
			}
			switch mode {
			case "identity-ids":
				// Both ids are required together — a half-given pair is a mistake, not a partial
				// instruction. A subscription that is still to be asked for is checked once it is
				// known.
				if subscription != "" {
					_, err := azureFlagIDs(connectorAzureTenantID, connectorAzureClientID, subscription)
					return err
				}
			case "manual":
				return requirePromptFor("--manual", "the identity ids", "--tenant-id and --client-id")
			case "local":
				if err := cloudshell.EnsureAz(); err != nil {
					return missingToolError(err,
						"Install it from https://learn.microsoft.com/cli/azure/install-azure-cli. "+
							"Or re-run with --manual to set it up in Azure Cloud Shell.")
				}
			}
			return nil
		},
		Prepare: func(_ *Printer) error {
			if connectorAzureSubscription == "" {
				if err := runHuhForm(huh.NewGroup(
					huh.NewInput().
						Title("Azure Subscription ID").
						Description("The subscription Alethia should provision into").
						Value(&connectorAzureSubscription),
				)); err != nil {
					return formError(err)
				}
			}
			connectorAzureSubscription = strings.TrimSpace(connectorAzureSubscription)
			if connectorAzureSubscription == "" {
				return invalidInputError("a subscription ID is required")
			}
			return nil
		},
		Capture: func(p *Printer, trust trustTarget) (map[string]interface{}, error) {
			var err error
			switch mode {
			case "identity-ids":
				// The flag half of the manual flow: the managed identity already exists, so there
				// is nothing to create and nothing to paste.
				ids, err = azureFlagIDs(connectorAzureTenantID, connectorAzureClientID, connectorAzureSubscription)
			case "manual":
				ids, err = azureManualFlow(p, connectorAzureSubscription, trust)
			default:
				p.Progress("Running setup via the local az CLI...")
				ids, err = cloudshell.RunAzureSetup(connector.AzureSetupScript, connectorAzureSubscription, trust.Subject)
			}
			if err != nil {
				return nil, err
			}
			return map[string]interface{}{
				"tenant_id":       ids.TenantID,
				"client_id":       ids.ClientID,
				"subscription_id": ids.SubscriptionID,
			}, nil
		},
		Connected: func() string { return fmt.Sprintf("Azure subscription %q connected", ids.SubscriptionID) },
	}
}

// azureManualFlow guides the user through Azure Cloud Shell and prompts for the
// resulting tenant/client/subscription IDs. The client id is the managed identity the
// script creates in the subscription (printed in its output), not a platform app.
func azureManualFlow(p *Printer, subscriptionID string, trust trustTarget) (*cloudshell.AzureIDs, error) {
	p.Progress("Manual setup:")
	fmt.Fprintf(p.Err, "  Open Azure Cloud Shell (%s) and run:\n\n", azureCloudShellURL)
	fmt.Fprintf(p.Err,
		"     curl -sO %s/alethia-azure-setup.sh && %s bash alethia-azure-setup.sh %s\n\n",
		connectorBaseURL, trust.subjectEnv(), subscriptionID,
	)
	fmt.Fprintln(p.Err, "  Then paste the values it prints below.")

	ids := &cloudshell.AzureIDs{SubscriptionID: subscriptionID}
	if err := runHuhForm(huh.NewGroup(
		huh.NewInput().Title("Tenant ID").Value(&ids.TenantID),
		huh.NewInput().Title("Client ID").Description("The managed identity's application id").Value(&ids.ClientID),
		huh.NewInput().Title("Subscription ID").Value(&ids.SubscriptionID),
	)); err != nil {
		return nil, formError(err)
	}

	ids.TenantID = strings.TrimSpace(ids.TenantID)
	ids.ClientID = strings.TrimSpace(ids.ClientID)
	ids.SubscriptionID = strings.TrimSpace(ids.SubscriptionID)
	if ids.TenantID == "" || ids.ClientID == "" || ids.SubscriptionID == "" {
		return nil, invalidInputError("tenant, client, and subscription IDs are all required")
	}
	return ids, nil
}

// azureFlagIDs validates the flag-supplied triple. It requires the tenant and client ids
// TOGETHER: a connection made with one of them missing would be stored and then fail its
// health probe with an Azure-side message, which reads as a cloud fault rather than as the
// missing flag it is.
func azureFlagIDs(tenantID, clientID, subscriptionID string) (*cloudshell.AzureIDs, error) {
	ids := &cloudshell.AzureIDs{
		TenantID:       strings.TrimSpace(tenantID),
		ClientID:       strings.TrimSpace(clientID),
		SubscriptionID: strings.TrimSpace(subscriptionID),
	}
	var missing []string
	if ids.TenantID == "" {
		missing = append(missing, "--tenant-id")
	}
	if ids.ClientID == "" {
		missing = append(missing, "--client-id")
	}
	if ids.SubscriptionID == "" {
		missing = append(missing, "--subscription")
	}
	if len(missing) > 0 {
		return nil, invalidInputError(
			"missing %s — the tenant, client and subscription ids are required together",
			strings.Join(missing, " and "))
	}
	return ids, nil
}

func init() {
	connectorCmd.AddCommand(connectorAzureCmd)
	connectorAzureCmd.Flags().StringVar(&connectorAzureSubscription, "subscription", "", "Azure subscription ID")
	connectorAzureCmd.Flags().StringVar(&connectorAzureTenantID, "tenant-id", "", "Azure tenant ID of a managed identity you already created (with --client-id)")
	connectorAzureCmd.Flags().StringVar(&connectorAzureClientID, "client-id", "", "Client (application) ID of a managed identity you already created (with --tenant-id)")
	connectorAzureCmd.Flags().BoolVar(&connectorAzureManual, "manual", false, "Run setup in Azure Cloud Shell and paste the result")
}
