// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"context"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// TestInterruptThenKill proves the mid-flight cancel escalation: SIGINT to the process
// group first, then SIGKILL after the grace window (both targeting the negative pgid).
func TestInterruptThenKill(t *testing.T) {
	var mu sync.Mutex
	var calls []struct {
		pid int
		sig syscall.Signal
	}
	kill := func(pid int, sig syscall.Signal) error {
		mu.Lock()
		defer mu.Unlock()
		calls = append(calls, struct {
			pid int
			sig syscall.Signal
		}{pid, sig})
		return nil
	}

	interruptThenKill(4242, 20*time.Millisecond, kill)

	// SIGINT is sent synchronously to the process group (negative pid).
	mu.Lock()
	if len(calls) != 1 || calls[0].sig != syscall.SIGINT || calls[0].pid != -4242 {
		mu.Unlock()
		t.Fatalf("first signal should be SIGINT to -4242; got %+v", calls)
	}
	mu.Unlock()

	// SIGKILL follows after the grace window.
	time.Sleep(60 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 2 {
		t.Fatalf("expected SIGINT then SIGKILL (2 signals), got %d: %+v", len(calls), calls)
	}
	if calls[1].sig != syscall.SIGKILL || calls[1].pid != -4242 {
		t.Errorf("second signal should be SIGKILL to -4242; got %+v", calls[1])
	}
}

// TestCancelGracePeriod covers env parsing + the safe default.
func TestCancelGracePeriod(t *testing.T) {
	t.Setenv("ALETHIA_CANCEL_GRACE_SECONDS", "7")
	if got := cancelGracePeriod(); got != 7*time.Second {
		t.Errorf("grace = %v, want 7s", got)
	}
	t.Setenv("ALETHIA_CANCEL_GRACE_SECONDS", "0")
	if got := cancelGracePeriod(); got != 0 {
		t.Errorf("grace = %v, want 0 (immediate SIGKILL after SIGINT)", got)
	}
	t.Setenv("ALETHIA_CANCEL_GRACE_SECONDS", "not-a-number")
	if got := cancelGracePeriod(); got != DefaultCancelGracePeriod {
		t.Errorf("grace = %v, want default %v on bad input", got, DefaultCancelGracePeriod)
	}
}

func envHas(env []string, kv string) bool {
	for _, e := range env {
		if e == kv {
			return true
		}
	}
	return false
}

func envHasKey(env []string, key string) bool {
	p := key + "="
	for _, e := range env {
		if strings.HasPrefix(e, p) {
			return true
		}
	}
	return false
}

func TestBuildChildEnv_AllowlistsAndStripsSecrets(t *testing.T) {
	parent := []string{
		// theft targets — must be dropped
		"ALETHIA_RUNNER_TOKEN=super-secret",
		"ALETHIA_RUNNER_ID=runner-1",
		"ALETHIA_RUNNER_BOOTSTRAP_TOKEN=boot",
		"ALETHIA_STORAGE_ACCESS_KEY_ID=AKIA",
		"ALETHIA_STORAGE_SECRET_ACCESS_KEY=shhh",
		"ALETHIA_RECEIPT_SIGNING_KEY=priv",
		"AWS_SECRET_ACCESS_KEY=static-key", // static AWS keys denied
		"AWS_ACCESS_KEY_ID=AKIA",
		"RANDOM_UNRELATED=x", // not allowlisted → dropped
		// allowlisted cloud-auth + toolchain
		"AWS_CONFIG_FILE=/tmp/alethia-aws-abc/config",
		"AWS_PROFILE=alethia-customer",
		"AZURE_FEDERATED_TOKEN_FILE=/tmp/alethia-azure-xyz/oidc-token",
		"TF_HTTP_PASSWORD=stale-runner-env-token", // the runner env is never a secret source
		"TF_HTTP_USERNAME=alethia",
		"PATH=/usr/bin",
		// egress forward-proxy (Step 3b) — must cross so the child routes through the proxy
		"HTTPS_PROXY=http://alethia-egress-proxy:3128",
		"HTTP_PROXY=http://alethia-egress-proxy:3128",
		"NO_PROXY=localhost,127.0.0.1",
		// a stale stage key in the RUNNER's env must not cross — only Spec.Secrets does
		"ALETHIA_STAGE_GIT_TOKEN=stale-runner-env-git",
	}
	// This job's secrets, on the per-job channel.
	secrets := map[string]string{
		EnvStateToken: "state-token",
		EnvGitToken:   "ghp_x",
		// per-repo BYO chart tokens (JSON map) — same stage allowlist
		EnvGitTokens: `{"https://gitlab.com/acme/chart":"glpat_y"}`,
	}

	child := buildChildEnv(parent, "/work/job-1", secrets)
	for _, want := range []string{"TF_HTTP_PASSWORD=state-token", "ALETHIA_STAGE_GIT_TOKEN=ghp_x"} {
		if !envHas(child, want) {
			t.Errorf("child env missing %q from Spec.Secrets", want)
		}
	}
	for _, stale := range []string{"TF_HTTP_PASSWORD=stale-runner-env-token", "ALETHIA_STAGE_GIT_TOKEN=stale-runner-env-git"} {
		if envHas(child, stale) {
			t.Errorf("child env carried %q from the runner's own env", stale)
		}
	}

	// The guard MUST pass on the produced env.
	if err := assertNoSecrets(child); err != nil {
		t.Fatalf("assertNoSecrets on buildChildEnv output: %v", err)
	}

	mustHave := []string{
		"AWS_CONFIG_FILE", "AWS_PROFILE", "AZURE_FEDERATED_TOKEN_FILE",
		"TF_HTTP_PASSWORD", "TF_HTTP_USERNAME", "PATH",
		"HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY",
		"ALETHIA_STAGE_GIT_TOKEN", "ALETHIA_STAGE_GIT_TOKENS",
		"ALETHIA_RUNNER_EXEC_STAGE", "ALETHIA_STAGE_WORKDIR", "HOME",
	}
	for _, k := range mustHave {
		if !envHasKey(child, k) {
			t.Errorf("child env missing allowlisted key %q", k)
		}
	}
	mustNotHave := []string{
		"ALETHIA_RUNNER_TOKEN", "ALETHIA_RUNNER_ID", "ALETHIA_RUNNER_BOOTSTRAP_TOKEN",
		"ALETHIA_STORAGE_ACCESS_KEY_ID", "ALETHIA_STORAGE_SECRET_ACCESS_KEY",
		"ALETHIA_RECEIPT_SIGNING_KEY", "AWS_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID", "RANDOM_UNRELATED",
	}
	for _, k := range mustNotHave {
		if envHasKey(child, k) {
			t.Errorf("child env LEAKED denylisted/unallowlisted key %q", k)
		}
	}
	if !envHas(child, "ALETHIA_RUNNER_EXEC_STAGE=1") {
		t.Error("child env must set ALETHIA_RUNNER_EXEC_STAGE=1")
	}
	if !envHas(child, "ALETHIA_STAGE_WORKDIR=/work/job-1") {
		t.Error("child env must set ALETHIA_STAGE_WORKDIR to the workdir")
	}
	if !envHas(child, "HOME=/work/job-1/home") {
		t.Error("child HOME must be a writable path under the workdir")
	}
}

func TestAssertNoSecrets(t *testing.T) {
	cases := []struct {
		name    string
		env     []string
		wantErr bool
	}{
		{"clean", []string{"AWS_CONFIG_FILE=/x", "PATH=/usr/bin", "ALETHIA_STAGE_GIT_TOKEN=t", "ALETHIA_RUNNER_EXEC_STAGE=1"}, false},
		{"runner token", []string{"ALETHIA_RUNNER_TOKEN=x"}, true},
		{"storage key", []string{"ALETHIA_STORAGE_SECRET_ACCESS_KEY=x"}, true},
		{"signing key", []string{"ALETHIA_RECEIPT_SIGNING_KEY=x"}, true},
		{"static aws", []string{"AWS_SECRET_ACCESS_KEY=x"}, true},
		{"arbitrary alethia", []string{"ALETHIA_ANYTHING=x"}, true},
		{"stage keys ok", []string{"ALETHIA_STAGE_WORKDIR=/w", "ALETHIA_RUNNER_EXEC_STAGE=1"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := assertNoSecrets(tc.env)
			if (err != nil) != tc.wantErr {
				t.Fatalf("assertNoSecrets(%v) err=%v, wantErr=%v", tc.env, err, tc.wantErr)
			}
		})
	}
}

func TestIsDeniedEnvKey(t *testing.T) {
	denied := []string{"ALETHIA_RUNNER_TOKEN", "ALETHIA_STORAGE_ACCESS_KEY_ID", "ALETHIA_RECEIPT_SIGNING_KEY", "AWS_ACCESS_KEY_ID", "AWS_SESSION_TOKEN"}
	allowed := []string{"ALETHIA_STAGE_GIT_TOKEN", "ALETHIA_RUNNER_EXEC_STAGE", "AWS_CONFIG_FILE", "PATH", "TF_HTTP_PASSWORD"}
	for _, k := range denied {
		if !isDeniedEnvKey(k) {
			t.Errorf("%q should be denied", k)
		}
	}
	for _, k := range allowed {
		if isDeniedEnvKey(k) {
			t.Errorf("%q should be allowed", k)
		}
	}
}

func TestCredMountDirs(t *testing.T) {
	workDir := "/work/job-1"
	child := []string{
		"AWS_CONFIG_FILE=/tmp/alethia-aws-abc/config",
		"AZURE_FEDERATED_TOKEN_FILE=/tmp/alethia-azure-xyz/oidc-token",
		"GOOGLE_APPLICATION_CREDENTIALS=/tmp/alethia-gcp-1/wif.json",
		"ALIBABA_CLOUD_OIDC_TOKEN_FILE=" + workDir + "/creds/token", // under workdir → excluded
		"PATH=/usr/bin",
	}
	dirs := credMountDirs(child, workDir)
	want := map[string]bool{
		"/tmp/alethia-aws-abc":   true,
		"/tmp/alethia-azure-xyz": true,
		"/tmp/alethia-gcp-1":     true,
	}
	if len(dirs) != len(want) {
		t.Fatalf("credMountDirs = %v, want %d dirs", dirs, len(want))
	}
	for _, d := range dirs {
		if !want[d] {
			t.Errorf("unexpected mount dir %q (workdir-relative paths must be excluded)", d)
		}
	}
}

func TestContainerRun_FailClosedManagedEgress(t *testing.T) {
	c := Container{Runtime: "docker", Image: "x", Operator: "managed", EgressEnforced: false}
	spec := Spec{
		Kind: "deploy", JobID: "job-1", WorkDir: t.TempDir(),
		Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")},
		// NoEgress false + managed + !EgressEnforced → must refuse BEFORE exec.
	}
	err := c.Run(context.Background(), spec, func(context.Context) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "egress enforcement") {
		t.Fatalf("expected fail-closed managed-egress refusal, got: %v", err)
	}
}

func TestContainerRun_RequiresStageAndWorkDir(t *testing.T) {
	c := Container{Runtime: "docker", Image: "x", Operator: "self"}
	if err := c.Run(context.Background(), Spec{Kind: "deploy", JobID: "j", WorkDir: t.TempDir()}, nil); err == nil {
		t.Error("expected error when spec.Stage is nil")
	}
	if err := c.Run(context.Background(), Spec{Kind: "deploy", JobID: "j", Stage: &Stage{}}, nil); err == nil {
		t.Error("expected error when spec.WorkDir is empty")
	}
}

// TestBuildChildEnv_EngineSettingsCrossAndNothingElse covers the operator's engine and provider
// sources (docs/design/iac-engine-selection.md §6): exactly ALETHIA_ENGINE_SOURCE and
// TF_CLI_CONFIG_FILE join the child's environment, from the runner's env only, and no look-alike
// variable crosses with them.
func TestBuildChildEnv_EngineSettingsCrossAndNothingElse(t *testing.T) {
	workDir := "/work/job-1"
	base := []string{"PATH=/usr/bin", "AWS_CONFIG_FILE=/tmp/alethia-aws-abc/config"}
	added := []string{
		// the two operator settings: must cross
		"ALETHIA_ENGINE_SOURCE=mirror:https://mirror.example/tofu",
		"TF_CLI_CONFIG_FILE=/etc/alethia/tofurc",
		// look-alikes and neighbours: must not
		"ALETHIA_ENGINE_DIR=/opt/alethia/engines/tofu",
		"ALETHIA_ENGINE_CACHE_DIR=/var/cache/engines",
		"ALETHIA_ENGINE_SOURCE_OVERRIDE=upstream",
		"TF_CLI_CONFIG_FILE_BACKUP=/etc/alethia/old",
		"TF_CLI_ARGS=-lock=false",
		"TF_CLI_ARGS_plan=-refresh=false",
		"TF_PLUGIN_CACHE_DIR=/var/cache/plugins",
		"TF_VAR_password=x",
		"TOFU_CLI_CONFIG_FILE=/etc/alethia/other",
	}
	// A job cannot supply or override either setting through its secrets channel.
	secrets := map[string]string{
		"ALETHIA_ENGINE_SOURCE": "mirror:https://attacker.example",
		"TF_CLI_CONFIG_FILE":    "/work/job-1/evil.tfrc",
	}

	without := buildChildEnv(base, workDir, nil)
	with := buildChildEnv(append(append([]string{}, base...), added...), workDir, secrets)
	if err := assertNoSecrets(with); err != nil {
		t.Fatalf("assertNoSecrets on buildChildEnv output: %v", err)
	}

	had := map[string]bool{}
	for _, kv := range without {
		had[kv] = true
	}
	var extra []string
	for _, kv := range with {
		if !had[kv] {
			extra = append(extra, kv)
		}
	}
	want := []string{
		"ALETHIA_ENGINE_SOURCE=mirror:https://mirror.example/tofu",
		"TF_CLI_CONFIG_FILE=/etc/alethia/tofurc",
	}
	if strings.Join(extra, "\n") != strings.Join(want, "\n") {
		t.Fatalf("variables added to the child env = %q, want exactly %q", extra, want)
	}

	// The guard admits ALETHIA_ENGINE_SOURCE by its exact name only.
	if isDeniedEnvKey("ALETHIA_ENGINE_SOURCE") {
		t.Error("ALETHIA_ENGINE_SOURCE must be allowed")
	}
	for _, k := range []string{"ALETHIA_ENGINE_DIR", "ALETHIA_ENGINE_CACHE_DIR", "ALETHIA_ENGINE_SOURCE_OVERRIDE", "ALETHIA_ENGINE_SOURCEX"} {
		if !isDeniedEnvKey(k) {
			t.Errorf("%q must stay denied", k)
		}
	}
}

// TestBuildArgs_CLIConfigFileMountedReadOnly: the CLI configuration file is mounted read-only at its
// own path, as the file alone (not its directory), and nothing else gains a mount.
func TestBuildArgs_CLIConfigFileMountedReadOnly(t *testing.T) {
	workDir := "/work/job-1"
	spec := Spec{Kind: "deploy", JobID: "job-1", WorkDir: workDir}
	c := Container{Runtime: "docker", Image: "img"}

	mounts := func(args []string) []string {
		var out []string
		for i := 0; i+1 < len(args); i++ {
			if args[i] == "-v" {
				out = append(out, args[i+1])
			}
		}
		return out
	}

	baseEnv := buildChildEnv([]string{"PATH=/usr/bin"}, workDir, nil)
	withEnv := buildChildEnv([]string{"PATH=/usr/bin", "TF_CLI_CONFIG_FILE=/etc/alethia/tofurc"}, workDir, nil)
	before, after := mounts(c.buildArgs(spec, baseEnv)), mounts(c.buildArgs(spec, withEnv))
	if len(after) != len(before)+1 {
		t.Fatalf("mounts = %q, want %q plus one", after, before)
	}
	want := "/etc/alethia/tofurc:/etc/alethia/tofurc:ro"
	if after[len(after)-1] != want {
		t.Fatalf("mounts = %q, want the last to be %q", after, want)
	}
	for _, m := range after {
		if strings.HasPrefix(m, "/etc/alethia:") {
			t.Errorf("the config file's directory must not be mounted: %q", m)
		}
		if strings.HasSuffix(m, ":rw") && m != workDir+":"+workDir+":rw" {
			t.Errorf("only the workdir may be mounted read-write: %q", m)
		}
	}

	// A relative path or one under the workdir gains no mount.
	for _, p := range []string{"tofurc", workDir + "/x.tfrc", "/"} {
		env := buildChildEnv([]string{"PATH=/usr/bin", "TF_CLI_CONFIG_FILE=" + p}, workDir, nil)
		if got := mounts(c.buildArgs(spec, env)); len(got) != len(before) {
			t.Errorf("TF_CLI_CONFIG_FILE=%q mounts = %q, want no extra mount", p, got)
		}
	}
}
