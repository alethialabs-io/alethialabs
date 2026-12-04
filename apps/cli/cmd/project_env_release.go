// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia project env release` (#6927, CON-L14 PR 5): Alethia stops managing an environment and
// destroys nothing. The command always downloads the handover bundle first (the state, the module
// source, the lock file and a README) and writes it to disk, then sends that bundle's digest with
// the release, so nobody releases a state they do not hold.
//
// WHO WAITS is the control plane's decision (lib/approvals/policy.ts, the release row): a person's
// own device login is released at once, under the console's gates. A service token, or a request
// `alethia mcp` makes for an agent, is answered `approval_required` with a pending approval; the
// command prints the console page, waits for a person to decide (unless --no-wait or agent mode,
// which exit 9), and sends the same release again once it is approved.

// releaseLong is the help of `project env release`.
const releaseLong = `Release an environment: Alethia stops managing it and destroys nothing. Its resources keep running, and billing, in your cloud, and you manage them yourself from then on. A release cannot be undone.

Use it to delete a project or a cloud account whose environment you want to keep running, or to
take an environment's management out of Alethia. The command first downloads the handover bundle —
the environment's OpenTofu state, the module source, the lock file and a README on moving the state
to a backend you own — and writes it to --out (default: the file name the control plane suggests,
in the current directory). The state can hold secrets: keep the file safe.

It then asks for a reason, recorded in the Activity log, and for the environment's reference typed
out (project/environment); --reason and --yes answer both in a script. Releasing needs the Release
environments permission on the project, which owners hold.

Your own login releases at once. A service token, or an agent working through "alethia mcp", needs
a person's approval: the command prints the console page where a person approves it and waits for
the decision, then releases. --no-wait (and agent mode) prints the page and exits 9 instead; run the
same command again once it is approved. --download-only writes the bundle and releases nothing; a
released environment's bundle stays downloadable.`

var (
	envReleaseReason       string
	envReleaseOut          string
	envReleaseDownloadOnly bool
	envReleaseYes          bool
	envReleaseNoWait       bool
	envReleaseTimeout      time.Duration
)

// releaseClient is what `project env release` asks the control plane.
type releaseClient interface {
	envLister
	approvalClient
	DownloadHandoverBundle(project, env string) (*api.HandoverBundle, error)
	ReleaseEnvironment(project string, body api.ReleaseRequest) (*api.ReleaseResponse, error)
}

// envReleaseOptions are the answers a release runs with.
type envReleaseOptions struct {
	Project      string
	Env          string
	Reason       string
	Out          string
	DownloadOnly bool
	Yes          bool
	NoWait       bool
	Timeout      time.Duration
}

var projectEnvReleaseCmd = &cobra.Command{
	Use:   "release [environment]",
	Short: "Release an environment: Alethia stops managing it and destroys nothing",
	Long:  releaseLong,
	Args:  cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runProjectEnvRelease(cmd, args); err != nil {
			fail(err)
		}
	},
}

// runProjectEnvRelease resolves the project and the environment, asking for either on a terminal,
// then releases it.
func runProjectEnvRelease(cmd *cobra.Command, args []string) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	project, err := projectFromFlag(cmd, token)
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	env := ""
	if len(args) == 1 {
		env = strings.TrimSpace(args[0])
	}
	if env == "" {
		if !promptsEnabled() {
			return refusal(clierr.CodeInputRequired, "alethia project env list --project "+shellQuote(project),
				"name the environment to release: pass it as the argument")
		}
		if env, err = askReleaseEnvironment(client, project); err != nil {
			return err
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	return releaseEnvironment(ctx, printerFor(cmd), client, envReleaseOptions{
		Project:      project,
		Env:          env,
		Reason:       envReleaseReason,
		Out:          envReleaseOut,
		DownloadOnly: envReleaseDownloadOnly,
		Yes:          envReleaseYes,
		NoWait:       envReleaseNoWait,
		Timeout:      envReleaseTimeout,
	})
}

// askReleaseEnvironment asks which of the project's environments to release. A seam, so a test can
// answer it.
var askReleaseEnvironment = func(c envLister, project string) (string, error) {
	envs, err := c.ListEnvironments(project)
	if err != nil {
		return "", fmt.Errorf("failed to list environments: %w", err)
	}
	if len(envs) == 0 {
		return "", refusal(clierr.CodeNotFound, "", "%s", noEnvironmentsNote(project))
	}
	opts := make([]huh.Option[string], len(envs))
	for i, e := range envs {
		opts[i] = huh.NewOption(fmt.Sprintf("%s (%s, %s)", e.Name, e.Stage, strings.ToLower(e.Status)), e.Name)
	}
	var picked string
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().
			Title("Environment to release").
			Description("Alethia stops managing it. Nothing is destroyed.").
			Options(opts...).
			Value(&picked),
	)); err != nil {
		return "", err
	}
	return picked, nil
}

// releaseEnvironment downloads the bundle, writes it, and — unless only the download was asked for —
// confirms and releases, waiting for a person's approval when the control plane asks for one.
func releaseEnvironment(ctx context.Context, p *Printer, c releaseClient, o envReleaseOptions) error {
	// What nobody can be asked for is refused BEFORE anything is downloaded or written.
	if !o.DownloadOnly {
		if strings.TrimSpace(o.Reason) == "" && !promptsEnabled() {
			return refusal(clierr.CodeInputRequired, "", "--reason is required: say why the environment is released (it is recorded in the Activity log)")
		}
		if !o.Yes && !canPromptForm() {
			return errConfirmRequiresYes
		}
	}
	bundle, err := c.DownloadHandoverBundle(o.Project, o.Env)
	if err != nil {
		return err
	}
	path, err := writeHandoverBundle(bundle, o.Out)
	if err != nil {
		return err
	}
	p.Note(fmt.Sprintf("Wrote the handover bundle to %s: %d managed resource(s), sha256 %s. It holds the environment's state, which can contain secrets.",
		path, bundle.Resources, bundle.SHA256))
	if o.DownloadOnly {
		return p.Result(MutationResult{ID: o.Env, Kind: "environment", Action: ResultUnchanged, Object: handoverObject(path, bundle)},
			func(w io.Writer) {
				fmt.Fprintln(w, ui.FormatSuccess("Downloaded the handover bundle. Nothing was released."))
			})
	}

	reason := strings.TrimSpace(o.Reason)
	if reason == "" && promptsEnabled() {
		if reason, err = askLine("Why are you releasing it?", "Recorded in the Activity log. Do not include personal data."); err != nil {
			return err
		}
	}
	if reason == "" {
		return refusal(clierr.CodeInputRequired, "", "--reason is required: say why the environment is released (it is recorded in the Activity log)")
	}
	ref := bundle.Ref
	if ref == "" {
		return refusal(clierr.CodeInternal, "", "the control plane did not name the environment's project/environment reference, so the release cannot be confirmed")
	}
	if !o.Yes {
		if !canPromptForm() {
			return errConfirmRequiresYes
		}
		typed, err := askLine("Release "+ref+"?",
			fmt.Sprintf("Alethia stops managing it and destroys nothing: its %d resource(s) keep running, and billing, in your cloud. This cannot be undone.\nType %s to confirm.", bundle.Resources, ref))
		if err != nil {
			return err
		}
		if typed != ref {
			p.Note("Cancelled: the reference was not typed, so nothing was released.")
			return nil
		}
	}

	body := api.ReleaseRequest{Env: o.Env, Confirm: ref, Reason: reason, BundleSHA256: bundle.SHA256}
	resp, err := c.ReleaseEnvironment(o.Project, body)
	if err != nil {
		return err
	}
	if resp.Status == api.ReleaseStatusApprovalRequired {
		if resp, err = releaseAfterApproval(ctx, p, c, o, ref, body, resp); err != nil {
			return err
		}
	}
	if resp.Status != api.ReleaseStatusReleased {
		return refusal(clierr.CodeInternal, "", "the control plane answered the release with %q", resp.Status)
	}
	resources := 0
	if resp.Resources != nil {
		resources = *resp.Resources
	}
	return p.Result(MutationResult{ID: o.Env, Kind: "environment", Action: ResultUpdated, Object: resp}, func(w io.Writer) {
		fmt.Fprintln(w, ui.FormatSuccess(fmt.Sprintf(
			"Released %s. Alethia no longer manages it; its %d resource(s) keep running in your cloud.", ref, resources)))
	})
}

// releaseAfterApproval handles an `approval_required` answer: it prints where a person approves the
// release, and either stops there (exit 9) or waits for the decision and sends the release again.
func releaseAfterApproval(
	ctx context.Context,
	p *Printer,
	c releaseClient,
	o envReleaseOptions,
	ref string,
	body api.ReleaseRequest,
	resp *api.ReleaseResponse,
) (*api.ReleaseResponse, error) {
	if resp.Approval == nil {
		return nil, refusal(clierr.CodeInternal, "", "the control plane asked for an approval and named none")
	}
	a := *resp.Approval
	page := approvalPageURL(resp.ApprovePath, a.ID)
	p.Warn(fmt.Sprintf("Releasing %s needs a person's approval. Approve it at %s — the page must show a bundle digest starting %s.",
		ref, page, a.DigestPrefix))
	if o.NoWait || p.Mode.Agent {
		e := clierr.New(clierr.CodeApprovalRequired, fmt.Sprintf(
			"approval %s is waiting for a person to approve it at %s; nothing was released", a.ID, page))
		e.Hint = fmt.Sprintf("open %s, check the digest starts %s and approve it, then run %s", page, a.DigestPrefix,
			replayLine("alethia", "project", "env", "release", o.Env, "--project", o.Project, "--reason", body.Reason, "--yes"))
		e.Operation = approvalOp(a.ID)
		return nil, e
	}
	if _, err := awaitApprovalDecision(ctx, p, c, a, page, o.Timeout); err != nil {
		return nil, err
	}
	again, err := c.ReleaseEnvironment(o.Project, body)
	if err != nil {
		return nil, err
	}
	if again.Status != api.ReleaseStatusReleased {
		return nil, refusal(clierr.CodeApprovalInvalid, "run the command again to ask for a new approval",
			"approval %s was approved, but the release was answered %q; nothing was released", a.ID, again.Status)
	}
	return again, nil
}

// handoverObject is what the machine-readable result says about a written bundle.
func handoverObject(path string, b *api.HandoverBundle) map[string]any {
	return map[string]any{"bundle_path": path, "bundle_sha256": b.SHA256, "resources": b.Resources}
}

// writeHandoverBundle writes the bundle to out, or to the file name the control plane suggested in
// the current directory, readable only by its owner. It never overwrites a file: a second download
// is written beside the first by naming another --out.
func writeHandoverBundle(b *api.HandoverBundle, out string) (string, error) {
	path := strings.TrimSpace(out)
	if path == "" {
		path = b.FileName
	}
	if path == "" {
		path = "handover.tar.gz"
	}
	f, err := os.OpenFile(filepath.Clean(path), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return "", refusal(clierr.CodeAlreadyExists, "pass --out with another path",
				"%s already exists; the handover bundle is never written over a file", path)
		}
		return "", fmt.Errorf("failed to write the handover bundle: %w", err)
	}
	if _, err := f.Write(b.Bytes); err != nil {
		_ = f.Close()
		return "", fmt.Errorf("failed to write the handover bundle: %w", err)
	}
	if err := f.Close(); err != nil {
		return "", fmt.Errorf("failed to write the handover bundle: %w", err)
	}
	return path, nil
}

func init() {
	projectEnvReleaseCmd.Flags().StringVar(&envReleaseReason, "reason", "", "Why the environment is released; recorded in the Activity log (asked for on a terminal when omitted)")
	projectEnvReleaseCmd.Flags().StringVar(&envReleaseOut, "out", "", "Where to write the handover bundle (default: the suggested file name, in the current directory)")
	projectEnvReleaseCmd.Flags().BoolVar(&envReleaseDownloadOnly, "download-only", false, "Write the handover bundle and release nothing")
	projectEnvReleaseCmd.Flags().BoolVarP(&envReleaseYes, "yes", "y", false, "Skip typing project/environment to confirm (required with --no-input)")
	projectEnvReleaseCmd.Flags().BoolVar(&envReleaseNoWait, "no-wait", false, "When a person's approval is needed, print where to give it and exit 9 instead of waiting")
	projectEnvReleaseCmd.Flags().DurationVar(&envReleaseTimeout, "timeout", 0, "How long to wait for a person's approval (0 waits until it is decided or expires)")
	projectEnvCmd.AddCommand(projectEnvReleaseCmd)
}
