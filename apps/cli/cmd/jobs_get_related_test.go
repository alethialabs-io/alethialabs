// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// relatedJobClient answers GetJob and GetJobRelated.
type relatedJobClient struct {
	job     *api.ProvisionJob
	conn    *api.JobConnections
	connErr error
}

func (c relatedJobClient) GetJob(string) (*api.ProvisionJob, error) { return c.job, nil }

func (c relatedJobClient) GetJobRelated(string) (*api.JobConnections, error) {
	return c.conn, c.connErr
}

func sampleJobConnections() *api.JobConnections {
	typical := 312.0
	return &api.JobConnections{
		Related: api.JobRelated{
			TypicalSeconds: &typical,
			TypicalRuns:    7,
			RerunOf:        strp("j0"),
			RerunAs:        strp("j9"),
			Chain: []api.RelatedJob{
				{ID: "plan-1111", JobType: "PLAN", Status: "SUCCESS"},
				{ID: "deploy-2222", JobType: "DEPLOY", Status: "FAILED"},
			},
			DesignSince: &api.DesignSince{Writes: 2},
		},
		Approval: &api.JobApproval{ID: "a1", Operation: "deploy", Status: "consumed", ConsumedJobID: strp("deploy-2222")},
	}
}

func TestJobGet_TheCardShowsTheChainLineageAndApproval(t *testing.T) {
	client := relatedJobClient{
		job:  &api.ProvisionJob{ID: "deploy-2222", JobType: "DEPLOY", Status: "FAILED", CreatedAt: time.Now()},
		conn: sampleJobConnections(),
	}
	view, err := runJobGet(client, "deploy-2222")
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := view.print(&Printer{Out: &out, Err: &bytes.Buffer{}, Format: ui.FormatTable}); err != nil {
		t.Fatal(err)
	}
	text := out.String()
	for _, want := range []string{"Approval", "deploy consumed", "Re-run of", "j0", "Re-run as", "j9", "Chain", "this job: Deploy FAILED", "Typical duration", "Design changed since"} {
		if !strings.Contains(text, want) {
			t.Errorf("the card lacks %q:\n%s", want, text)
		}
	}
}

func TestJobGet_JSONCarriesRelatedAndApproval(t *testing.T) {
	client := relatedJobClient{job: &api.ProvisionJob{ID: "deploy-2222"}, conn: sampleJobConnections()}
	view, err := runJobGet(client, "deploy-2222")
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := view.print(&Printer{Out: &out, Err: &bytes.Buffer{}, Format: ui.FormatJSON}); err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		ID      string `json:"id"`
		Related struct {
			Chain []struct {
				ID string `json:"id"`
			} `json:"chain"`
		} `json:"related"`
		Approval struct {
			Status string `json:"status"`
		} `json:"approval"`
	}
	if err := json.Unmarshal(out.Bytes(), &decoded); err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}
	if decoded.ID != "deploy-2222" || len(decoded.Related.Chain) != 2 || decoded.Approval.Status != "consumed" {
		t.Errorf("got %+v", decoded)
	}
}

func TestJobGet_AFailedRelatedReadStillShowsTheJob(t *testing.T) {
	client := relatedJobClient{job: &api.ProvisionJob{ID: "j1", Status: "SUCCESS"}, connErr: errors.New("404")}
	view, err := runJobGet(client, "j1")
	if err != nil {
		t.Fatalf("the job read failed because its neighbours could not be read: %v", err)
	}
	if view.Related != nil || view.Approval != nil {
		t.Errorf("got %+v", view)
	}
	var out bytes.Buffer
	if err := view.print(&Printer{Out: &out, Err: &bytes.Buffer{}, Format: ui.FormatJSON}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out.String(), `"related"`) || strings.Contains(out.String(), `"approval"`) {
		t.Errorf("absent neighbours are printed: %s", out.String())
	}
}

func TestJobRelatedRows_APendingRequestSaysWhenItExpires(t *testing.T) {
	rows := jobRelatedRows(nil, &api.JobApproval{ID: "a1", Operation: "destroy", Status: "pending", ExpiresAt: "2026-12-27T11:00:00.000Z"}, "p1")
	if len(rows) != 1 || !strings.Contains(rows[0][1], "expires") || strings.Contains(rows[0][1], "T11:00") {
		t.Errorf("got %v", rows)
	}
}
