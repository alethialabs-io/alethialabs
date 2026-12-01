// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Unit tests for the PRE-SPEND capacity preflight — no cloud, no token, no CLI.
//
// The axis these vary is THE ANSWER THE CLOUD GAVE, not whether a credential was present.
// That distinction is the point: the failure this guard exists to stop had every credential
// wired and every flag set, and died anyway because nobody asked the one question whose
// answer was free. A test that varied the credential would have passed against the bug.
package e2e

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

// The real nbg1 answer, read from the live API on 2026-08-25. cx33 is absent; it is the type
// two paid applies asked for.
var nbg1Available = []string{"cax11", "cax21", "cax31", "cx23", "cpx22", "cpx32"}

func TestDecideTypeAvailability(t *testing.T) {
	tests := []struct {
		name      string
		want      string
		location  string
		available []string
		probeErr  error
		verdict   preflightVerdict
		mustSay   []string
	}{
		{
			// THE REGRESSION. Two hetzner runs died five minutes into a paid apply on this
			// exact pair, and the answer was one GET away.
			name: "cx33 in nbg1 is refused before any spend", want: "cx33", location: "nbg1",
			available: nbg1Available, verdict: preflightRefuse,
			mustSay: []string{"cx33", "NOT available", "nbg1", "cpx32"},
		},
		{
			name: "the replacement is allowed through", want: "cpx32", location: "nbg1",
			available: nbg1Available, verdict: preflightProceed,
			mustSay: []string{"cpx32", "available", "nbg1"},
		},
		{
			// fsn1 really answers with an empty list. An ANSWER of "nothing" must refuse —
			// it is the first region an operator retries in, and it can fill no order at all.
			name: "an EMPTY availability list is an answer, and refuses", want: "cpx32", location: "fsn1",
			available: []string{}, verdict: preflightRefuse,
			mustSay: []string{"NOTHING", "fsn1"},
		},
		{
			// ...and the nil case must NOT refuse. Collapsing these two is the bug class.
			name: "a NIL list is the absence of an answer, and is unknown", want: "cpx32", location: "fsn1",
			available: nil, verdict: preflightUnknown,
			mustSay: []string{"UNVERIFIED", "NOT checked"},
		},
		{
			name: "a probe error never reds the run", want: "cpx32", location: "nbg1",
			available: nbg1Available, probeErr: errors.New("dial tcp: i/o timeout"),
			verdict: preflightUnknown,
			mustSay: []string{"UNVERIFIED", "i/o timeout"},
		},
		{
			name: "nothing to check is not a clean check", want: "  ", location: "nbg1",
			available: nbg1Available, verdict: preflightUnknown,
			mustSay: []string{"nothing was checked"},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := decideTypeAvailability("probe", tc.want, tc.location, tc.available, tc.probeErr)
			if got.Verdict != tc.verdict {
				t.Errorf("verdict = %q, want %q\ndetail: %s", got.Verdict, tc.verdict, got.Detail)
			}
			// EVERY branch must say something. A check whose success is silent cannot be
			// told apart from a check that never ran, which is the defect this file guards.
			if strings.TrimSpace(got.Detail) == "" {
				t.Error("Detail is empty — a verdict with no sentence is indistinguishable from no verdict")
			}
			if got.Probe == "" {
				t.Error("Probe is empty — a reader cannot repeat the question by hand")
			}
			for _, want := range tc.mustSay {
				if !strings.Contains(got.Detail, want) {
					t.Errorf("detail does not mention %q\ngot: %s", want, got.Detail)
				}
			}
		})
	}
}

// TestDecideTypeAvailabilityVerdictsAreDistinct is the vacuity guard: the table above would
// also "pass" if every branch returned the same verdict under three different names.
func TestDecideTypeAvailabilityVerdictsAreDistinct(t *testing.T) {
	seen := map[preflightVerdict]bool{
		decideTypeAvailability("p", "cpx32", "nbg1", nbg1Available, nil).Verdict:     true,
		decideTypeAvailability("p", "cx33", "nbg1", nbg1Available, nil).Verdict:      true,
		decideTypeAvailability("p", "cx33", "nbg1", nil, errors.New("boom")).Verdict: true,
	}
	if len(seen) != 3 {
		t.Fatalf("the three verdicts collapse into %d distinct value(s): %v", len(seen), seen)
	}
}

// TestHcloudAvailableTypeNames pins the location join and, above all, the LISTED-vs-AVAILABLE
// distinction — the thing that made this trap invisible. cx33 is listed for nbg1 and available
// in no location, so a join that read "listed" would have waved through the exact apply that
// failed. The fixture is the `GET /v1/server_types` shape Hetzner serves since it removed
// `/v1/datacenters` on 2026-10-01.
func TestHcloudAvailableTypeNames(t *testing.T) {
	types := []hcloudServerType{
		mkType(114, "cx23", mkLoc("nbg1", true), mkLoc("fsn1", false)),
		mkType(115, "cx33", mkLoc("nbg1", false), mkLoc("fsn1", false)),
		mkType(109, "cpx22", mkLoc("nbg1", true)),
		mkType(110, "cpx32", mkLoc("nbg1", true)),
	}

	t.Run("reads available, never merely listed", func(t *testing.T) {
		got := hcloudAvailableTypeNames(types, "nbg1")
		if contains(got, "cx33") {
			t.Errorf("cx33 is listed for nbg1 with available=false; the join must not return it: %v", got)
		}
		if !contains(got, "cpx32") {
			t.Errorf("cpx32 is available in nbg1 and is missing: %v", got)
		}
	})

	t.Run("a datacenter-shaped name is reduced to its location", func(t *testing.T) {
		if got := hcloudAvailableTypeNames(types, "nbg1-dc3"); !contains(got, "cpx32") {
			t.Errorf("a datacenter-shaped location must match its location: %v", got)
		}
	})

	t.Run("a matched but empty location returns non-nil, so it REFUSES", func(t *testing.T) {
		got := hcloudAvailableTypeNames(types, "fsn1")
		if got == nil {
			t.Fatal("fsn1 matched and is genuinely empty — returning nil would report UNKNOWN and let the run spend")
		}
		if len(got) != 0 {
			t.Fatalf("want an empty answer, got %v", got)
		}
		if v := decideTypeAvailability("p", "cpx32", "fsn1", got, nil).Verdict; v != preflightRefuse {
			t.Errorf("an empty fsn1 must REFUSE, got %q", v)
		}
	})

	t.Run("an unmatched location returns nil, so it is UNKNOWN", func(t *testing.T) {
		got := hcloudAvailableTypeNames(types, "nowhere1")
		if got != nil {
			t.Fatalf("a location we did not find must be nil (unknown), not empty (refuse): %v", got)
		}
		if v := decideTypeAvailability("p", "cpx32", "nowhere1", got, nil).Verdict; v != preflightUnknown {
			t.Errorf("an unmatched location must be UNKNOWN, got %q", v)
		}
	})

	t.Run("a type with no name is dropped rather than invented", func(t *testing.T) {
		got := hcloudAvailableTypeNames(
			[]hcloudServerType{mkType(114, "cx23", mkLoc("x", true)), mkType(999, "", mkLoc("x", true))}, "x")
		if len(got) != 1 || got[0] != "cx23" {
			t.Errorf("a nameless server type must be dropped: %v", got)
		}
	})
}

// TestHcloudServerTypeDecodesTheLiveShape decodes a body captured from the real API on
// 2026-10-03, so a renamed field fails here rather than as a silent UNKNOWN on a paid run.
func TestHcloudServerTypeDecodesTheLiveShape(t *testing.T) {
	const body = `{"server_types":[{"id":109,"name":"cpx22","locations":[{"id":1,"name":"fsn1","recommended":false,"available":true,"deprecation":null}]}],"meta":{"pagination":{"next_page":null}}}`
	var resp struct {
		ServerTypes []hcloudServerType `json:"server_types"`
	}
	if err := json.Unmarshal([]byte(body), &resp); err != nil {
		t.Fatal(err)
	}
	if got := hcloudAvailableTypeNames(resp.ServerTypes, "fsn1"); len(got) != 1 || got[0] != "cpx22" {
		t.Fatalf("the live server_types shape must yield cpx22 available in fsn1, got %v", got)
	}
}

func TestRenderOffer(t *testing.T) {
	if got := renderOffer(nil); !strings.Contains(got, "NOTHING") {
		t.Errorf("an empty offer must read as the finding it is, got %q", got)
	}
	if got := renderOffer([]string{"b", "a"}); got != "a, b" {
		t.Errorf("offers must be sorted for a stable message, got %q", got)
	}
	many := make([]string, preflightOfferSample+5)
	for i := range many {
		many[i] = string(rune('a'+i%26)) + string(rune('0'+i/26))
	}
	got := renderOffer(many)
	if !strings.Contains(got, "+5 more") {
		t.Errorf("a long offer list must be bounded and say how much was elided, got %q", got)
	}
}

func TestSnapshotInstanceType(t *testing.T) {
	tests := []struct {
		name string
		snap map[string]any
		want string
	}{
		{"pinned", map[string]any{"cluster": map[string]any{"instance_types": []any{"cpx32", "cpx22"}}}, "cpx32"},
		{"trimmed", map[string]any{"cluster": map[string]any{"instance_types": []any{"  cpx32 "}}}, "cpx32"},
		{"no cluster block", map[string]any{}, ""},
		{"empty list", map[string]any{"cluster": map[string]any{"instance_types": []any{}}}, ""},
		{"not a string", map[string]any{"cluster": map[string]any{"instance_types": []any{7}}}, ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := snapshotInstanceType(tc.snap); got != tc.want {
				t.Errorf("snapshotInstanceType = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestCapacityPreflightUnpinnedTypeSaysSo pins the honest no-op: a floor run pins no
// instance_types, and the guard must say the default was NOT checked rather than pass silently.
func TestCapacityPreflightUnpinnedTypeSaysSo(t *testing.T) {
	fatal, msg := t2RequireCapacityPreflight(context.Background(), "hetzner", "nbg1", map[string]any{})
	if fatal {
		t.Error("an unpinned instance type must never be fatal — the floor does not pin one")
	}
	if !strings.Contains(msg, "NOT checked") {
		t.Errorf("the message must record that nothing was checked, got %q", msg)
	}
}

// TestCapacityPreflightForUnknownProviderIsUnknown — a cloud with no probe has not been
// checked, and must never read as if it had.
func TestCapacityPreflightForUnknownProviderIsUnknown(t *testing.T) {
	got := capacityPreflightFor(context.Background(), "nosuchcloud", "somewhere", "big.type")
	if got.Verdict != preflightUnknown {
		t.Errorf("verdict = %q, want %q", got.Verdict, preflightUnknown)
	}
	if !strings.Contains(got.Detail, "UNVERIFIED") {
		t.Errorf("detail must say the run is unverified, got %q", got.Detail)
	}
}

// TestGCPRegionShapedLocationIsUnknown — machine-type availability is zonal. Handing a region
// would list nothing and REFUSE a run that is perfectly fine, so the shape is checked first.
func TestGCPRegionShapedLocationIsUnknown(t *testing.T) {
	got := gcpCapacityPreflight(context.Background(), "europe-west3", "e2-standard-4")
	if got.Verdict != preflightUnknown {
		t.Errorf("a region-shaped location must be UNKNOWN, not %q (%s)", got.Verdict, got.Detail)
	}
}

// mkType builds one `GET /v1/server_types` entry with its per-location availability.
func mkType(id int64, name string, locs ...hcloudServerTypeLocale) hcloudServerType {
	return hcloudServerType{ID: id, Name: name, Locations: locs}
}

// mkLoc builds one entry of a server type's `locations` list.
func mkLoc(name string, available bool) hcloudServerTypeLocale {
	return hcloudServerTypeLocale{Name: name, Available: available}
}

// ── The fail-open paths, exercised without a cloud ───────────────────────────────────────────
//
// These are the branches that decide whether a broken probe reds the nightly. They are the
// most important ones to pin and the easiest to leave untested, because they look like plumbing.

func TestHcloudGetJSONRefusesAnEmptyToken(t *testing.T) {
	// No network is reached: an empty token is refused before the request is built, which is
	// what keeps a credential-less local run from hanging on a DNS lookup.
	var out struct{}
	err := hcloudGetJSON(context.Background(), "  ", "server_types", &out)
	if err == nil {
		t.Fatal("an empty HCLOUD_TOKEN must be an error, not an empty answer")
	}
	if !strings.Contains(err.Error(), "HCLOUD_TOKEN") {
		t.Errorf("the error must name what is missing, got %q", err)
	}
	// And it must arrive at the decision as UNKNOWN — never as a refusal.
	if v := decideTypeAvailability("p", "cpx32", "nbg1", nil, err).Verdict; v != preflightUnknown {
		t.Errorf("a missing token must be UNKNOWN, got %q", v)
	}
}

func TestHcloudAllServerTypesRefusesAnEmptyToken(t *testing.T) {
	if _, err := hcloudAllServerTypes(context.Background(), ""); err == nil {
		t.Fatal("want an error with no token")
	}
}

func TestHetznerCapacityPreflightWithoutATokenIsUnknown(t *testing.T) {
	t.Setenv("HCLOUD_TOKEN", "")
	got := hetznerCapacityPreflight(context.Background(), "nbg1", "cpx32")
	if got.Verdict != preflightUnknown {
		t.Fatalf("verdict = %q, want UNKNOWN — a run with no token must not be REFUSED by the capacity gate (its credential gate is what refuses it, with a message that names the token)", got.Verdict)
	}
}

func TestPreflightCLIStrings(t *testing.T) {
	ctx := context.Background()

	t.Run("decodes a JSON array", func(t *testing.T) {
		got, err := preflightCLIStrings(ctx, "printf", `%s`, `["cpx22","cpx32"]`)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(got) != 2 || got[0] != "cpx22" {
			t.Fatalf("got %v", got)
		}
	})

	t.Run("an EMPTY array is an answer, not an error", func(t *testing.T) {
		got, err := preflightCLIStrings(ctx, "printf", `%s`, `[]`)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got == nil {
			t.Fatal("an empty array must decode to a non-nil empty slice, or the location would report UNKNOWN when the cloud said 'nothing'")
		}
		if v := decideTypeAvailability("p", "cpx32", "somewhere", got, nil).Verdict; v != preflightRefuse {
			t.Errorf("an empty answer must REFUSE, got %q", v)
		}
	})

	t.Run("JSON null is NOT an empty answer", func(t *testing.T) {
		if _, err := preflightCLIStrings(ctx, "printf", `%s`, `null`); err == nil {
			t.Fatal("null must be an error — it decodes into a nil slice, which downstream means UNKNOWN, and silently agreeing with that hides a broken query")
		}
	})

	t.Run("a non-JSON body is an error", func(t *testing.T) {
		if _, err := preflightCLIStrings(ctx, "printf", `%s`, `ERROR: not logged in`); err == nil {
			t.Fatal("an unparseable body must be an error, never an empty list")
		}
	})

	t.Run("a missing binary is an error, and the run proceeds UNVERIFIED", func(t *testing.T) {
		_, err := preflightCLIStrings(ctx, "definitely-not-a-real-cloud-cli-9f3a")
		if err == nil {
			t.Fatal("want an error for a missing CLI")
		}
		if v := decideTypeAvailability("p", "m5.large", "us-east-1", nil, err).Verdict; v != preflightUnknown {
			t.Errorf("a CLI that is not installed must be UNKNOWN, not REFUSE — it says nothing about capacity, got %q", v)
		}
	})
}

// TestManagedCloudProbesAreUnknownWithoutACLI pins the posture for all three managed clouds at
// once: with no authenticated CLI on the box, each must report UNKNOWN. A REFUSE here would red
// every local run for a reason that has nothing to do with the cloud.
func TestManagedCloudProbesAreUnknownWithoutACLI(t *testing.T) {
	// PATH is emptied so whichever cloud CLIs happen to be installed on the machine running
	// this test cannot change the outcome — the assertion is about the code, not the laptop.
	t.Setenv("PATH", "")
	for _, provider := range []string{"aws", "gcp", "azure"} {
		t.Run(provider, func(t *testing.T) {
			location := "us-east-1"
			if provider == "gcp" {
				location = "europe-west3-a"
			}
			got := capacityPreflightFor(context.Background(), provider, location, "some.type")
			if got.Verdict == preflightRefuse {
				t.Fatalf("an absent CLI must never REFUSE: %s", got.Detail)
			}
			if strings.TrimSpace(got.Detail) == "" {
				t.Error("Detail is empty")
			}
		})
	}
}

// TestDecideZoneAvailability pins the sibling decision for the per-ZONE probe. Same three verdicts
// and, critically, the same nil-vs-empty distinction: an empty list is the cloud answering "no zone
// here sells it" and is a REFUSAL, while a nil list is the probe having produced no answer and is
// not. A `len(zones) == 0` test would collapse the strongest evidence available into an
// unverified pass — the mistake that would make this check worthless on the case it exists for.
func TestDecideZoneAvailability(t *testing.T) {
	for _, tc := range []struct {
		name    string
		zones   []string
		err     error
		want    preflightVerdict
		mustSay string
	}{
		{
			name:    "offered in some zones proceeds and says how many",
			zones:   []string{"us-east-1a", "us-east-1c"},
			want:    preflightProceed,
			mustSay: "2 availability zone(s)",
		},
		{
			// THE POINT. Empty is an ANSWER: no zone in this region sells it.
			name:    "offered in no zone is a refusal, not an unknown",
			zones:   []string{},
			want:    preflightRefuse,
			mustSay: "NO availability zone",
		},
		{
			// ...and nil is the ABSENCE of an answer, which must never read as a refusal or a pass.
			name:    "a nil list is unknown, never a refusal",
			zones:   nil,
			want:    preflightUnknown,
			mustSay: "NOT checked",
		},
		{
			name:    "a probe error is unknown and carries the cause",
			zones:   nil,
			err:     errors.New("could not connect"),
			want:    preflightUnknown,
			mustSay: "could not connect",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := decideZoneAvailability("probe", "m5.large", "us-east-1", tc.zones, tc.err)
			if got.Verdict != tc.want {
				t.Errorf("verdict = %q, want %q (detail: %s)", got.Verdict, tc.want, got.Detail)
			}
			if !strings.Contains(got.Detail, tc.mustSay) {
				t.Errorf("detail must mention %q, got: %s", tc.mustSay, got.Detail)
			}
			if got.Detail == "" {
				t.Error("Detail is always non-empty — a check whose result says nothing cannot be told from one that never ran")
			}
		})
	}
}

// TestDecideZoneAvailabilityProceedDoesNotOverstate keeps the PROCEED honest. The run's own subnets
// are not resolved here, so "offered in some zone" is not "will work in the zone this cluster lands
// in" — and an EKS node group lands in specific subnets. The detail has to carry that gap, or a
// green preflight becomes a guarantee it cannot make.
func TestDecideZoneAvailabilityProceedDoesNotOverstate(t *testing.T) {
	got := decideZoneAvailability("probe", "m5.large", "us-east-1", []string{"us-east-1a"}, nil)
	if got.Verdict != preflightProceed {
		t.Fatalf("verdict = %q, want proceed", got.Verdict)
	}
	if !strings.Contains(got.Detail, "not that the zone this cluster lands in will") {
		t.Errorf("PROCEED must not read as a guarantee about the run's own zone, got: %s", got.Detail)
	}
}

// TestAlibabaCapacityPreflightIsANamedExclusion asserts alibaba is UNKNOWN with a message that says
// so by name. It routes through its own case rather than the unknown-provider default: an exclusion
// nobody named becomes a permanent one, and cloud parity is a hard rule in this repository.
func TestAlibabaCapacityPreflightIsANamedExclusion(t *testing.T) {
	got := capacityPreflightFor(context.Background(), "alibaba", "cn-hangzhou-b", "ecs.g6.large")
	if got.Verdict != preflightUnknown {
		t.Fatalf("verdict = %q, want unknown — an unprobed cloud must never read as checked", got.Verdict)
	}
	if !strings.Contains(got.Detail, "alibaba") {
		t.Errorf("the exclusion must name the cloud, got: %s", got.Detail)
	}
	if !strings.Contains(got.Detail, "UNVERIFIED") {
		t.Errorf("the exclusion must say the run was not verified, got: %s", got.Detail)
	}
}

// TestAWSCapacityPreflightUnpinnedTypeSaysSo covers the early return that keeps the aws probe from
// shelling out with an empty `Values=` filter — which AWS accepts and answers with every offering
// in the region, so the check would have "passed" against a question nobody asked. Reachable
// without a CLI because it returns before invoking one.
func TestAWSCapacityPreflightUnpinnedTypeSaysSo(t *testing.T) {
	got := awsCapacityPreflight(context.Background(), "us-east-1", "  ")
	if got.Verdict != preflightUnknown {
		t.Fatalf("verdict = %q, want unknown — nothing to check is not a clean check", got.Verdict)
	}
	if !strings.Contains(got.Detail, "no machine type was resolved") {
		t.Errorf("detail must say why nothing was checked, got: %s", got.Detail)
	}
}

// ── Azure SKU restrictions ───────────────────────────────────────────────────────────────────
//
// THE REGRESSION IS A FALSE REFUSAL, which is the direction that gets a guard switched off.
//
// The first version of the azure probe filtered on `length(restrictions)==0`. Measured against the
// live subscription on 2026-08-26, `Standard_D2s_v3` in westeurope carries
//
//	reasonCode: NotAvailableForSubscription, type: Zone, restrictionInfo.zones: ["1","3"]
//
// so that filter calls it unavailable — while azure/byo run 32895579252 provisioned with it and
// PASSED. The guard would have refused a run that succeeded. These cases pin the distinction that
// makes the difference: a restriction's TYPE, not its presence.

// The real payload, verbatim from `az vm list-skus`.
var azureZoneRestrictedSKU = azureSKU{
	Name: "Standard_D2s_v3",
	LocationInfo: []struct {
		Location string   `json:"location"`
		Zones    []string `json:"zones"`
	}{{Location: "westeurope", Zones: []string{"1", "2", "3"}}},
	Restrictions: []azureSKURestriction{{
		Type:       "Zone",
		ReasonCode: "NotAvailableForSubscription",
		Values:     []string{"westeurope"},
		RestrictionInfo: struct {
			Locations []string `json:"locations"`
			Zones     []string `json:"zones"`
		}{Locations: []string{"westeurope"}, Zones: []string{"1", "3"}},
	}},
}

func TestAzureSKUUsable(t *testing.T) {
	t.Run("THE REGRESSION: a ZONE restriction does not make a SKU unusable", func(t *testing.T) {
		ok, why, zones := azureSKUUsable(azureZoneRestrictedSKU, "westeurope")
		if !ok {
			t.Fatalf("Standard_D2s_v3 is deployable in westeurope — azure/byo 32895579252 proved it by passing. Refused with: %s", why)
		}
		if len(zones) != 2 {
			t.Errorf("the excluded zones must be reported so the caller can name them, got %v", zones)
		}
	})

	t.Run("a LOCATION restriction covering the region DOES", func(t *testing.T) {
		sku := azureSKU{Name: "Standard_X", Restrictions: []azureSKURestriction{{
			Type: "Location", ReasonCode: "NotAvailableForSubscription",
			RestrictionInfo: struct {
				Locations []string `json:"locations"`
				Zones     []string `json:"zones"`
			}{Locations: []string{"westeurope"}},
		}}}
		ok, why, _ := azureSKUUsable(sku, "westeurope")
		if ok {
			t.Fatal("a Location-scoped restriction on the target region leaves no zone that can take it")
		}
		if !strings.Contains(why, "LOCATION-scoped") {
			t.Errorf("the reason must say which scope refused it, got %q", why)
		}
	})

	t.Run("a LOCATION restriction on ANOTHER region does not", func(t *testing.T) {
		sku := azureSKU{Name: "Standard_X", Restrictions: []azureSKURestriction{{
			Type: "Location", ReasonCode: "NotAvailableForSubscription",
			RestrictionInfo: struct {
				Locations []string `json:"locations"`
				Zones     []string `json:"zones"`
			}{Locations: []string{"eastus"}},
		}}}
		if ok, why, _ := azureSKUUsable(sku, "westeurope"); !ok {
			t.Errorf("a restriction naming eastus says nothing about westeurope, got %q", why)
		}
	})

	t.Run("region matching is case-insensitive", func(t *testing.T) {
		sku := azureSKU{Name: "Standard_X", Restrictions: []azureSKURestriction{{
			Type: "Location", ReasonCode: "NotAvailableForSubscription",
			RestrictionInfo: struct {
				Locations []string `json:"locations"`
				Zones     []string `json:"zones"`
			}{Locations: []string{"WestEurope"}},
		}}}
		if ok, _, _ := azureSKUUsable(sku, "westeurope"); ok {
			t.Error("Azure spells regions inconsistently across APIs; a case difference must not silently pass a refusal")
		}
	})

	t.Run("no restrictions at all is usable", func(t *testing.T) {
		if ok, why, zones := azureSKUUsable(azureSKU{Name: "Standard_Y"}, "westeurope"); !ok || why != "" || zones != nil {
			t.Errorf("an unrestricted SKU must be plainly usable, got ok=%v why=%q zones=%v", ok, why, zones)
		}
	})

	t.Run("an UNRECOGNISED restriction type is refused, not dismissed", func(t *testing.T) {
		// Fail-closed on the unknown. Treating "we do not understand this restriction" as "there is
		// no restriction" is the same mistake as the original filter, pointing the other way.
		sku := azureSKU{Name: "Standard_Z", Restrictions: []azureSKURestriction{{
			Type: "SomethingAzureAddedLater", ReasonCode: "NotAvailableForSubscription",
		}}}
		ok, why, _ := azureSKUUsable(sku, "westeurope")
		if ok {
			t.Fatal("an unknown restriction type must not be assumed harmless")
		}
		if !strings.Contains(why, "unrecognised") {
			t.Errorf("the reason must say the type was not understood, got %q", why)
		}
	})
}

// TestAzurePreflightTimeoutExceedsMeasuredFloor pins the bound against the number that made the
// gate inert. The full westeurope enumeration measured 36.5s for 1114 SKUs; the shared 30s bound
// killed it on every run, so azure reported UNKNOWN and never checked anything.
func TestAzurePreflightTimeoutExceedsMeasuredFloor(t *testing.T) {
	const measured = 37 * time.Second
	if azurePreflightTimeout <= measured {
		t.Fatalf("azurePreflightTimeout=%s is at or under the measured %s enumeration — the gate would be inert again",
			azurePreflightTimeout, measured)
	}
	if azurePreflightTimeout <= preflightTimeout {
		t.Errorf("azure needs its own, larger bound; sharing %s is what made it inert", preflightTimeout)
	}
}

// TestAzureSKURestrictedInEveryZone is the seventh case, from review on #2716.
//
// The first version accumulated `zonesExcluded` and returned usable regardless of how many there
// were, so "restricted in 1, 2 and 3" read identically to "restricted in 1". The aws sibling in
// this file already refuses the equivalent state, so azure was inconsistent with its own file.
//
// The six existing cases all still pass against that bug, which is the point of adding this one:
// they vary the restriction's TYPE and the region, and this varies its BREADTH.
func TestAzureSKURestrictedInEveryZone(t *testing.T) {
	zoneRestricted := func(offered, excluded []string) azureSKU {
		return azureSKU{
			Name: "Standard_D2s_v3",
			LocationInfo: []struct {
				Location string   `json:"location"`
				Zones    []string `json:"zones"`
			}{{Location: "westeurope", Zones: offered}},
			Restrictions: []azureSKURestriction{{
				Type: "Zone", ReasonCode: "NotAvailableForSubscription",
				RestrictionInfo: struct {
					Locations []string `json:"locations"`
					Zones     []string `json:"zones"`
				}{Locations: []string{"westeurope"}, Zones: excluded},
			}},
		}
	}

	t.Run("every offered zone restricted is a REFUSAL", func(t *testing.T) {
		ok, why, _ := azureSKUUsable(zoneRestricted([]string{"1", "2", "3"}, []string{"1", "2", "3"}), "westeurope")
		if ok {
			t.Fatal("a zone restriction covering every offered zone leaves nowhere to place the SKU")
		}
		if !strings.Contains(why, "EVERY zone") {
			t.Errorf("the reason must say the restriction was total, got %q", why)
		}
	})

	t.Run("some zones left is still usable — the #2716 regression", func(t *testing.T) {
		// The real payload: offered in 1,2,3 and restricted in 1,3. Zone 2 remains, and the run
		// that used this SKU passed.
		if ok, why, _ := azureSKUUsable(zoneRestricted([]string{"1", "2", "3"}, []string{"1", "3"}), "westeurope"); !ok {
			t.Fatalf("zone 2 remains, so this must stay usable: %s", why)
		}
	})

	t.Run("a NON-ZONAL SKU is not refused by a zone restriction", func(t *testing.T) {
		// offered == nil. Treating "no zones offered" as "no zones left" would refuse every SKU
		// in a region that has no availability zones — a false refusal of exactly the kind this
		// function was written to remove.
		sku := zoneRestricted(nil, []string{"1"})
		if ok, why, _ := azureSKUUsable(sku, "westeurope"); !ok {
			t.Fatalf("a SKU with no zonal offer cannot be zoned out of existence: %s", why)
		}
	})

	t.Run("restrictions naming zones the SKU does not offer do not refuse it", func(t *testing.T) {
		if ok, why, _ := azureSKUUsable(zoneRestricted([]string{"1", "2"}, []string{"3"}), "westeurope"); !ok {
			t.Fatalf("zones 1 and 2 remain untouched: %s", why)
		}
	})
}

// TestAzureSKUListURLFiltersByLocation pins the REST read to ONE location (#8384). The unfiltered
// list is every region's SKUs; reading it is what a location filter exists to avoid. The quotes
// and spaces must be escaped, and `{subscriptionId}` must stay literal for `az rest` to fill.
func TestAzureSKUListURLFiltersByLocation(t *testing.T) {
	got := azureSKUListURL("swedencentral")
	for _, want := range []string{
		"https://management.azure.com/subscriptions/{subscriptionId}/providers/Microsoft.Compute/skus?",
		"api-version=" + azureSKUsAPIVersion,
		"&$filter=location%20eq%20%27swedencentral%27",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("azureSKUListURL = %q, missing %q", got, want)
		}
	}
}

// TestDecodeAzureSKUPage covers the pure decoder: it keeps virtualMachines only, carries
// locationInfo (the old list-skus projection dropped it), returns nextLink, and keeps the
// nil/empty distinction — an unreadable or value-less body is an ERROR, never an empty region.
func TestDecodeAzureSKUPage(t *testing.T) {
	body := []byte(`{"value":[
		{"resourceType":"disks","name":"Premium_LRS"},
		{"resourceType":"virtualMachines","name":"Standard_D2s_v5",
		 "locationInfo":[{"location":"swedencentral","zones":["1","2","3"]}],
		 "restrictions":[{"type":"Zone","reasonCode":"NotAvailableForSubscription","values":["swedencentral"],
		   "restrictionInfo":{"locations":["swedencentral"],"zones":["1","2","3"]}}]},
		{"resourceType":"virtualMachines","name":"Standard_E2s_v5","restrictions":[]}
	],"nextLink":"https://management.azure.com/next"}`)
	vms, next, err := decodeAzureSKUPage(body)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(vms) != 2 || vms[0].Name != "Standard_D2s_v5" || vms[1].Name != "Standard_E2s_v5" {
		t.Fatalf("kept %+v, want exactly the two virtualMachines entries", vms)
	}
	if next != "https://management.azure.com/next" {
		t.Errorf("nextLink = %q", next)
	}
	// locationInfo now reaches azureSKUUsable, so a SKU zoned out of every offered zone REFUSES.
	if ok, why, _ := azureSKUUsable(vms[0], "swedencentral"); ok {
		t.Error("a SKU restricted in every offered zone must be unusable once locationInfo is read")
	} else if !strings.Contains(why, "EVERY zone") {
		t.Errorf("why = %q, want the every-zone reason", why)
	}

	t.Run("empty value is a real empty answer", func(t *testing.T) {
		vms, next, err := decodeAzureSKUPage([]byte(`{"value":[]}`))
		if err != nil || vms == nil || len(vms) != 0 || next != "" {
			t.Errorf("got vms=%v next=%q err=%v, want a non-nil empty list", vms, next, err)
		}
	})
	t.Run("no virtualMachines is a real empty answer", func(t *testing.T) {
		vms, _, err := decodeAzureSKUPage([]byte(`{"value":[{"resourceType":"disks","name":"x"}]}`))
		if err != nil || vms == nil || len(vms) != 0 {
			t.Errorf("got vms=%v err=%v, want a non-nil empty list", vms, err)
		}
	})
	for name, bad := range map[string]string{
		"missing value": `{"nextLink":""}`,
		"null value":    `{"value":null}`,
		"not json":      `az: error`,
	} {
		t.Run(name+" is an error, not an empty region", func(t *testing.T) {
			if vms, _, err := decodeAzureSKUPage([]byte(bad)); err == nil {
				t.Errorf("decoded %q to %v with no error — an empty list here would REFUSE a run on an unreadable answer", bad, vms)
			}
		})
	}
}
