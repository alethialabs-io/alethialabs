// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The golden run's secret-variable check (#10684) — the PURE half, untagged like golden.go.
//
// The run generates a fresh random value for GOLDEN_SECRET, sets it on web through the console's
// secret-variable action (the value goes to the cloud's secret store; the design gains a reference),
// deploys, and then asks two questions:
//
//	reached      G8: the deep health check reports the SHA-256 of the value the pod received
//	             (judgeGoldenG8's wantSecretSHA), so the value arrived through External Secrets.
//	nowhere else this check: the design entry is a reference and nothing more, and the value — raw or
//	             base64, the form a Kubernetes Secret or a careless log would carry — appears in none
//	             of the places the design travels: the exported design, the plan and apply logs, the
//	             config snapshot, the rendered manifests.
//
// The driver gathers goldenSecretEnvObservation; judgeGoldenSecretEnv decides. The value itself is
// never written to the evidence or the summary (writeGoldenSummary refuses it). No cloud is touched by
// this file.
package e2e

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// goldenSecretEnvWant is one secret variable expected-design.json names.
type goldenSecretEnvWant struct {
	Service string `json:"service"`
	Name    string `json:"name"`
}

// goldenSecretEnvSinks are the places the check must have read, so an empty observation cannot pass.
var goldenSecretEnvSinks = []string{"design_export", "plan_log", "apply_log", "config_snapshot", "manifests"}

// goldenSecretEnvRefRe is every reference the console writes (manifests.SecretEnvRef): a Secrets
// Manager / Vault path, or a Key Vault name.
var goldenSecretEnvRefRe = regexp.MustCompile(`^(alethia/[0-9a-f-]{36}/[0-9a-f]{32}/[A-Za-z_][A-Za-z0-9_]*|alethia-[0-9a-f]{32}-[0-9a-f]{32}-[0-9a-f]{32})$`)

// goldenSecretEnvObservation is what the driver read after the deploy.
type goldenSecretEnvObservation struct {
	// Entries are the service's `secret_env` entries as the design holds them, key by key.
	Entries []map[string]any
	// Sinks maps each place in goldenSecretEnvSinks to the bytes read from it.
	Sinks map[string][]byte
	// Value is the value the run generated. Compared, never recorded.
	Value string
}

// judgeGoldenSecretEnv passes when the design holds a reference-only entry for want, every sink was
// read, and none of them holds the value in any form.
func judgeGoldenSecretEnv(o goldenSecretEnvObservation, want goldenSecretEnvWant) goldenStepResult {
	var bad []string
	ev := map[string]string{}
	if len(o.Value) < 16 {
		return goldenJudge("G8", false, "the run's secret value is too short to be a meaningful canary", ev)
	}
	var entry map[string]any
	for _, e := range o.Entries {
		if n, _ := e["name"].(string); n == want.Name {
			entry = e
		}
	}
	switch {
	case entry == nil:
		bad = append(bad, fmt.Sprintf("the design holds no secret variable %s on %s", want.Name, want.Service))
	default:
		keys := make([]string, 0, len(entry))
		for k := range entry {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		if strings.Join(keys, ",") != "name,ref" {
			bad = append(bad, fmt.Sprintf("the design entry carries %v, want only name and ref", keys))
		}
		ref, _ := entry["ref"].(string)
		if !goldenSecretEnvRefRe.MatchString(ref) {
			bad = append(bad, "the design entry's reference is not a store reference")
		} else {
			ev["secret_ref"] = ref
		}
	}
	forms := [][]byte{[]byte(o.Value), []byte(base64.StdEncoding.EncodeToString([]byte(o.Value))), []byte(base64.RawURLEncoding.EncodeToString([]byte(o.Value)))}
	for _, sink := range goldenSecretEnvSinks {
		b, ok := o.Sinks[sink]
		if !ok {
			bad = append(bad, sink+" was not read")
			continue
		}
		for _, f := range forms {
			if bytes.Contains(b, f) {
				bad = append(bad, sink+" holds the secret value")
				break
			}
		}
	}
	ev["secret_sinks_checked"] = strings.Join(goldenSecretEnvSinks, ",")
	if len(bad) > 0 {
		return goldenJudge("G8", false, strings.Join(bad, "; "), ev)
	}
	return goldenJudge("G8", true, fmt.Sprintf("%s is a reference in the design and absent from %d sinks", want.Name, len(goldenSecretEnvSinks)), ev)
}
