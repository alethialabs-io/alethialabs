// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestSelfAWSCredentials pins the handoff: a self-operated runner's session credentials reach the
// stage as a 0600 shared-credentials file under the stage's profile, and a managed runner's never do.
func TestSelfAWSCredentials(t *testing.T) {
	env := []string{"AWS_ACCESS_KEY_ID=AKIAEXAMPLE", "AWS_SECRET_ACCESS_KEY=s3cr3t", "AWS_SESSION_TOKEN=tok", "AWS_PROFILE=alethia-customer"}

	dir := t.TempDir()
	add, err := selfAWSCredentials("self", env, dir)
	if err != nil {
		t.Fatal(err)
	}
	want := "AWS_SHARED_CREDENTIALS_FILE=" + filepath.Join(dir, awsCredentialsFileName)
	if len(add) != 1 || add[0] != want {
		t.Fatalf("env = %v, want [%s]", add, want)
	}
	b, err := os.ReadFile(filepath.Join(dir, awsCredentialsFileName))
	if err != nil {
		t.Fatal(err)
	}
	for _, w := range []string{"[alethia-customer]", "aws_access_key_id = AKIAEXAMPLE", "aws_secret_access_key = s3cr3t", "aws_session_token = tok"} {
		if !strings.Contains(string(b), w) {
			t.Errorf("credentials file lacks %q", w)
		}
	}
	if fi, _ := os.Stat(filepath.Join(dir, awsCredentialsFileName)); fi.Mode().Perm() != 0o600 {
		t.Errorf("credentials file mode %v, want 0600", fi.Mode().Perm())
	}
	if err := assertNoSecrets(add); err != nil {
		t.Errorf("the handoff env must pass the secrets guard: %v", err)
	}

	// No profile named: [default].
	dir2 := t.TempDir()
	if _, err := selfAWSCredentials("self", env[:2], dir2); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir2, awsCredentialsFileName)); !strings.HasPrefix(string(b), "[default]") {
		t.Errorf("without AWS_PROFILE the profile must be default: %q", b)
	}

	// Managed, or nothing to hand over: no file, no env.
	for _, tc := range []struct {
		op  string
		env []string
	}{{"managed", env}, {"", env}, {"self", []string{"AWS_ACCESS_KEY_ID=x"}}, {"self", nil}} {
		d := t.TempDir()
		add, err := selfAWSCredentials(tc.op, tc.env, d)
		if err != nil || add != nil {
			t.Errorf("operator=%q env=%v: got %v %v, want nothing", tc.op, tc.env, add, err)
		}
		if _, err := os.Stat(filepath.Join(d, awsCredentialsFileName)); !os.IsNotExist(err) {
			t.Errorf("operator=%q: a credentials file was written", tc.op)
		}
	}

	// A workdir that cannot take the file is an error, not a stage without credentials.
	if _, err := selfAWSCredentials("self", env, filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Error("an unwritable workdir must be an error")
	}
}

// TestContainerRun_HandsSelfAWSCredentialsToTheStage drives Run with a recording runtime: on a
// self-operated runner whose environment holds session credentials, the stage is started with
// AWS_SHARED_CREDENTIALS_FILE and never with the keys themselves; a file the workdir cannot take
// fails the run before anything starts.
func TestContainerRun_HandsSelfAWSCredentialsToTheStage(t *testing.T) {
	t.Setenv("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "s3cr3t")
	t.Setenv("AWS_SESSION_TOKEN", "tok")
	// The runner's own shared-credentials file must not reach the stage beside the handed-over one.
	t.Setenv("AWS_SHARED_CREDENTIALS_FILE", filepath.Join(t.TempDir(), "operator-credentials"))
	bin := t.TempDir()
	argv := filepath.Join(bin, "argv")
	runtime := filepath.Join(bin, "rt.sh")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + shellQuote(argv) + "\n" +
		"for a in \"$@\"; do case \"$a\" in ALETHIA_STAGE_WORKDIR=*) wd=${a#ALETHIA_STAGE_WORKDIR=} ;; esac; done\n" +
		"printf '{}' > \"$wd/result.json\"\n"
	if err := os.WriteFile(runtime, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	c := Container{Runtime: runtime, Image: "img", Operator: "self"}
	spec := Spec{Kind: "deploy", JobID: "j", WorkDir: t.TempDir(), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")}}
	if err := c.Run(t.Context(), spec, nil); err != nil {
		t.Fatalf("Run: %v", err)
	}
	b, _ := os.ReadFile(argv)
	if n := strings.Count(string(b), "AWS_SHARED_CREDENTIALS_FILE"); n != 1 {
		t.Errorf("the stage must be given exactly one credentials file, got %d mentions: %s", n, b)
	}
	if strings.Contains(string(b), "operator-credentials") {
		t.Errorf("the runner's own credentials file reached the stage: %s", b)
	}
	if strings.Contains(string(b), "s3cr3t") || strings.Contains(string(b), "AKIAEXAMPLE") {
		t.Errorf("a key reached the runtime's argv: %s", b)
	}

	blocked := Spec{Kind: "deploy", JobID: "j", WorkDir: t.TempDir(), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")}}
	if err := os.MkdirAll(filepath.Join(blocked.WorkDir, awsCredentialsFileName, "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := c.Run(t.Context(), blocked, nil); err == nil || !strings.Contains(err.Error(), "AWS credentials file") {
		t.Errorf("want the credentials-file failure, got %v", err)
	}
}

// TestAllowlistedEnv_KeepsTheStageAWSSettings: a tool the stage starts through AllowlistedEnv (a
// kubectl and its exec plugin) keeps the handed-over credentials file and the metadata switch.
func TestAllowlistedEnv_KeepsTheStageAWSSettings(t *testing.T) {
	got := strings.Join(AllowlistedEnv([]string{"AWS_SHARED_CREDENTIALS_FILE=/w/aws-credentials", "AWS_EC2_METADATA_DISABLED=true", "AWS_SECRET_ACCESS_KEY=x"}), " ")
	if got != "AWS_EC2_METADATA_DISABLED=true AWS_SHARED_CREDENTIALS_FILE=/w/aws-credentials" {
		t.Errorf("AllowlistedEnv = %q", got)
	}
}

// TestAzureOIDCTokenFileEnv pins when azurerm is given the federated token file by its own name.
func TestAzureOIDCTokenFileEnv(t *testing.T) {
	base := []string{"ARM_USE_OIDC=true", "AZURE_FEDERATED_TOKEN_FILE=/tmp/fed/token"}
	if got := azureOIDCTokenFileEnv(base); len(got) != 1 || got[0] != "ARM_OIDC_TOKEN_FILE_PATH=/tmp/fed/token" {
		t.Fatalf("got %q", got)
	}
	for name, env := range map[string][]string{
		"oidc off":            {"AZURE_FEDERATED_TOKEN_FILE=/tmp/fed/token"},
		"already named":       append([]string{"ARM_OIDC_TOKEN_FILE_PATH=/w/azure-token"}, base...),
		"no federated file":   {"ARM_USE_OIDC=true"},
		"relative token file": {"ARM_USE_OIDC=true", "AZURE_FEDERATED_TOKEN_FILE=token"},
	} {
		if got := azureOIDCTokenFileEnv(env); got != nil {
			t.Errorf("%s: want nothing, got %q", name, got)
		}
	}
}

// TestContainerRun_NamesTheAzureFederatedTokenForAzurerm pins the Run wiring: a runner that
// authenticates through AZURE_FEDERATED_TOKEN_FILE starts its stage with azurerm's name for the same
// file, and the file's directory mounted read-only.
func TestContainerRun_NamesTheAzureFederatedTokenForAzurerm(t *testing.T) {
	tokDir := t.TempDir()
	tok := filepath.Join(tokDir, "azure-federated-token")
	if err := os.WriteFile(tok, []byte("assertion"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ARM_USE_OIDC", "true")
	t.Setenv("ARM_CLIENT_ID", "client")
	t.Setenv("AZURE_FEDERATED_TOKEN_FILE", tok)
	t.Setenv("ARM_OIDC_TOKEN_FILE_PATH", "")
	bin := t.TempDir()
	argv := filepath.Join(bin, "argv")
	runtime := filepath.Join(bin, "rt.sh")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + shellQuote(argv) + "\n" +
		"for a in \"$@\"; do case \"$a\" in ALETHIA_STAGE_WORKDIR=*) wd=${a#ALETHIA_STAGE_WORKDIR=} ;; esac; done\n" +
		"printf '{}' > \"$wd/result.json\"\n"
	if err := os.WriteFile(runtime, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	c := Container{Runtime: runtime, Image: "img", Operator: "self"}
	spec := Spec{Kind: "deploy", JobID: "j", WorkDir: t.TempDir(), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")}}
	if err := c.Run(t.Context(), spec, nil); err != nil {
		t.Fatalf("Run: %v", err)
	}
	b, _ := os.ReadFile(argv)
	if !strings.Contains(string(b), "ARM_OIDC_TOKEN_FILE_PATH="+tok) {
		t.Errorf("azurerm was not given the federated token file: %s", b)
	}
	if !strings.Contains(string(b), tokDir) || strings.Contains(string(b), "assertion") {
		t.Errorf("want the token's directory mounted and the token itself absent from argv: %s", b)
	}
}

// TestContainerRun_CarriesTheCapacityRetrySchedule pins that the capacity-retry schedule, the one
// ALETHIA_* setting the stage reads, reaches the child, and that the fail-closed secret check does not
// refuse the run over it (run 51153100544 did, every sandboxed job of the T2 runner).
func TestContainerRun_CarriesTheCapacityRetrySchedule(t *testing.T) {
	t.Setenv(CapacityRetryScheduleEnv, "2m0s")
	if isDeniedEnvKey(CapacityRetryScheduleEnv) {
		t.Fatalf("%s is treated as a secret", CapacityRetryScheduleEnv)
	}
	bin := t.TempDir()
	argv := filepath.Join(bin, "argv")
	runtime := filepath.Join(bin, "rt.sh")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + shellQuote(argv) + "\n" +
		"for a in \"$@\"; do case \"$a\" in ALETHIA_STAGE_WORKDIR=*) wd=${a#ALETHIA_STAGE_WORKDIR=} ;; esac; done\n" +
		"printf '{}' > \"$wd/result.json\"\n"
	if err := os.WriteFile(runtime, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	c := Container{Runtime: runtime, Image: "img", Operator: "self"}
	spec := Spec{Kind: "deploy", JobID: "j", WorkDir: t.TempDir(), Stage: &Stage{Kind: StageDeploy, Payload: []byte("{}")}}
	if err := c.Run(t.Context(), spec, nil); err != nil {
		t.Fatalf("Run: %v", err)
	}
	b, _ := os.ReadFile(argv)
	if !strings.Contains(string(b), CapacityRetryScheduleEnv+"=2m0s") {
		t.Errorf("the schedule did not reach the stage: %s", b)
	}
}
