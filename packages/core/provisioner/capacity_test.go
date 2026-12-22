// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"reflect"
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
	return capacityRetryPolicy{Backoff: 2 * time.Minute, LongBackoffs: []time.Duration{5 * time.Minute, 10 * time.Minute}, Sleep: func(_ context.Context, d time.Duration) error {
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

// The two apply errors CAPTURED from the Azure full-bar nightly run 50366981533 (#9259), verbatim
// except that the subscription id is zeroed. Attempt 1 failed on TWO resources: AKS refused the new
// cluster synchronously (400, AKSCapacityHeavyUsage) and the Flexible Server's poll failed with
// CapacityNotAvailable. The retry failed on the AKS refusal alone — and, before AKSCapacityHeavyUsage
// was a marker, was reported as "the retry failed for a different reason".
const (
	capturedAKSAddr = "module.aks[0].azurerm_kubernetes_cluster.this"

	errAKSCapacityHeavyUsage = "exit status 1\n\n" + aksCapacityHeavyUsageBlock

	errAKSAndFlexibleServerCapacity = "exit status 1\n\n" + aksCapacityHeavyUsageBlock + "\n" + flexibleServerCapacityNotAvailableBlock

	aksCapacityHeavyUsageBlock = "Error: creating Kubernetes Cluster (Subscription: \"00000000-0000-0000-0000-000000000000\"\nResource Group Name: \"rg-alethia-nl-50366981533-1\"\nKubernetes Cluster Name: \"aks-sec-50366981533-1-alethia-nl\"): performing CreateOrUpdate: unexpected status 400 (400 Bad Request) with response: {\n  \"code\": \"AKSCapacityHeavyUsage\",\n  \"details\": null,\n  \"message\": \"Creating a new cluster is unavailable at this time in region swedencentral. To create a new cluster, we recommend using an alternate region. For a list of all the Azure regions, visit https://aka.ms/aks/regions. For more details on this error, visit https://aka.ms/akscapacityheavyusage.\",\n  \"subcode\": \"\"\n }\n\n  with module.aks[0].azurerm_kubernetes_cluster.this,\n  on modules/aks/main.tf line 38, in resource \"azurerm_kubernetes_cluster\" \"this\":\n  38: resource \"azurerm_kubernetes_cluster\" \"this\" {\n\n"

	flexibleServerCapacityNotAvailableBlock = "Error: creating Flexible Server (Subscription: \"00000000-0000-0000-0000-000000000000\"\nResource Group Name: \"rg-alethia-nl-50366981533-1\"\nFlexible Server Name: \"alethia-nl-50366981533-1-db\"): polling after CreateOrUpdate: polling failed: the Azure API returned the following error:\n\nStatus: \"CapacityNotAvailable\"\nCode: \"\"\nMessage: \"Capacity is not available in this region/zone. Please retry after some time.\"\nActivity Id: \"\"\n\n---\n\nAPI Response:\n\n----[start]----\n{\"name\":\"11012d1f-3ab4-4337-911d-0790fab7f83a\",\"status\":\"Failed\",\"startTime\":\"2026-12-18T19:16:13.62Z\",\"error\":{\"code\":\"CapacityNotAvailable\",\"message\":\"Capacity is not available in this region/zone. Please retry after some time.\"}}\n-----[end]-----\n\n\n  with module.azure_db[0].azurerm_postgresql_flexible_server.this[0],\n  on modules/azure-db/main.tf line 69, in resource \"azurerm_postgresql_flexible_server\" \"this\":\n  69: resource \"azurerm_postgresql_flexible_server\" \"this\" {\n\n"
)

func TestClassifyCapacityErrorAKSCapacityHeavyUsage(t *testing.T) {
	tests := []struct {
		name     string
		text     string
		wantCode string
		wantAddr string
	}{
		{"the retry: AKS alone", errAKSCapacityHeavyUsage, "AKSCapacityHeavyUsage", capturedAKSAddr},
		{"the first attempt: AKS and the Flexible Server", errAKSAndFlexibleServerCapacity, "AKSCapacityHeavyUsage", capturedAKSAddr},
		{"the Flexible Server's polling shape alone", "exit status 1\n\n" + flexibleServerCapacityNotAvailableBlock, "CapacityNotAvailable", capturedAddr},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f, ok := ClassifyCapacityError(tt.text)
			if !ok {
				t.Fatal("a captured capacity failure was not classified as capacity")
			}
			if f.Code != tt.wantCode || f.Cloud != "azure" || f.Address != tt.wantAddr || !f.Retryable {
				t.Errorf("finding = %+v, want azure %s on %s, retryable", f, tt.wantCode, tt.wantAddr)
			}
		})
	}
}

// The address is the resource whose error carries the code, not the first resource tofu printed.
// Before this, attempt 1 of run 50366981533 read "azure CapacityNotAvailable on module.aks[0]…" — the
// Flexible Server's code pinned on the cluster.
func TestCapacityAndOrphanAddressFollowTheirOwnError(t *testing.T) {
	// A non-capacity error printed first, then the Flexible Server's capacity failure.
	text := "exit status 1\n\nError: creating Kubernetes Cluster: QuotaExceeded: cores\n\n  with " + capturedAKSAddr + ",\n  on modules/aks/main.tf line 38\n\n\n" + flexibleServerCapacityNotAvailableBlock
	f, ok := ClassifyCapacityError(text)
	if !ok || f.Code != "CapacityNotAvailable" || f.Address != capturedAddr {
		t.Errorf("finding = %+v %v, want CapacityNotAvailable on %s", f, ok, capturedAddr)
	}

	// The captured attempt 1: AKS refused synchronously (nothing created), the Flexible Server was
	// accepted and failed while polling — the orphan risk is the server's, not the cluster's.
	of := ClassifyApplyError(errors.New(errAKSAndFlexibleServerCapacity), "")
	if of.Evidence != OrphanLikely || of.Address != capturedAddr {
		t.Errorf("orphan finding = %+v, want likely on %s", of, capturedAddr)
	}
	if !strings.Contains(of.Reason, capturedAddr) || strings.Contains(of.Reason, capturedAKSAddr) {
		t.Errorf("orphan reason names the wrong resource: %s", of.Reason)
	}

	// The retry: a synchronous 400 created nothing, so nothing can be orphaned.
	if of := ClassifyApplyError(errors.New(errAKSCapacityHeavyUsage), ""); of.Orphaned() {
		t.Errorf("a synchronous AKS refusal was flagged as an orphan risk: %+v", of)
	}
}

// Run 50366981533 end to end: capacity on both resources, retried once, then AKS alone. That is a
// cloud-capacity failure after two attempts — the T2 test's CLOUD CAPACITY, not a product regression.
func TestCapacityRetryAKSCapacityHeavyUsageIsCapacityTwice(t *testing.T) {
	var waits []time.Duration
	var stdout, stderr bytes.Buffer
	fd := &fakeDeploy{results: []fakeResult{
		{nil, capacityErr(errAKSAndFlexibleServerCapacity, nil)},
		{nil, capacityErr(errAKSCapacityHeavyUsage, nil)},
		{nil, capacityErr(errAKSCapacityHeavyUsage, nil)},
		{nil, capacityErr(errAKSCapacityHeavyUsage, nil)},
	}}
	_, err := testPolicy(&waits, nil).run(context.Background(), DeployParams{Provider: "azure", Stdout: &stdout, Stderr: &stderr}, fd.run)
	// AKS refuses before creating anything, so the policy's longer schedule applies: 2, 5, 10 minutes.
	if fd.calls != 4 {
		t.Fatalf("deploy ran %d time(s), want 4", fd.calls)
	}
	if !reflect.DeepEqual(waits, []time.Duration{2 * time.Minute, 5 * time.Minute, 10 * time.Minute}) {
		t.Errorf("waits = %v, want 2m, 5m, 10m", waits)
	}
	f, ok := CapacityFailureOf(err)
	if !ok {
		t.Fatalf("the failed retry is not a capacity failure: %v", err)
	}
	if f.Code != "AKSCapacityHeavyUsage" || f.Address != capturedAKSAddr {
		t.Errorf("finding = %+v, want AKSCapacityHeavyUsage on %s", f, capturedAKSAddr)
	}
	if strings.Contains(err.Error(), "failed for a different reason") {
		t.Errorf("a capacity retry was reported as a different failure: %s", firstLine(err.Error()))
	}
	// Across the container sandbox the runner sees only the text.
	if _, ok := CapacityFailureOf(errors.New(err.Error())); !ok {
		t.Errorf("the text form is not a capacity failure: %s", firstLine(err.Error()))
	}
	want := CapacityVerdictBanner + " " + capacityHint + " (azure AKSCapacityHeavyUsage on " + capturedAKSAddr + ") (attempts: 4)"
	if !strings.Contains(stderr.String(), want) {
		t.Errorf("verdict banner missing; want %q in:\n%s", want, stderr.String())
	}
}

// TestCapacityRetryAKSSucceedsOnALaterRetry pins that every refused attempt is recorded when a later
// retry succeeds, and that a deadline too close for the next wait stops the schedule.
func TestCapacityRetryAKSSucceedsOnALaterRetry(t *testing.T) {
	var waits []time.Duration
	var stdout, stderr bytes.Buffer
	r1, r2 := &verify.SignedReceipt{Algorithm: "none", Signature: "1"}, &verify.SignedReceipt{Algorithm: "none", Signature: "2"}
	fd := &fakeDeploy{results: []fakeResult{
		{nil, capacityErr(errAKSCapacityHeavyUsage, r1)},
		{nil, capacityErr(errAKSCapacityHeavyUsage, r2)},
		{&PlanResult{ClusterName: "c"}, nil},
	}}
	res, err := testPolicy(&waits, nil).run(context.Background(), DeployParams{Provider: "azure", Stdout: &stdout, Stderr: &stderr}, fd.run)
	if err != nil || fd.calls != 3 || len(waits) != 2 {
		t.Fatalf("err=%v calls=%d waits=%v", err, fd.calls, waits)
	}
	if len(res.CapacityRetries) != 2 || res.CapacityRetries[0].VerifyReceipt != r1 || res.CapacityRetries[1].VerifyReceipt != r2 {
		t.Errorf("capacity retries = %+v, want both refused attempts with their receipts", res.CapacityRetries)
	}

	// A job whose deadline leaves no room is not retried at all.
	waits = nil
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	fd = &fakeDeploy{results: []fakeResult{{nil, capacityErr(errAKSCapacityHeavyUsage, nil)}}}
	_, err = testPolicy(&waits, nil).run(ctx, DeployParams{Provider: "azure", Stdout: &stdout, Stderr: &stderr}, fd.run)
	var ce *ApplyCapacityError
	if !errors.As(err, &ce) || fd.calls != 1 || len(waits) != 0 || !strings.Contains(ce.NotRetried, "deadline") {
		t.Errorf("near the deadline: calls=%d waits=%v err=%v", fd.calls, waits, err)
	}
}

// TestCapacityRetryFromEnv pins the schedule setting: unset keeps the default, one entry means one
// retry, and an unusable value falls back to the default with a warning.
func TestCapacityRetryFromEnv(t *testing.T) {
	env := func(v string) func(string) string {
		return func(k string) string {
			if k == CapacityRetryScheduleEnv {
				return v
			}
			return ""
		}
	}
	if p, note := capacityRetryFromEnv(env("")); p.Backoff != defaultCapacityRetry.Backoff || !reflect.DeepEqual(p.LongBackoffs, defaultCapacityRetry.LongBackoffs) || note != "" {
		t.Errorf("unset: %+v %q", p, note)
	}
	if p, note := capacityRetryFromEnv(env("2m")); p.Backoff != 2*time.Minute || len(p.LongBackoffs) != 0 || note != "" || p.Sleep == nil {
		t.Errorf("one entry: %+v %q", p, note)
	}
	if p, _ := capacityRetryFromEnv(env(" 1m, 3m ")); p.Backoff != time.Minute || !reflect.DeepEqual(p.LongBackoffs, []time.Duration{3 * time.Minute}) {
		t.Errorf("two entries: %+v", p)
	}
	for _, bad := range []string{"soon", "2m,-1m", "0s"} {
		if p, note := capacityRetryFromEnv(env(bad)); p.Backoff != defaultCapacityRetry.Backoff || !strings.Contains(note, CapacityRetryScheduleEnv) {
			t.Errorf("%q: %+v %q", bad, p, note)
		}
	}
	if got := CapacityRetryWaits(env("2m")); !reflect.DeepEqual(got, []time.Duration{2 * time.Minute}) {
		t.Errorf("CapacityRetryWaits(2m) = %v", got)
	}
}

// TestRunDeployWithCapacityRetryReadsTheSchedule pins that the deploy entry point reads the schedule
// and says so when the value is unusable.
func TestRunDeployWithCapacityRetryReadsTheSchedule(t *testing.T) {
	var stderr bytes.Buffer
	fd := &fakeDeploy{results: []fakeResult{{&PlanResult{ClusterName: "c"}, nil}}}
	getenv := func(k string) string {
		if k == CapacityRetryScheduleEnv {
			return "soon"
		}
		return ""
	}
	res, err := runDeployWithCapacityRetry(context.Background(), DeployParams{Provider: "azure", Stderr: &stderr}, getenv, fd.run)
	if err != nil || res == nil || fd.calls != 1 {
		t.Fatalf("res=%v err=%v calls=%d", res, err, fd.calls)
	}
	if !strings.Contains(stderr.String(), CapacityRetryScheduleEnv) {
		t.Errorf("an unusable schedule must be named in the log: %q", stderr.String())
	}
}
