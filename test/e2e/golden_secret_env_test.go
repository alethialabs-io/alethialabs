// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package e2e

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// goldenSecretEnvGood is an observation that passes: a reference-only entry and clean sinks.
func goldenSecretEnvGood() goldenSecretEnvObservation {
	sinks := map[string][]byte{}
	for _, s := range goldenSecretEnvSinks {
		sinks[s] = []byte("GOLDEN_SECRET ref=alethia/11111111-2222-3333-4444-555555555555/0123456789abcdef0123456789abcdef/GOLDEN_SECRET")
	}
	return goldenSecretEnvObservation{
		Entries: []map[string]any{{"name": "GOLDEN_SECRET", "ref": "alethia/11111111-2222-3333-4444-555555555555/0123456789abcdef0123456789abcdef/GOLDEN_SECRET"}},
		Sinks:   sinks,
		Value:   "golden-canary-" + "8d1f0c6b2a9e4f37",
	}
}

var goldenSecretEnvWantWeb = goldenSecretEnvWant{Service: "web", Name: "GOLDEN_SECRET"}

// TestJudgeGoldenSecretEnv: the check passes only for a reference-only entry with every sink read and
// clean, and fails for each way the value could have leaked or the entry could be more than a reference.
func TestJudgeGoldenSecretEnv(t *testing.T) {
	if r := judgeGoldenSecretEnv(goldenSecretEnvGood(), goldenSecretEnvWantWeb); r.Verdict != goldenPass {
		t.Fatalf("a clean observation must pass: %s", r.Why)
	}
	cases := map[string]func(*goldenSecretEnvObservation){
		"value in the plan log": func(o *goldenSecretEnvObservation) { o.Sinks["plan_log"] = []byte("x " + o.Value + " y") },
		"base64 value in manifests": func(o *goldenSecretEnvObservation) {
			o.Sinks["manifests"] = []byte(base64.StdEncoding.EncodeToString([]byte(o.Value)))
		},
		"value in the design export":   func(o *goldenSecretEnvObservation) { o.Sinks["design_export"] = []byte(o.Value) },
		"a sink not read":              func(o *goldenSecretEnvObservation) { delete(o.Sinks, "config_snapshot") },
		"no entry":                     func(o *goldenSecretEnvObservation) { o.Entries = nil },
		"entry carries a value":        func(o *goldenSecretEnvObservation) { o.Entries[0]["value"] = "x" },
		"entry's ref is not a store's": func(o *goldenSecretEnvObservation) { o.Entries[0]["ref"] = "prod/shared/password" },
		"short canary":                 func(o *goldenSecretEnvObservation) { o.Value = "q7x" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			o := goldenSecretEnvGood()
			mutate(&o)
			r := judgeGoldenSecretEnv(o, goldenSecretEnvWantWeb)
			if r.Verdict == goldenPass {
				t.Fatal("must fail")
			}
			if strings.Contains(r.Why, o.Value) {
				t.Fatalf("the verdict echoes the value: %q", r.Why)
			}
			for _, v := range r.Evidence {
				if strings.Contains(v, o.Value) {
					t.Fatalf("the evidence echoes the value: %q", v)
				}
			}
		})
	}
}

// TestGoldenSecretEnvFixture: expected-design.json names the secret variable the golden app reads and
// hashes into its deep health body.
func TestGoldenSecretEnvFixture(t *testing.T) {
	fx, err := loadGoldenFixture(goldenFixtureDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(fx.Expected.SecretEnv) != 1 || fx.Expected.SecretEnv[0] != goldenSecretEnvWantWeb {
		t.Fatalf("expected-design.json secret_env = %+v, want web's GOLDEN_SECRET", fx.Expected.SecretEnv)
	}
	common, err := os.ReadFile(filepath.Join(goldenFixtureDir, "app", "common.py"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(common), `os.environ.get("GOLDEN_SECRET")`) {
		t.Fatal("the golden app no longer reads GOLDEN_SECRET")
	}
}
