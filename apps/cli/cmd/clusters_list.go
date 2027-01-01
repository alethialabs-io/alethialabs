// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/bubbles/table"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/spf13/cobra"
)

var clusterListColumns = []string{"Project", "Cluster", "Version", "Support", "Status", "ArgoCD", "Nodes", "Region", "Cost"}

var clusterListCmd = &cobra.Command{
	Use:   "list",
	Short: "List the clusters of every project environment",
	Long: `List every cluster across your projects, one row per project environment: the Kubernetes
version it runs as read back from the cloud (with drift against the design), when support for that
version ends, status, node sizing, region and estimated monthly cost. A version not read yet says
so and names the designed version only as designed. Use it to find the name
` + "`alethia cluster get`" + ` and ` + "`alethia cluster kubeconfig`" + ` take.

The command takes no input of its own: at a terminal it opens the navigable table, and in a pipe
or with --no-input it prints the static one. Use ` + "`alethia cluster get`" + ` for a single cluster.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		token, err := getAuthToken()
		if err != nil {
			fail(err)
			return
		}

		apiClient := api.NewClient(token)
		var clusters []api.ClusterSummary

		runSpinner("Fetching clusters...", func() {
			clusters, err = apiClient.GetClusters()
		})

		if err != nil {
			fail(fmt.Errorf("failed to fetch clusters: %w", err))
			return
		}

		if interactiveTable(cmd) {
			if len(clusters) == 0 {
				ui.MutedTo(printer.Out, clusterEmptyState)
				return
			}
			columns := make([]table.Column, len(clusterListColumns))
			widths := []int{22, 20, 24, 22, 26, 11, 12, 12, 12}
			for i, title := range clusterListColumns {
				columns[i] = table.Column{Title: title, Width: widths[i]}
			}
			plain := clusterRows(clusters, ui.FormatTable)
			rows := make([]table.Row, len(plain))
			for i, r := range plain {
				rows[i] = table.Row(r)
			}
			m := ui.NewTableModel(columns, rows, "clusters", "project", 0)
			if _, err := tea.NewProgram(m).Run(); err != nil {
				fail(fmt.Errorf("table error: %w", err))
			}
			return
		}

		p := printerFor(cmd)
		if err := renderClusters(p.Out, p.Format, clusters); err != nil {
			fail(err)
		}
	},
}

// clusterRows projects each cluster summary into a plain table row.
func clusterRows(clusters []api.ClusterSummary, outFmt string) [][]string {
	rows := make([][]string, len(clusters))
	for i, c := range clusters {
		clusterName := ui.Cell(outFmt, c.ClusterName, ui.OrDash(c.ClusterName))
		version := clusterVersionCell(c, outFmt)
		support := clusterSupportCell(c.Version, outFmt)
		nodes := fmt.Sprintf("%d/%d/%d", c.NodeMinSize, c.NodeDesiredSize, c.NodeMaxSize)
		// Surface the status message inline — it's the actionable detail when a
		// cluster is FAILED/degraded (the raw field is also in -o json).
		status := ui.Cell(outFmt, c.Status, ui.StatusCell(c.Status))
		if c.StatusMessage != "" {
			status = ui.Cell(outFmt, c.Status, ui.StatusCell(c.Status)+" — "+c.StatusMessage)
		}
		// The dash is rendered inline rather than through a helper on purpose: a `clusterCostCell`
		// returning ui.SymbolDash would be a second DEFINITION of the empty-value sentinel living
		// in a command file, which is what hoisting the render helpers (#3694) ended. The costed
		// arm goes through the one money rule — see clusterCost.
		cost := ui.Cell(outFmt, "", ui.SymbolDash)
		if c.EstimatedMonthlyCost != nil {
			cost = ui.Cell(outFmt, fmt.Sprintf("%.2f", *c.EstimatedMonthlyCost), clusterCost(*c.EstimatedMonthlyCost))
		}
		// ArgoCD (cluster-side GitOps CD) is installed on every provisioned cluster;
		// "exposed" = a managed-ingress URL exists (see `cluster get`), else port-forward.
		argocd := ui.Cell(outFmt, "", ui.SymbolDash)
		if c.ClusterName != "" {
			if c.ArgocdURL != "" {
				argocd = "exposed"
			} else {
				argocd = "port-fwd"
			}
		}
		rows[i] = []string{
			clusterLabel(c),
			clusterName,
			version,
			support,
			status,
			argocd,
			nodes,
			c.Region,
			cost,
		}
	}
	return rows
}

// clusterVersionCell is the Version cell: the version the cloud reports the cluster RUNS (#10669),
// with drift against the design when there is any. A version not read says "not read" and names the
// designed one only as designed; the CSV value is the running version, empty when not read. A server
// older than #10669 sends no version object, and then the designed version is labelled as such.
func clusterVersionCell(c api.ClusterSummary, outFmt string) string {
	v := c.Version
	if v == nil {
		if c.ClusterVersion == "" {
			return ui.Cell(outFmt, "", ui.SymbolDash)
		}
		return ui.Cell(outFmt, "", c.ClusterVersion+" (designed)")
	}
	if v.VersionState != "read" || v.VersionRunning == nil {
		human := "not read"
		if v.VersionDesigned != nil && *v.VersionDesigned != "" {
			human += " (designed " + *v.VersionDesigned + ")"
		}
		return ui.Cell(outFmt, "", human)
	}
	running := *v.VersionRunning
	return ui.Cell(outFmt, running, running+clusterDriftSuffix(v))
}

// clusterDriftSuffix says how the running version differs from the design, in words: empty when it
// does not, or when nothing can be compared.
func clusterDriftSuffix(v *api.ClusterVersion) string {
	designed := ""
	if v.VersionDesigned != nil {
		designed = *v.VersionDesigned
	}
	switch v.VersionDrift {
	case "ahead":
		if designed != "" {
			return " (ahead of " + designed + ")"
		}
		return " (ahead of the design)"
	case "behind":
		if designed != "" {
			return " (behind " + designed + ")"
		}
		return " (behind the design)"
	case "unpinned":
		return " (unpinned)"
	default:
		return ""
	}
}

// clusterSupportCell is the Support cell: when support for the running version ends on the
// cluster's plan, with the days left and a warning from 60 days out. A dash when it is not known.
func clusterSupportCell(v *api.ClusterVersion, outFmt string) string {
	if v == nil || v.SupportEnd == nil || *v.SupportEnd == "" {
		return ui.Cell(outFmt, "", ui.SymbolDash)
	}
	end := *v.SupportEnd
	human := "ends " + end
	if v.SupportDaysLeft != nil {
		days := *v.SupportDaysLeft
		switch {
		case days < 0:
			human = ui.SymbolError + " ended " + end
		case v.SupportWarning != nil && (*v.SupportWarning == "within_30_days" || *v.SupportWarning == "within_60_days"):
			human = ui.SymbolPending + " " + human + fmt.Sprintf(" (%d days)", days)
		default:
			human += fmt.Sprintf(" (%d days)", days)
		}
	}
	return ui.Cell(outFmt, end, human)
}

// renderClusters writes the cluster list to out in the requested format.
func renderClusters(out io.Writer, outFormat string, clusters []api.ClusterSummary) error {
	if len(clusters) == 0 && outFormat == ui.FormatTable {
		fmt.Fprintln(out, ui.MutedStyle.Render(clusterEmptyState))
		return nil
	}
	return ui.Render(out, outFormat, ui.TableSpec{
		Columns: clusterListColumns,
		Rows:    clusterRows(clusters, outFormat),
	}, clusters)
}

func init() {
	clusterCmd.AddCommand(clusterListCmd)
}
