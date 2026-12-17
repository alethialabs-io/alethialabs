// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// The two apply errors CAPTURED from the Azure full-bar nightly (#9543): the "err" field of the
// runner's `job execution failed` line in run 50018272929, attempts 1 and 2, verbatim except that the
// subscription id is zeroed. The "tofu apply failed: " prefix deploy.go adds is not part of tofu's error.
const (
	capturedAddr = "module.azure_db[0].azurerm_postgresql_flexible_server.this[0]"

	errRegionalAllocationFailed = "exit status 1\n\nError: creating Flexible Server (Subscription: \"00000000-0000-0000-0000-000000000000\"\nResource Group Name: \"rg-alethia-nl-50018272929-1\"\nFlexible Server Name: \"alethia-nl-50018272929-1-db\"): polling after CreateOrUpdate: polling failed: the Azure API returned the following error:\n\nStatus: \"RegionalAllocationFailed\"\nCode: \"\"\nMessage: \"We do not have sufficient capacity for the requested compute size in this region.\"\nActivity Id: \"\"\n\n---\n\nAPI Response:\n\n----[start]----\n{\"name\":\"1f0b95ce-c321-45d2-912a-7985586fb29c\",\"status\":\"Failed\",\"startTime\":\"2026-12-17T09:29:17.757Z\",\"error\":{\"code\":\"RegionalAllocationFailed\",\"message\":\"We do not have sufficient capacity for the requested compute size in this region.\"}}\n-----[end]-----\n\n\n  with module.azure_db[0].azurerm_postgresql_flexible_server.this[0],\n  on modules/azure-db/main.tf line 69, in resource \"azurerm_postgresql_flexible_server\" \"this\":\n  69: resource \"azurerm_postgresql_flexible_server\" \"this\" {\n\n"

	errCapacityNotAvailable = "exit status 1\n\nError: creating Flexible Server (Subscription: \"00000000-0000-0000-0000-000000000000\"\nResource Group Name: \"rg-alethia-nl-50018272929-2\"\nFlexible Server Name: \"alethia-nl-50018272929-2-db\"): polling after CreateOrUpdate: polling failed: the Azure API returned the following error:\n\nStatus: \"CapacityNotAvailable\"\nCode: \"\"\nMessage: \"Capacity is not available in this region/zone. Please retry after some time.\"\nActivity Id: \"\"\n\n---\n\nAPI Response:\n\n----[start]----\n{\"name\":\"74b3f121-c56f-4bdb-8693-b24bc5473dac\",\"status\":\"Failed\",\"startTime\":\"2026-12-17T11:13:34.243Z\",\"error\":{\"code\":\"CapacityNotAvailable\",\"message\":\"Capacity is not available in this region/zone. Please retry after some time.\"}}\n-----[end]-----\n\n\n  with module.azure_db[0].azurerm_postgresql_flexible_server.this[0],\n  on modules/azure-db/main.tf line 69, in resource \"azurerm_postgresql_flexible_server\" \"this\":\n  69: resource \"azurerm_postgresql_flexible_server\" \"this\" {\n\n"

	// What azurerm prints on the retry when Azure KEPT the failed server: tf.ImportAsExistsError.
	errAlreadyExists = "exit status 1\n\nError: a resource with the ID \"/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-x/providers/Microsoft.DBforPostgreSQL/flexibleServers/x-db\" already exists - to be managed via Terraform this resource needs to be imported into the State. Please see the resource documentation for \"azurerm_postgresql_flexible_server\" for more information.\n\n  with module.azure_db[0].azurerm_postgresql_flexible_server.this[0],\n  on modules/azure-db/main.tf line 69\n"
)

func TestClassifyCapacityError(t *testing.T) {
	tests := []struct {
		name          string
		text          string
		wantOK        bool
		wantCode      string
		wantCloud     string
		wantAddr      string
		wantRetryable bool
	}{
		{"captured RegionalAllocationFailed", errRegionalAllocationFailed, true, "RegionalAllocationFailed", "azure", capturedAddr, true},
		{"captured CapacityNotAvailable", errCapacityNotAvailable, true, "CapacityNotAvailable", "azure", capturedAddr, true},
		{"azure zonal allocation", "Status: \"ZonalAllocationFailed\"", true, "ZonalAllocationFailed", "azure", "", true},
		{"azure vm allocation", "Code=\"AllocationFailed\" Message=\"Allocation failed.\"", true, "AllocationFailed", "azure", "", true},
		{"azure managed redis", "InsufficientCapacity: retry using a different size or region", true, "InsufficientCapacity", "azure", "", true},
		{"aws ec2 is classified but not retryable", "api error InsufficientInstanceCapacity: We currently do not have sufficient t3.large capacity", true, "InsufficientInstanceCapacity", "aws", "", false},
		{"gcp stockout is classified but not retryable", "ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS: The zone does not have enough resources", true, "ZONE_RESOURCE_POOL_EXHAUSTED", "gcp", "", false},
		{"a quota rejection is not capacity", "Error: creating Kubernetes Cluster: QuotaExceeded: Operation could not be completed as it results in exceeding approved Total Regional Cores quota", false, "", "", "", false},
		{"a validation error is not capacity", "Error: Invalid value for variable", false, "", "", "", false},
		{"lower-case prose is not a code", "insufficient capacity somewhere", false, "", "", "", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f, ok := ClassifyCapacityError(tt.text)
			if ok != tt.wantOK {
				t.Fatalf("ok = %v, want %v (finding %+v)", ok, tt.wantOK, f)
			}
			if f.Code != tt.wantCode || f.Cloud != tt.wantCloud || f.Address != tt.wantAddr || f.Retryable != tt.wantRetryable {
				t.Errorf("finding = %+v, want code %q cloud %q address %q retryable %v", f, tt.wantCode, tt.wantCloud, tt.wantAddr, tt.wantRetryable)
			}
		})
	}
}

// Every more specific code must be listed before a code that is a substring of it, or the specific
// one can never be reported.
func TestCapacityMarkersSpecificBeforeGeneral(t *testing.T) {
	for i, a := range capacityMarkers {
		for _, b := range capacityMarkers[i+1:] {
			if strings.Contains(b.Code, a.Code) {
				t.Errorf("%q is listed before %q, which contains it — %q can never match", a.Code, b.Code, b.Code)
			}
		}
	}
}

// The captured failures are ALSO orphan-likely (an accepted create that failed while polling), so the
// capacity error must keep the orphan error reachable — the runner records the address from it.
func TestApplyCapacityErrorMessageAndUnwrap(t *testing.T) {
	applyErr := errors.New(errRegionalAllocationFailed)
	of := ClassifyApplyError(applyErr, "")
	if of.Evidence != OrphanLikely {
		t.Fatalf("captured failure classified %s, want likely", of.Evidence)
	}
	cf, _ := ClassifyCapacityError(applyErr.Error())
	err := &ApplyCapacityError{Finding: cf, Attempts: 1, NotRetried: "this deploy applies a reviewed plan, and a retry would have to compute a new one",
		Err: &ApplyOrphanError{Err: applyErr, Finding: of}}

	msg := err.Error()
	want := "cloud capacity: the cloud region is out of capacity for this size; try another size, zone or region (azure RegionalAllocationFailed on " + capturedAddr + ")."
	if !strings.HasPrefix(msg, want) {
		t.Errorf("message does not open with the user's next step:\n got: %s\nwant prefix: %s", firstLine(msg), want)
	}
	if !strings.Contains(msg, "Not retried: this deploy applies a reviewed plan") {
		t.Errorf("message does not say why it was not retried: %s", firstLine(msg))
	}
	if !strings.Contains(msg, "polling after CreateOrUpdate") {
		t.Error("the provider's own error was dropped from the message")
	}
	var oe *ApplyOrphanError
	if !errors.As(err, &oe) || oe.Finding.Address != capturedAddr {
		t.Errorf("errors.As cannot reach the orphan finding through the capacity error: %+v", oe)
	}
}

func TestCapacityFailureOf(t *testing.T) {
	cf, _ := ClassifyCapacityError(errCapacityNotAvailable)
	typed := &ApplyCapacityError{Finding: cf, Attempts: 2, Err: errors.New(errCapacityNotAvailable)}

	if f, ok := CapacityFailureOf(fmt.Errorf("deploy: %w", typed)); !ok || f.Code != "CapacityNotAvailable" {
		t.Errorf("typed, wrapped: got %+v %v", f, ok)
	}
	// Across the container sandbox the error is only its text.
	if f, ok := CapacityFailureOf(errors.New(typed.Error())); !ok || f.Code != "CapacityNotAvailable" || f.Address != capturedAddr {
		t.Errorf("text form: got %+v %v", f, ok)
	}
	// A message that merely CONTAINS a capacity code is not a capacity failure: the provisioner did
	// not decide it was one (e.g. a retry that then failed for another reason).
	if f, ok := CapacityFailureOf(errors.New("tofu apply failed: " + errRegionalAllocationFailed)); ok {
		t.Errorf("an undecided message was read as a capacity failure: %+v", f)
	}
	if _, ok := CapacityFailureOf(nil); ok {
		t.Error("nil is a capacity failure")
	}
}

// fakeDeploy returns the scripted results in order and counts calls.
type fakeDeploy struct {
	results []fakeResult
	calls   int
}

type fakeResult struct {
	res *PlanResult
	err error
}

func (f *fakeDeploy) run(context.Context, DeployParams) (*PlanResult, error) {
	r := f.results[f.calls]
	f.calls++
	return r.res, r.err
}

// capacityErr builds the error RunDeployV2 returns for a captured capacity failure.
func capacityErr(text string, receipt *verify.SignedReceipt) error {
	cf, _ := ClassifyCapacityError(text)
	applyErr := errors.New(text)
	return &ApplyCapacityError{Finding: cf, Attempts: 1, Receipt: receipt,
		Err: &ApplyOrphanError{Err: applyErr, Finding: ClassifyApplyError(applyErr, "")}}
}

// testPolicy records its waits instead of sleeping.
func testPolicy(waits *[]time.Duration, sleepErr error) capacityRetryPolicy {
	return capacityRetryPolicy{Backoff: 2 * time.Minute, Sleep: func(_ context.Context, d time.Duration) error {
		*waits = append(*waits, d)
		return sleepErr
	}}
}

func TestCapacityRetry(t *testing.T) {
	firstReceipt := &verify.SignedReceipt{Algorithm: "none"}
	retryOK := &PlanResult{ClusterName: "c"}
	otherErr := errors.New("tofu apply failed: exit status 1\n\nError: Invalid value for variable")
	azure := DeployParams{Provider: "azure"}

	tests := []struct {
		name         string
		params       DeployParams
		results      []fakeResult
		sleepErr     error
		wantCalls    int
		wantWaits    int
		wantErr      bool
		wantCapacity bool
		wantAttempts int
		wantLeft     bool
		wantNotRetry string
		wantBanner   bool
	}{
		{name: "capacity, then the retry succeeds", params: azure,
			results:   []fakeResult{{nil, capacityErr(errRegionalAllocationFailed, firstReceipt)}, {retryOK, nil}},
			wantCalls: 2, wantWaits: 1},
		{name: "capacity twice", params: azure,
			results:   []fakeResult{{nil, capacityErr(errRegionalAllocationFailed, nil)}, {nil, capacityErr(errCapacityNotAvailable, nil)}},
			wantCalls: 2, wantWaits: 1, wantErr: true, wantCapacity: true, wantAttempts: 2, wantBanner: true},
		{name: "the retry finds the failed server left behind", params: azure,
			results: []fakeResult{{nil, capacityErr(errRegionalAllocationFailed, nil)},
				{nil, &ApplyOrphanError{Err: errors.New(errAlreadyExists), Finding: ClassifyApplyError(errors.New(errAlreadyExists), "")}}},
			wantCalls: 2, wantWaits: 1, wantErr: true, wantCapacity: true, wantAttempts: 2, wantLeft: true, wantBanner: true},
		{name: "the retry fails for another reason", params: azure,
			results:   []fakeResult{{nil, capacityErr(errRegionalAllocationFailed, nil)}, {nil, otherErr}},
			wantCalls: 2, wantWaits: 1, wantErr: true},
		{name: "a reviewed plan is never re-planned", params: DeployParams{Provider: "azure", PlanFile: "/w/tofu.plan"},
			results:   []fakeResult{{nil, capacityErr(errRegionalAllocationFailed, nil)}},
			wantCalls: 1, wantErr: true, wantCapacity: true, wantAttempts: 1, wantNotRetry: "reviewed plan", wantBanner: true},
		{name: "a code whose retry is unverified is not retried", params: DeployParams{Provider: "aws"},
			results:   []fakeResult{{nil, capacityErr("api error InsufficientInstanceCapacity: no t3.large", nil)}},
			wantCalls: 1, wantErr: true, wantCapacity: true, wantAttempts: 1, wantNotRetry: "not known to be safe", wantBanner: true},
		{name: "an azure code on another provider's deploy is not retried", params: DeployParams{Provider: "aws"},
			results:   []fakeResult{{nil, capacityErr(errRegionalAllocationFailed, nil)}},
			wantCalls: 1, wantErr: true, wantCapacity: true, wantAttempts: 1, wantNotRetry: "not known to be safe", wantBanner: true},
		{name: "cancelled during the back-off", params: azure, sleepErr: context.Canceled,
			results:   []fakeResult{{nil, capacityErr(errRegionalAllocationFailed, nil)}},
			wantCalls: 1, wantWaits: 1, wantErr: true, wantCapacity: true, wantAttempts: 1, wantNotRetry: "during the back-off", wantBanner: true},
		{name: "an ordinary failure is not touched", params: azure,
			results:   []fakeResult{{nil, otherErr}},
			wantCalls: 1, wantErr: true},
		{name: "success is not touched", params: azure,
			results:   []fakeResult{{retryOK, nil}},
			wantCalls: 1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var waits []time.Duration
			var stdout, stderr bytes.Buffer
			tt.params.Stdout, tt.params.Stderr = &stdout, &stderr
			fd := &fakeDeploy{results: tt.results}
			res, err := testPolicy(&waits, tt.sleepErr).run(context.Background(), tt.params, fd.run)

			if fd.calls != tt.wantCalls {
				t.Errorf("deploy ran %d time(s), want %d", fd.calls, tt.wantCalls)
			}
			if len(waits) != tt.wantWaits {
				t.Errorf("waited %d time(s), want %d", len(waits), tt.wantWaits)
			}
			for _, w := range waits {
				if w != 2*time.Minute {
					t.Errorf("waited %s, want the policy's back-off", w)
				}
			}
			if (err != nil) != tt.wantErr {
				t.Fatalf("err = %v, want error %v", err, tt.wantErr)
			}
			if got := strings.Count(stderr.String(), CapacityVerdictBanner); got != map[bool]int{true: 1}[tt.wantBanner] {
				t.Errorf("verdict banner printed %d time(s), want banner=%v; stderr:\n%s", got, tt.wantBanner, stderr.String())
			}
			_, isCapacity := CapacityFailureOf(err)
			if isCapacity != tt.wantCapacity {
				t.Fatalf("capacity failure = %v, want %v: %v", isCapacity, tt.wantCapacity, err)
			}
			if err == nil {
				return
			}
			var ce *ApplyCapacityError
			if !errors.As(err, &ce) {
				if !strings.Contains(err.Error(), "retried once") && tt.wantCalls == 2 {
					t.Errorf("a failed retry does not say a retry happened: %v", err)
				}
				return
			}
			if ce.Attempts != tt.wantAttempts || ce.LeftBehind != tt.wantLeft {
				t.Errorf("attempts %d left-behind %v, want %d %v", ce.Attempts, ce.LeftBehind, tt.wantAttempts, tt.wantLeft)
			}
			if !strings.Contains(ce.NotRetried, tt.wantNotRetry) {
				t.Errorf("not-retried reason %q, want it to mention %q", ce.NotRetried, tt.wantNotRetry)
			}
			if tt.wantLeft {
				var oe *ApplyOrphanError
				if !errors.As(err, &oe) || oe.Finding.Evidence != OrphanCertain || oe.Finding.CloudID == "" {
					t.Errorf("the left-behind outcome lost the importable orphan finding: %+v", oe)
				}
				if !strings.Contains(err.Error(), "must be imported or removed") {
					t.Errorf("the message does not say the leftover must be reconciled: %s", firstLine(err.Error()))
				}
			}
			_ = res
		})
	}
}

// A retry that succeeds carries the first attempt's receipt: that plan changed the cloud too.
func TestCapacityRetryKeepsTheFirstReceipt(t *testing.T) {
	firstReceipt := &verify.SignedReceipt{Algorithm: "ed25519", KeyID: "k1"}
	var waits []time.Duration
	var out bytes.Buffer
	fd := &fakeDeploy{results: []fakeResult{
		{nil, capacityErr(errRegionalAllocationFailed, firstReceipt)},
		{&PlanResult{ClusterName: "c"}, nil},
	}}
	res, err := testPolicy(&waits, nil).run(context.Background(), DeployParams{Provider: "azure", Stdout: &out, Stderr: &out}, fd.run)
	if err != nil {
		t.Fatalf("retry that succeeded returned %v", err)
	}
	if len(res.CapacityRetries) != 1 {
		t.Fatalf("CapacityRetries = %+v, want one", res.CapacityRetries)
	}
	got := res.CapacityRetries[0]
	if got.Code != "RegionalAllocationFailed" || got.Address != capturedAddr || got.VerifyReceipt != firstReceipt {
		t.Errorf("recorded retry = %+v, want the first attempt's code, address and receipt", got)
	}
}

func firstLine(s string) string {
	line, _, _ := strings.Cut(s, "\n")
	return line
}
