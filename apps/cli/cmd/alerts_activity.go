// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia alerts activity` — the delivery history, as the console's Alerts page shows it under a
// destination: every message a rule sent or tried to send, where to, and how it went (CLI/console
// parity, the page ledger's "No alert activity in the CLI" gap). READ-ONLY: retrying a delivery that
// gave up is a console action, and the command says where.

// deliveryStatuses is the closed set --status takes (the alert_delivery_status enum).
var deliveryStatuses = []string{
	api.DeliveryStatusPending,
	api.DeliveryStatusSent,
	api.DeliveryStatusFailed,
	api.DeliveryStatusDead,
}

// deliveriesTroubleValue is the picker's value for the deliveries that did not get through.
var deliveriesTroubleValue = api.DeliveryStatusFailed + "," + api.DeliveryStatusDead

var (
	deliveriesStatusFlag  []string
	deliveriesChannelFlag string
	deliveriesLimitFlag   int
	deliveriesCursorFlag  string
	deliveriesAllFlag     bool
)

var alertsActivityCmd = &cobra.Command{
	Use:   "activity",
	Short: "List the alert deliveries, newest first",
	Args:  cobra.NoArgs,
	Long: `Lists what your organization's alert rules sent, newest first: the event, the destination it
went to, whether it got through, how many attempts it took and the last error.

Every delivery is listed unless --status names some: pending, sent, failed (being retried) or dead
(given up). --channel keeps one destination's deliveries; alethia channels list prints the ids. On a
terminal with no filter given, you are asked which.

One page is printed: --limit sets its size (at most 100). When more follow, the next page is
--cursor with the value printed under the table, and --all prints every page. Under -o json the
result is the deliveries and next_cursor, null on the last page.`,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runDeliveriesCmd(cmd); err != nil {
			fail(err)
		}
	},
}

// alertDeliveriesClient is the slice of the API client this command uses, so its body runs against a fake.
type alertDeliveriesClient interface {
	ListAlertDeliveries(p api.ListAlertDeliveriesParams) (*api.AlertDeliveriesPage, error)
}

// deliveriesQuery is which deliveries one `alerts activity` asks for.
type deliveriesQuery struct {
	Params api.ListAlertDeliveriesParams
	// All walks every page from Params.Cursor instead of stopping after one.
	All bool
}

// deliveriesResult is the result of `alerts activity`: the deliveries, and the cursor of the next page.
type deliveriesResult struct {
	Deliveries []api.AlertDelivery `json:"deliveries"`
	NextCursor *string             `json:"next_cursor"`
}

// deliveryColumns are the columns of the list.
var deliveryColumns = []string{"ID", "Status", "Event", "Destination", "Attempts", "Created", "Last error"}

// deliveriesQueryFrom validates the flags into a query. No --status is every status.
func deliveriesQueryFrom(cmd *cobra.Command) (deliveriesQuery, error) {
	status := []string{}
	if cmd.Flags().Changed("status") &&
		!(len(deliveriesStatusFlag) == 1 && strings.EqualFold(strings.TrimSpace(deliveriesStatusFlag[0]), approvalsEveryStatus)) {
		var err error
		if status, err = closedValues("status", deliveriesStatusFlag, deliveryStatuses); err != nil {
			return deliveriesQuery{}, err
		}
	}
	if deliveriesLimitFlag < 0 || deliveriesLimitFlag > approvalsListMaxLimit {
		return deliveriesQuery{}, refusal(clierr.CodeInvalidFlag, "", "--limit must be between 1 and %d", approvalsListMaxLimit)
	}
	return deliveriesQuery{
		Params: api.ListAlertDeliveriesParams{
			Status:    status,
			ChannelID: strings.TrimSpace(deliveriesChannelFlag),
			Cursor:    strings.TrimSpace(deliveriesCursorFlag),
			Limit:     deliveriesLimitFlag,
		},
		All: deliveriesAllFlag,
	}, nil
}

// promptDeliveryStatus asks which deliveries to list. A package variable so a test can answer it.
var promptDeliveryStatus = func(current string) (string, error) {
	chosen := current
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().
			Title("Which deliveries?").
			Description("The statuses --status takes").
			Options(
				huh.NewOption("Every delivery", ""),
				huh.NewOption("Did not get through (failed, dead)", deliveriesTroubleValue),
				huh.NewOption(api.DeliveryStatusPending, api.DeliveryStatusPending),
				huh.NewOption(api.DeliveryStatusSent, api.DeliveryStatusSent),
				huh.NewOption(api.DeliveryStatusFailed, api.DeliveryStatusFailed),
				huh.NewOption(api.DeliveryStatusDead, api.DeliveryStatusDead),
			).
			Value(&chosen),
	)); err != nil {
		return current, err
	}
	return chosen, nil
}

// deliveryStatusFor answers the status filter from the flags, or from the picker for a person about
// to read the table who named no filter at all. A picker that cannot be shown keeps every status and
// says so on stderr; an abort stops the command.
func deliveryStatusFor(cmd *cobra.Command, status []string) ([]string, error) {
	for _, name := range []string{"status", "channel", "cursor", "all"} {
		if cmd.Flags().Changed(name) {
			return status, nil
		}
	}
	if outputFormat(cmd) != ui.FormatTable || !canPromptForm() {
		return status, nil
	}
	chosen, err := promptDeliveryStatus("")
	if err != nil {
		if errors.Is(err, huh.ErrUserAborted) {
			return status, err
		}
		fmt.Fprintln(os.Stderr, ui.MutedStyle.Render(
			fmt.Sprintf("%s Listing every delivery — the picker could not be shown (%v).", ui.SymbolPoint, err)))
		return status, nil
	}
	if chosen == "" {
		return []string{}, nil
	}
	return strings.Split(chosen, ","), nil
}

// runDeliveriesCmd is `alerts activity` from the command line to the printed list.
func runDeliveriesCmd(cmd *cobra.Command) error {
	q, err := deliveriesQueryFrom(cmd)
	if err != nil {
		return err
	}
	if q.Params.Status, err = deliveryStatusFor(cmd, q.Params.Status); err != nil {
		return err
	}
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	var result deliveriesResult
	runSpinner("Fetching deliveries...", func() {
		result, err = runDeliveries(api.NewClient(token), q)
	})
	if err != nil {
		return err
	}
	return result.print(printerFor(cmd), q)
}

// runDeliveries fetches one page, or with q.All every page from q.Params.Cursor.
func runDeliveries(c alertDeliveriesClient, q deliveriesQuery) (deliveriesResult, error) {
	result := deliveriesResult{Deliveries: []api.AlertDelivery{}}
	params := q.Params
	for pages := 0; pages < approvalsListMaxPages; pages++ {
		page, err := c.ListAlertDeliveries(params)
		if err != nil {
			return deliveriesResult{}, err
		}
		if page == nil {
			break
		}
		result.Deliveries = append(result.Deliveries, page.Deliveries...)
		result.NextCursor = page.NextCursor
		if !q.All || page.NextCursor == nil || *page.NextCursor == "" {
			break
		}
		params.Cursor = *page.NextCursor
	}
	return result, nil
}

// Table returns the deliveries as csv rows, so Printer.Result has a csv form for the list.
func (r deliveriesResult) Table() ui.TableSpec {
	return ui.TableSpec{Columns: deliveryColumns, Rows: deliveryRows(r.Deliveries, ui.FormatCSV)}
}

// print writes the list on p in p's format; for a person, the next page's cursor and where a delivery
// that gave up is retried go on stderr.
func (r deliveriesResult) print(p *Printer, q deliveriesQuery) error {
	if p.Format != ui.FormatTable {
		return p.Result(r, nil)
	}
	if len(r.Deliveries) == 0 {
		msg := "No deliveries match."
		if len(q.Params.Status) == 0 && q.Params.ChannelID == "" && q.Params.Cursor == "" {
			msg = "No alert has been sent yet."
		}
		ui.MutedTo(p.Out, msg)
		return nil
	}
	if err := p.Table(ui.TableSpec{Columns: deliveryColumns, Rows: deliveryRows(r.Deliveries, p.Format)}, r.Deliveries); err != nil {
		return err
	}
	if r.NextCursor != nil && *r.NextCursor != "" {
		p.Note(fmt.Sprintf("More deliveries follow. Next page: --cursor %s. Everything: --all.", *r.NextCursor))
	}
	for _, d := range r.Deliveries {
		if d.Status == api.DeliveryStatusDead {
			p.Note("A dead delivery gave up. Fix the destination, then retry it from its delivery in the console's Alerts page.")
			break
		}
	}
	return nil
}

// deliveryRows projects each delivery into table cells.
func deliveryRows(deliveries []api.AlertDelivery, outFmt string) [][]string {
	rows := make([][]string, len(deliveries))
	human := ui.HumanReadable(outFmt)
	for i, d := range deliveries {
		id := d.ID
		if human {
			id = ui.TruncID(d.ID)
		}
		dest := untrustedText(orEmpty(d.Channel))
		if dest == "" && human {
			dest = "(deleted)"
		}
		lastError := untrustedText(orEmpty(d.LastError))
		if human {
			lastError = ui.OrDash(lastError)
		}
		rows[i] = []string{
			id,
			d.Status,
			d.Event,
			dest,
			strconv.Itoa(d.Attempts),
			approvalTimeCell(outFmt, d.CreatedAt),
			lastError,
		}
	}
	return rows
}

func init() {
	alertsActivityCmd.Flags().StringSliceVar(&deliveriesStatusFlag, "status", nil,
		"statuses to list, comma-separated: "+strings.Join(deliveryStatuses, ", ")+", or every (default: every)")
	alertsActivityCmd.Flags().StringVar(&deliveriesChannelFlag, "channel", "", "only deliveries to this destination, by id")
	alertsActivityCmd.Flags().IntVarP(&deliveriesLimitFlag, "limit", "n", 0,
		fmt.Sprintf("deliveries per page, 1 to %d (default 50)", approvalsListMaxLimit))
	alertsActivityCmd.Flags().StringVar(&deliveriesCursorFlag, "cursor", "",
		"the next page: the cursor printed under the previous one (next_cursor in json)")
	alertsActivityCmd.Flags().BoolVar(&deliveriesAllFlag, "all", false, "walk every page and print the whole list")

	alertsCmd.AddCommand(alertsActivityCmd)
}
