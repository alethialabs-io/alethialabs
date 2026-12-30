// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
)

// TestProjectCreate_Shorthand drives `project create --template / --from-scan`: what reaches the
// wire (the template or the scans, stage production, no placement), and each combination refused
// before anything is sent — the same ones POST /api/cli/projects refuses.
func TestProjectCreate_Shorthand(t *testing.T) {
	s := &projServer{}
	h := projEnv(t, s)

	lastCreate := func() map[string]any {
		var body map[string]any
		for _, p := range s.posts {
			if p.Method == "POST" && strings.HasSuffix(p.Path, "/cli/projects") {
				body = p.Body
			}
		}
		return body
	}

	if h.run("project", "create", "shop", "--region", "ca-central-1", "--cloud-account", "ci1",
		"--template", "standard", "--no-manifest", "--no-input", "--output", "json") {
		t.Fatal("project create --template exited fatally")
	}
	body := lastCreate()
	if body["template"] != "standard" || body["stage"] != "production" || body["region"] != "ca-central-1" {
		t.Errorf("template create on the wire = %#v", body)
	}
	if _, present := body["placement_mode"]; present {
		t.Errorf("placement_mode sent with a template: %#v", body)
	}

	if h.run("project", "create", "shop", "--region", "ca-central-1", "--cloud-account", "ci1",
		"--from-scan", "s-1", "--from-scan", "s-2", "--no-manifest", "--no-input", "--output", "json") {
		t.Fatal("project create --from-scan exited fatally")
	}
	if scans, _ := lastCreate()["from_scans"].([]any); len(scans) != 2 || scans[1] != "s-2" {
		t.Errorf("from_scans on the wire = %#v", lastCreate())
	}

	before := len(s.posts)
	for name, args := range map[string][]string{
		"template and scans":     {"--template", "standard", "--from-scan", "s-1"},
		"template and stage":     {"--template", "standard", "--stage", "development"},
		"template and placement": {"--template", "ai", "--placement-mode", "namespace"},
		"template and size":      {"--template", "ai", "--node-size", "4x16"},
		"unknown template":       {"--template", "huge"},
	} {
		argv := append([]string{"project", "create", "x", "--region", "eu-west-1", "--cloud-account", "ci1",
			"--no-manifest", "--no-input", "--output", "json"}, args...)
		if !h.run(argv...) {
			t.Errorf("%s: must be refused", name)
		}
	}
	for _, p := range s.posts[before:] {
		if strings.HasSuffix(p.Path, "/cli/projects") {
			t.Errorf("a refused shorthand reached the control plane: %+v", p)
		}
	}
}

// TestCreateReplayArgs_CarriesTheShorthand: the template and every scan change the project, so the
// replay line names them.
func TestCreateReplayArgs_CarriesTheShorthand(t *testing.T) {
	line := strings.Join(createReplayArgs(api.CreateProjectParams{
		ProjectName: "shop", Region: "eu-west-1", Stage: "production", FromScans: []string{"s-1", "s-2"},
	}, "acct", ""), " ")
	if !strings.Contains(line, "--from-scan s-1 --from-scan s-2") {
		t.Errorf("replay = %q, want both scans", line)
	}
	line = strings.Join(createReplayArgs(api.CreateProjectParams{ProjectName: "shop", Template: "ai"}, "acct", ""), " ")
	if !strings.Contains(line, "--template ai") {
		t.Errorf("replay = %q, want --template ai", line)
	}
}

// TestProjectCreate_ConsoleTooOld: a console that predates the shorthand answers a plain project
// and no echo. The CLI does not report that as the project asked for: it exits 14, the version
// mismatch, naming what the console did not confirm.
func TestProjectCreate_ConsoleTooOld(t *testing.T) {
	s := &projServer{oldConsole: true}
	h := projEnv(t, s)
	for name, args := range map[string][]string{
		"template": {"--template", "standard"},
		"scans":    {"--from-scan", "s-1"},
		"blank":    {"--template", "blank"},
	} {
		argv := append([]string{"project", "create", "shop", "--region", "ca-central-1", "--cloud-account", "ci1",
			"--no-manifest", "--no-input", "--output", "json"}, args...)
		code, _, stderr := projExitCode(t, h, argv...)
		if code != clierr.ExitCLITooOld {
			t.Errorf("%s: exit %d, want %d (stderr %q)", name, code, clierr.ExitCLITooOld, stderr)
		}
		if !strings.Contains(stderr, "older than this CLI") {
			t.Errorf("%s: stderr does not say the console is too old: %q", name, stderr)
		}
		// The console made a project: the error says so, by name and id, in the message and in
		// `created`, and says what to do with it.
		for _, want := range []string{"created a plain project api (p1)", `"created":{"kind":"project","id":"p1","name":"api"}`, "alethia project delete p1"} {
			if !strings.Contains(stderr, want) {
				t.Errorf("%s: stderr lacks %q: %q", name, want, stderr)
			}
		}
	}
	// A plain create asks nothing new of the console, so an older one answers it as always.
	if code, _, stderr := projExitCode(t, h, "project", "create", "shop", "--region", "ca-central-1",
		"--cloud-account", "ci1", "--no-manifest", "--no-input", "--output", "json"); code != 0 {
		t.Errorf("a plain create against an older console: exit %d, %q", code, stderr)
	}
}

// TestProjectCreate_UnattachedProposalIsSaid: scans whose proposal did not attach leave an empty
// project, and the CLI says so rather than print the card as the finished project.
func TestProjectCreate_UnattachedProposalIsSaid(t *testing.T) {
	h := projEnv(t, &projServer{unattached: true})
	code, _, stderr := projExitCode(t, h, "project", "create", "shop", "--region", "ca-central-1",
		"--cloud-account", "ci1", "--from-scan", "s-1", "--no-manifest", "--no-input")
	if code != 0 || !strings.Contains(stderr, "proposal was not attached") {
		t.Errorf("exit %d; no line about the unattached proposal: %q", code, stderr)
	}

	h2 := projEnv(t, &projServer{})
	code, stdout, stderr := projExitCode(t, h2, "project", "create", "shop", "--region", "ca-central-1",
		"--cloud-account", "ci1", "--from-scan", "s-1", "--no-manifest", "--no-input", "--output", "json")
	if code != 0 || strings.Contains(stderr, "proposal was not attached") || !strings.Contains(stdout, `"proposal_id": "prop-1"`) {
		t.Errorf("an attached proposal: exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
}

// TestProjectCreate_ManifestStageIsNotSilentlyOverridden: a template makes one production
// environment, so a manifest naming another stage or a placement (which it does only through its
// environments) is refused, never overridden.
func TestProjectCreate_ManifestStageIsNotSilentlyOverridden(t *testing.T) {
	s := &projServer{}
	h := projEnv(t, s)
	file := filepath.Join(t.TempDir(), "alethia.yaml")
	for name, body := range map[string]string{
		"stage":      "project: shop\ncloud:\n  region: ca-central-1\nenvironments:\n  - name: dev\n    stage: development\n",
		"production": "project: shop\ncloud:\n  region: ca-central-1\nenvironments:\n  - name: prod\n    stage: production\n    placement: dedicated\n",
	} {
		if err := os.WriteFile(file, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		before := len(s.posts)
		code, _, stderr := projExitCode(t, h, "project", "create", "shop", "--region", "ca-central-1",
			"--cloud-account", "ci1", "--template", "standard", "--file", file, "--no-input", "--output", "json")
		if code == 0 || !strings.Contains(stderr, "manifest") {
			t.Errorf("%s from the manifest with a template: exit %d, stderr %q; want a refusal naming the manifest", name, code, stderr)
		}
		for _, p := range s.posts[before:] {
			if strings.HasSuffix(p.Path, "/cli/projects") {
				t.Errorf("%s: the refused create reached the control plane", name)
			}
		}
	}
}

// TestCreateTemplates_MatchTheConsole holds `--template`'s values equal to CREATE_STARTS, the list
// the create route validates against, so the CLI offers no start the console refuses and misses
// none it takes.
func TestCreateTemplates_MatchTheConsole(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("..", "..", "console", "lib", "projects", "create-templates.ts"))
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`CREATE_STARTS = \[([^\]]*)\]`).FindSubmatch(src)
	if m == nil {
		t.Fatal("CREATE_STARTS not found in create-templates.ts")
	}
	var console []string
	for _, q := range regexp.MustCompile(`"([^"]+)"`).FindAllSubmatch(m[1], -1) {
		console = append(console, string(q[1]))
	}
	if strings.Join(console, ",") != strings.Join(createTemplates, ",") {
		t.Errorf("createTemplates = %v, console CREATE_STARTS = %v", createTemplates, console)
	}
}

// TestProjectCreate_FormAsksWhatToStartFrom: on a terminal, with nothing saying what the project
// holds, the form's "Start from" answer reaches the wire as the flags would, and the replay line
// names it.
func TestProjectCreate_FormAsksWhatToStartFrom(t *testing.T) {
	for name, tc := range map[string]struct {
		template string
		scans    []string
		key      string
	}{
		"a template": {template: "ai", key: "template"},
		"blank":      {template: "blank", key: "template"},
		"scans":      {scans: []string{"s-1", "s-2"}, key: "from_scans"},
	} {
		t.Run(name, func(t *testing.T) {
			s := &projServer{}
			h := projEnv(t, s)
			projTTY(t)
			prev := askCreateStart
			t.Cleanup(func() { askCreateStart = prev })
			asked := 0
			askCreateStart = func() (string, []string, error) { asked++; return tc.template, tc.scans, nil }
			code, _, stderr := projExitCode(t, h, "project", "create", "shop", "--region", "ca-central-1",
				"--cloud-account", "ci1", "--no-manifest")
			if code != 0 || asked != 1 {
				t.Fatalf("exit %d, asked %d times: %q", code, asked, stderr)
			}
			post, ok := s.lastPost()
			if !ok {
				t.Fatal("nothing was sent")
			}
			if _, present := post.Body[tc.key]; !present || post.Body["stage"] != "production" {
				t.Errorf("the answered start is not on the wire: %#v", post.Body)
			}
		})
	}
}

// TestDefaultAskCreateStart: with no terminal it refuses as every form does; a dismissed form is
// the form's error; an untouched one starts from environments asked one by one.
func TestDefaultAskCreateStart(t *testing.T) {
	prevNoInput := noInputMode
	t.Cleanup(func() { noInputMode = prevNoInput })
	noInputMode = true
	if _, _, err := defaultAskCreateStart(); err == nil {
		t.Error("with --no-input the question must refuse")
	}

	projTTY(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	runHuhForm = func(...*huh.Group) error { return errBoom }
	if _, _, err := defaultAskCreateStart(); err == nil {
		t.Error("a dismissed form must be an error")
	}
	runHuhForm = func(...*huh.Group) error { return nil }
	if template, scans, err := defaultAskCreateStart(); err != nil || template != "" || scans != nil {
		t.Errorf("the default answer = %q %v %v, want environments (empty)", template, scans, err)
	}
}

// TestCreateStartLabel names every --template value in words, and passes an unknown one through.
func TestCreateStartLabel(t *testing.T) {
	seen := map[string]bool{}
	for _, v := range createTemplates {
		label := createStartLabel(v)
		if label == v || seen[label] {
			t.Errorf("%q has no label of its own: %q", v, label)
		}
		seen[label] = true
	}
	if createStartLabel("other") != "other" {
		t.Error("an unknown value is shown as it is")
	}
}

// TestResolveCreateStart: each "Start from" answer, and the scan ids read for scans.
func TestResolveCreateStart(t *testing.T) {
	never := func() (string, error) { t.Fatal("the ids are asked only for scans"); return "", nil }
	if tpl, scans, err := resolveCreateStart(startEnvironments, never); tpl != "" || scans != nil || err != nil {
		t.Errorf("environments = %q %v %v", tpl, scans, err)
	}
	if tpl, scans, err := resolveCreateStart("blank", never); tpl != "blank" || scans != nil || err != nil {
		t.Errorf("blank = %q %v %v", tpl, scans, err)
	}
	ids := func(line string, err error) func() (string, error) {
		return func() (string, error) { return line, err }
	}
	if _, scans, err := resolveCreateStart(startScans, ids("s-1, s-2 s-3", nil)); err != nil || strings.Join(scans, ",") != "s-1,s-2,s-3" {
		t.Errorf("scans = %v %v", scans, err)
	}
	if _, _, err := resolveCreateStart(startScans, ids(" , ", nil)); err == nil {
		t.Error("no ids must be refused")
	}
	if _, _, err := resolveCreateStart(startScans, ids("", errBoom)); err == nil {
		t.Error("a dismissed question is an error")
	}
}

// TestProjectCreate_StartQuestionDismissed: a dismissed "Start from" question ends the command and
// sends nothing.
func TestProjectCreate_StartQuestionDismissed(t *testing.T) {
	s := &projServer{}
	h := projEnv(t, s)
	projTTY(t)
	prev := askCreateStart
	t.Cleanup(func() { askCreateStart = prev })
	askCreateStart = func() (string, []string, error) { return "", nil, errBoom }
	if code, _, _ := projExitCode(t, h, "project", "create", "shop", "--region", "ca-central-1",
		"--cloud-account", "ci1", "--no-manifest"); code == 0 {
		t.Error("a dismissed question must end the command")
	}
	for _, p := range s.posts {
		if strings.HasSuffix(p.Path, "/cli/projects") {
			t.Error("a create was sent after a dismissed question")
		}
	}
}

// TestConsoleTooOld_NoProject: an answer that carried no project names none, and says only to
// update the console or create without the flag.
func TestConsoleTooOld_NoProject(t *testing.T) {
	err := consoleTooOld(api.CreateProjectParams{FromScans: []string{"s-1"}}, nil)
	var e *clierr.Error
	if !errors.As(err, &e) || e.Code != clierr.CodeConsoleTooOld || e.Created != nil || !strings.Contains(e.Hint, "--from-scan") {
		t.Errorf("consoleTooOld(nil) = %#v", err)
	}
}
