// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// sparseAddClient answers AddComponent and AddEnvironment with whatever it holds, nil included —
// a 200 whose body carried no `component` or `environment` key. The shared fakeClient always
// invents a record, so the interface is embedded for every other method: none is called on these
// paths, and a nil embedded interface panics loudly if that ever stops being true.
type sparseAddClient struct {
	apiClient
	comp *api.Component
	env  *api.Environment
}

// AddComponent returns the held component, which may be nil, and no error.
func (s sparseAddClient) AddComponent(string, string, string, string, map[string]interface{}) (*api.Component, error) {
	return s.comp, nil
}

// AddEnvironment returns the held environment, which may be nil, and no error.
func (s sparseAddClient) AddEnvironment(api.AddEnvironmentParams) (*api.Environment, error) {
	return s.env, nil
}

// assertLacksRefusal holds err to the sparse-answer refusal: a classified unavailable error (exit
// 11), never the unclassified exit 1, naming what was missing and carrying the given hint. It also
// holds it through the wrap each command's Run adds, which is how it reaches the exit table.
func assertLacksRefusal(t *testing.T, err error, what, hint string) {
	t.Helper()
	if err == nil {
		t.Fatal("a success answer without the record was reported as a success")
	}
	e := clierr.From(fmt.Errorf("wrapped by Run: %w", err))
	if e.Code != clierr.CodeServiceUnavailable || e.Class != clierr.ClassUnavailable || e.Exit != clierr.ExitUnavailable {
		t.Errorf("classified as %s/%s exit %d, want service_unavailable/unavailable exit %d",
			e.Code, e.Class, e.Exit, clierr.ExitUnavailable)
	}
	if !strings.Contains(err.Error(), what) {
		t.Errorf("the refusal does not name the %s: %q", what, err.Error())
	}
	var typed *clierr.Error
	if !errors.As(err, &typed) {
		t.Fatalf("the refusal is not a *clierr.Error: %T", err)
	}
	if typed.Hint != hint {
		t.Errorf("hint = %q, want %q", typed.Hint, hint)
	}
}

// TestSparse_BillingWithoutRecordRefuses pins #9464 for `alethia billing`: a 200 with no
// `billing` key used to dereference nil and panic.
func TestSparse_BillingWithoutRecordRefuses(t *testing.T) {
	for _, format := range []string{ui.FormatTable, "json", "csv"} {
		var buf bytes.Buffer
		err := runBilling(&fakeClient{}, &buf, format)
		assertLacksRefusal(t, err, "billing record", "")
		if buf.Len() != 0 {
			t.Errorf("%s: wrote %q to stdout on a refusal", format, buf.String())
		}
	}
}

// TestSparse_BillingWithEmptyFieldsRendersDashes pins that a record whose fields were all left
// out renders, with every absent field as the dash rather than a blank cell.
func TestSparse_BillingWithEmptyFieldsRendersDashes(t *testing.T) {
	var buf bytes.Buffer
	if err := runBilling(&fakeClient{billing: &api.Billing{}}, &buf, ui.FormatTable); err != nil {
		t.Fatalf("runBilling on an empty record: %v", err)
	}
	if got := strings.Count(buf.String(), ui.SymbolDash); got < 6 {
		t.Errorf("want all six absent fields as %q, found %d:\n%s", ui.SymbolDash, got, buf.String())
	}
}

// TestSparse_UsageWithoutRecordRefuses pins #9464 for `alethia usage`. A missing record is not
// rendered as zero counts: zero is a claim the control plane did not make.
func TestSparse_UsageWithoutRecordRefuses(t *testing.T) {
	for _, format := range []string{ui.FormatTable, "json", "csv"} {
		var buf bytes.Buffer
		err := runUsage(&fakeClient{}, &buf, format)
		assertLacksRefusal(t, err, "usage record", "")
		if buf.Len() != 0 {
			t.Errorf("%s: wrote %q to stdout on a refusal", format, buf.String())
		}
	}
}

// TestSparse_ComponentAddWithoutRecordRefuses pins #9464 for `alethia project component add`.
// The add may have landed, so the hint is the list that says whether it did.
func TestSparse_ComponentAddWithoutRecordRefuses(t *testing.T) {
	var buf bytes.Buffer
	err := runComponentAdd(sparseAddClient{}, testPrinter(&buf, ui.FormatTable),
		componentRequest{Project: "api", Kind: "databases", Name: "main"}, false)
	assertLacksRefusal(t, err, "component it added", "alethia project component list --project api")
	if buf.Len() != 0 {
		t.Errorf("wrote %q on a refusal", buf.String())
	}
}

// TestSparse_ComponentAddWithEmptyRecordUsesTheRequest pins that a record with its fields left
// out is reported from the request: the kind and name asked for, the request's handle as the
// result id, and no empty "()" where the id would be.
func TestSparse_ComponentAddWithEmptyRecordUsesTheRequest(t *testing.T) {
	var buf bytes.Buffer
	err := runComponentAdd(sparseAddClient{comp: &api.Component{}}, testPrinter(&buf, ui.FormatTable),
		componentRequest{Project: "api", Kind: "databases", Name: "main", Env: "dev"}, false)
	if err != nil {
		t.Fatalf("runComponentAdd on an empty record: %v", err)
	}
	out := buf.String()
	if !strings.Contains(out, "Added databases component main in dev") || strings.Contains(out, "()") {
		t.Errorf("unexpected confirmation: %q", out)
	}

	buf.Reset()
	err = runComponentAdd(sparseAddClient{comp: &api.Component{}}, testPrinter(&buf, "json"),
		componentRequest{Project: "api", Kind: "network"}, false)
	if err != nil {
		t.Fatalf("runComponentAdd json on an empty record: %v", err)
	}
	if !strings.Contains(buf.String(), `"network"`) {
		t.Errorf("the result does not name the component by its kind: %s", buf.String())
	}
}

// TestSparse_EnvAddWithoutRecordRefuses pins #9464 for `alethia project env add`.
func TestSparse_EnvAddWithoutRecordRefuses(t *testing.T) {
	var buf bytes.Buffer
	err := runProjectEnvAdd(sparseAddClient{}, testPrinter(&buf, ui.FormatTable),
		api.AddEnvironmentParams{Project: "api", Name: "staging", Stage: "staging"}, false)
	assertLacksRefusal(t, err, "environment it added", "alethia project env list --project api")
	if buf.Len() != 0 {
		t.Errorf("wrote %q on a refusal", buf.String())
	}
}

// TestSparse_EnvAddWithEmptyRecordUsesTheRequest pins that an environment record with its fields
// left out is reported with the name and stage that were asked for.
func TestSparse_EnvAddWithEmptyRecordUsesTheRequest(t *testing.T) {
	var buf bytes.Buffer
	err := runProjectEnvAdd(sparseAddClient{env: &api.Environment{}}, testPrinter(&buf, ui.FormatTable),
		api.AddEnvironmentParams{Project: "api", Name: "staging", Stage: "staging"}, false)
	if err != nil {
		t.Fatalf("runProjectEnvAdd on an empty record: %v", err)
	}
	if !strings.Contains(buf.String(), "Added environment staging (staging, namespace placement)") {
		t.Errorf("unexpected confirmation: %q", buf.String())
	}
}

// sparseCreateClient answers CreateProject with a nil project and no error — a 200 whose body
// carried no `project` key. Every other method is the nil embedded interface, which panics loudly
// if this path ever calls one.
type sparseCreateClient struct{ apiClient }

// CreateProject returns no project and no error.
func (sparseCreateClient) CreateProject(api.CreateProjectParams) (*api.Project, error) {
	return nil, nil
}

// TestSparse_ProjectCreateWithoutRecordRefuses: `alethia project create` used to dereference the
// missing project and panic (the CLI matrix, `--cloud-account=` against its fake control plane).
// The refusal points at `alethia project list`, which shows whether the create landed anyway.
func TestSparse_ProjectCreateWithoutRecordRefuses(t *testing.T) {
	for _, format := range []string{ui.FormatTable, "json"} {
		var buf bytes.Buffer
		err := runProjectCreate(sparseCreateClient{}, testPrinter(&buf, format), api.CreateProjectParams{ProjectName: "p", Region: "eu-west-1"}, false)
		assertLacksRefusal(t, err, "project", "alethia project list")
		if buf.Len() != 0 {
			t.Errorf("%s: wrote %q to stdout on a refusal", format, buf.String())
		}
	}
}
