// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/manifest"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/names"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/spec"
)

// projectCreateSpec is what `project create` takes from a person, declared ONCE and rendered four
// ways: the flags below are generated from it, the form reads its titles and descriptions, the
// manifest keys are its ManifestKey column, and the docs table on project.mdx is generated from it.
//
// This is the command the programme was started over, and the first consumer of the kit. Before it,
// the seven flag usages were hand-typed here while the form's questions were hand-typed in the
// prompt helpers below — two lists nothing compared.
//
// The literal is DATA ONLY, which is measured rather than stylistic: see the pkg/spec package doc.
// docsProjectPage is the reference page `project create`'s field table lives on. It is the one big
// command that had NO fieldspec marker at all — its flag table on project.mdx was hand-written and
// outside every guard.
const docsProjectPage = "apps/docs/content/docs/reference/cli/project.mdx"

var projectCreateSpec = spec.Spec{
	Command: "alethia project create",
	Fields: []spec.Field{
		{Command: "alethia project create", Key: "name", Title: "Project name",
			Description: "What to call the project", Arg: "[name]", Required: true,
			ManifestKey: "project", Page: docsProjectPage},
		{Command: "alethia project create", Key: "region", Title: "Region",
			Description: "Cloud region to provision into (asked for on a terminal when omitted)",
			Flag:        "region", Required: true, EnvVar: "ALETHIA_REGION",
			ManifestKey: "cloud.region", Page: docsProjectPage},
		{Command: "alethia project create", Key: "account", Title: "Cloud account",
			Description: "Cloud account to link, by its LABEL or its id (asked for on a terminal when omitted)",
			Flag:        "cloud-account", Selector: "label", ManifestKey: "cloud.account", Page: docsProjectPage},
		{Command: "alethia project create", Key: "stage", Title: "Stage",
			Description: "Initial environment stage", Flag: "stage",
			Default: string(stageDevelopment), Options: "stages",
			ManifestKey: "stage", Page: docsProjectPage},
		{Command: "alethia project create", Key: "iac-version", Title: "OpenTofu version",
			Description: "OpenTofu version to pin (defaults server-side)", Flag: "iac-version",
			ManifestKey: "iac.version", Page: docsProjectPage},
		{Command: "alethia project create", Key: "placement", Title: "Placement",
			Description: "Placement of the default environment (default dedicated)",
			Flag:        "placement-mode", Options: "placements",
			ManifestKey: "placement", Page: docsProjectPage},
		{Command: "alethia project create", Key: fieldKeyInstanceType, Title: "Machine type",
			Description: instanceTypeDescription, Flag: fieldKeyInstanceType, Page: docsProjectPage},
		{Command: "alethia project create", Key: fieldKeyNodeSize, Title: "Node size",
			Description: nodeSizeDescription, Flag: fieldKeyNodeSize, Page: docsProjectPage},
		{Command: "alethia project create", Key: "template", Title: "Template",
			Description: "Start as the Create project page does: one production environment, with a template's components or blank (not with --from-scan)",
			Flag:        "template", Options: "templates", Page: docsProjectPage},
		{Command: "alethia project create", Key: "from-scan", Title: "From a scan",
			Description: "Start from the proposal of a finished repository scan, by its job id; repeat for more (not with --template)",
			Flag:        "from-scan", Repeated: true, Page: docsProjectPage},
		{Command: "alethia project create", Key: "idempotency-key", Title: "Idempotency key",
			Description: "A key of your choosing: repeating the create with the same key and the same values returns the project the first run made",
			Flag:        "idempotency-key", Page: docsProjectPage},
		{Command: "alethia project create", Key: "file", Title: "Manifest",
			Description: "alethia.yaml to take the values and the environment matrix from (the one in the current directory when present)",
			Flag:        "file", Shorthand: "f", Page: docsProjectPage},
		{Command: "alethia project create", Key: "no-manifest", Title: "Ignore the manifest",
			Description: "Do not read the alethia.yaml in this directory (refused together with --file)",
			Flag:        "no-manifest", Bool: true, Page: docsProjectPage},
	},
	// Derived from the generated enums rather than listed, so a new stage or placement mode reaches
	// the flag help, the refusal message and the docs table together.
	Options: map[string][]string{
		"stages":     environmentStages(),
		"placements": placementModes(),
		"templates":  createTemplates,
	},
}

// createTemplates are what `--template` takes: CREATE_STARTS in
// apps/console/lib/projects/create-templates.ts, which the create route validates against —
// the page's three templates, and `blank`, its empty project with one production environment.
// TestCreateTemplates_MatchTheConsole holds the two lists equal.
var createTemplates = []string{"standard", "ai", "custom", "blank"}

// projectCreateBinder holds the flag targets projectCreateSpec generated. Set in init().
var projectCreateBinder *spec.Binder

// projectCreatePrompt is the form adapter used by the shared resolver. It is a seam so command
// tests can answer a field by key; huh owns the destination pointer inside askLine, so merely
// stubbing the form runner can open an input but cannot supply its value.
var projectCreatePrompt = defaultProjectCreatePrompt

// defaultProjectCreatePrompt renders one unresolved project-create field through the existing
// project forms. Optional fields return an empty answer and fall through to their defaults.
func defaultProjectCreatePrompt(f spec.Field, token string) (string, error) {
	switch f.Key {
	case "name":
		return promptProjectName()
	case "region":
		return promptRegion()
	case "account":
		id, _ := selectCloudIdentity(token)
		return id, nil
	}
	return "", nil
}

// This is the command the programme was started over. The complaint, verbatim:
//
//	alethia project create boutique \
//	  --region <your-region> --cloud-identity-id <your-identity-id> \
//	  --env prod:production:dedicated \
//	  --env dev-1:development:namespace:boutique-dev-1
//
// A four-field colon tuple typed three times, with two opaque ids copied out of other
// commands' output. Three things changed, and the tuple and the id flag are GONE rather than
// kept beside their replacements:
//
//   - the environment matrix comes from `alethia.yaml` — or is ASKED FOR, one environment at
//     a time, from pickers built out of the generated enums, and the file those answers add
//     up to is printed back, so the answer to "what do I commit to my repo" is on screen;
//   - `--cloud-account` takes the account's LABEL (or its id), so the identity id never has to
//     be copied out of `alethia connector list`;
//   - a mis-typed rung or stage is refused HERE, against the same generated enum the
//     server's zod enum is generated from, instead of coming back as an opaque 400.
//
// What did not change: every question has a non-interactive answer, so `--no-input` still
// drives the whole command. TestHygCliProject_EveryLeafThatAsksCanBeScripted holds that.

var projectCreateCmd = &cobra.Command{
	Use:   "create [name]",
	Short: "Create a new project",
	Long: `Create a new project in the active organization: its record, its region and cloud account, and its environments. Nothing is built in your cloud account until you deploy.

Use it to start a project you will design step by step. Pass --region and --cloud-account, or
omit them on a terminal to be asked. The environment matrix — every environment and how it is
placed — comes from alethia.yaml when there is one (--file, or the file in the current
directory); omit it on a terminal and each environment is asked for in turn, then printed back
as the alethia.yaml that would produce the same project. --dry-run checks every input and prints
the request without sending it.

The cloud is the cloud of the account you link. A cloud this release does not offer is refused.

To create the project AND deploy it from the file in one step, use "alethia apply".`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}
		client := api.NewClient(token)
		b := projectCreateBinder

		// The positional is seeded as if it were a flag, so the resolver cannot tell
		// `project create boutique` and a `--name boutique` apart: both are the most explicit
		// thing the person did and must win the same rung.
		if len(args) == 1 {
			b.SetArg("name", strings.TrimSpace(args[0]))
		}

		m, manifestPath, err := manifestForCreate(b)
		if err != nil {
			fail(err)
		}
		// A file nobody named, read anyway, SAYS SO. Discovery is a convenience, and a convenience
		// that changes what gets created without appearing on screen is indistinguishable from the
		// command ignoring the arguments it was given. `apply` prints the same line for the same
		// reason. Human output only — prose in a `--output json` stream corrupts the document.
		if flagPath, _ := b.String("file"); flagPath == "" && manifestPath != "" {
			announceDiscoveredManifest(printer, outputFormat(cmd), manifestPath)
		}

		// The form is a source like any other, and the kit asks it only for what the flags, the
		// environment and the manifest left unset — in the ruled order. `ask` is
		// canPromptForm()'s answer through promptsEnabled(); a nil Prompt IS --no-input, so
		// there is no second predicate here and the hygiene guard that forbids one stays happy.
		src := spec.Sources{Env: os.LookupEnv, Manifest: m.Lookup}
		if promptsEnabled() {
			src.Prompt = func(f spec.Field) (string, error) {
				return projectCreatePrompt(f, token)
			}
		}

		values, err := spec.Resolve(b, src)
		if err != nil {
			// A MissingError names EVERY unresolved required field rather than the first, which
			// is what a scripted run needs: one round trip, not one per flag. The region is the
			// field that makes this matter — it is required and has no server-side default, so
			// before the kit a scripted run with no --region sent an empty region and the server
			// answered "Invalid request body".
			fail(err)
		}

		name := values.Get("name")
		region := values.Get("region")
		accountRef := values.Get("account")
		asked := values.Asked()

		// Refused BEFORE the account is resolved or anything is asked: both flags at once is a
		// typo-class mistake, and a machine type with no account names a SKU of no cloud in
		// particular — the server refuses both too, but only after a round trip.
		shape, err := nodeShapeFrom(values.Get(fieldKeyInstanceType), values.Get(fieldKeyNodeSize))
		if err != nil {
			fail(err)
		}
		if shape.InstanceType != "" && accountRef == "" {
			fail(refusal(clierr.CodeInvalidUsage, "alethia connector list",
				"--instance-type names one cloud's machine type, so it needs --cloud-account; use --node-size for a cloud-indifferent size"))
		}

		// The shorthand — a template or finished scans — makes the Create project page's project:
		// one production environment, shaped by the template or the scans' proposal. So it takes no
		// matrix, placement or node shape, and a stage other than production is refused here rather
		// than after a round trip.
		template := values.Get("template")
		fromScans, _ := b.Strings("from-scan")
		shorthand := template != "" || len(fromScans) > 0
		// On a terminal, with nothing yet saying what the project holds, the form asks what to
		// start from, as the page does: a template, blank, finished scans, or environments one by one.
		if !shorthand && promptsEnabled() && (m == nil || len(m.Environments) == 0) &&
			shape.InstanceType == "" && shape.NodeSize == nil &&
			values.Origin("placement") != spec.FromFlag && values.Origin("stage") != spec.FromFlag {
			if template, fromScans, err = askCreateStart(); err != nil {
				fail(err)
			}
			shorthand = template != "" || len(fromScans) > 0
			asked = asked || shorthand
		}
		if shorthand {
			if err := shorthandConflict(template, fromScans, values, shape, m); err != nil {
				fail(err)
			}
		}

		identity, err := resolveCloudIdentityID(client, accountRef)
		if err != nil {
			fail(err)
		}

		// The matrix is the one thing the flags cannot say: it is a list of records, and a flag
		// is a scalar. So it comes from the file, or from the form, or the server creates its
		// default pair.
		var environments []api.EnvironmentSpec
		matrixAsked := false
		// fileRef is the path only when the file is what SUPPLIED the matrix, so the replay names
		// `--file` exactly when running the line without it would produce a different project.
		fileRef := ""
		if shorthand {
			// The template or the scans say what the project holds; there is no matrix to ask for.
		} else if m != nil && len(m.Environments) > 0 {
			environments = m.EnvironmentSpecs()
			fileRef = manifestPath
		} else if promptsEnabled() {
			if environments, err = promptEnvMatrix(
				"Otherwise the server creates its default Production + Preview pair"); err != nil {
				fail(err)
			}
			matrixAsked = len(environments) > 0
		}

		params := api.CreateProjectParams{
			ProjectName:     name,
			Region:          region,
			CloudIdentityID: identity,
			Stage:           values.Get("stage"),
			IacVersion:      values.Get("iac-version"),
			Placement:       values.Get("placement"),
			Environments:    environments,
			NodeShape:       shape,
			Template:        template,
			FromScans:       fromScans,
			IdempotencyKey:  values.Get("idempotency-key"),
		}
		if shorthand {
			params.Stage = string(stageProduction)
			params.Placement = ""
		}
		// `--stage` and `--placement-mode` describe the DEFAULT environment, and a matrix's first
		// entry IS the default environment, so when only one of them speaks the matrix is the more
		// specific statement and the top-level fields are taken from it. That keeps a form-declared
		// matrix and a file-declared one putting the same bytes on the wire.
		//
		// AN EXPLICIT FLAG STILL WINS, which the first cut got wrong: it took the matrix
		// unconditionally, so `--file x.yaml --stage production` sent `development` because that is
		// what `environments[0]` said — silently, and contradicting project.mdx's own "a flag
		// overrides the file for one run". The resolver already records WHERE each value came from,
		// which is what `Origin` is for, so the question is answerable rather than guessable.
		if len(environments) > 0 {
			if values.Origin("stage") != spec.FromFlag {
				params.Stage = environments[0].Stage
			}
			if values.Origin("placement") != spec.FromFlag {
				params.Placement = environments[0].PlacementMode
			}
		}
		outFmt := outputFormat(cmd)
		if err := runProjectCreate(client, printerFor(cmd), params, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(err)
		}
		if matrixAsked {
			printManifestReplay(printer.Err, outFmt, params, accountRef)
			return
		}
		printReplay(printer.Err, outFmt, asked, createReplayArgs(params, accountRef, fileRef)...)
	},
}

// shorthandConflict refuses what a template or scans cannot be combined with: each other, an
// environment matrix, a placement, a node shape, and a stage other than production. A manifest
// names a stage and a placement only through its environments (designfile Manifest.Lookup), so the
// matrix refusal is also what keeps a manifest's stage from being overridden in silence. The server
// refuses the same (apps/console/lib/validations/cli-request-bodies.ts); saying it here saves the
// round trip and names the flag.
func shorthandConflict(template string, fromScans []string, values spec.Values, shape api.ProjectNodeShape, m *manifest.Manifest) error {
	switch {
	case template != "" && len(fromScans) > 0:
		return refusal(clierr.CodeInvalidUsage, "", "--template and --from-scan each say what the project starts from: pass one")
	case m != nil && len(m.Environments) > 0:
		return refusal(clierr.CodeInvalidUsage, "",
			"a template or scans make one production environment, so they take no environment matrix: pass --no-manifest, or leave them out and use the file")
	case values.Origin("placement") == spec.FromFlag:
		return refusal(clierr.CodeInvalidUsage, "", "a template or scans place their one environment themselves: drop --placement-mode")
	case shape.InstanceType != "" || shape.NodeSize != nil:
		return refusal(clierr.CodeInvalidUsage, "", "a template or scans size their cluster themselves: drop --instance-type and --node-size")
	case values.Origin("stage") == spec.FromFlag && values.Get("stage") != string(stageProduction):
		return refusal(clierr.CodeInvalidUsage, "", "a template or scans make one production environment: drop --stage or pass --stage production")
	}
	return nil
}

// announceDiscoveredManifest says that a manifest nobody named was read.
//
// In the table format the line is written with the project card, on stdout, where it has always
// been. In json and csv, stdout is a document a program parses, so the line goes to stderr: it
// used to be dropped there, which left a scripted run with no sign that a file had shaped it.
func announceDiscoveredManifest(p *Printer, format, path string) {
	line := fmt.Sprintf("Reading %s from this directory (--no-manifest ignores it)", path)
	if format != ui.FormatTable {
		p.Progress(line)
		return
	}
	fmt.Fprintln(p.Out, ui.MutedStyle.Render(ui.SymbolPoint+" "+line))
}

// manifestForCreate finds the manifest `project create` reads: --file when passed (and then it
// must exist), else alethia.yaml in the current directory when there is one, else nothing.
//
// It is normalised and validated here, with no component schema — `project create` creates the
// project and its environments and leaves components to `alethia apply`, so the only rules that
// apply are the ones the create route itself enforces.
// It returns the PATH it read alongside the manifest, because the replay line has to name it:
// a run whose matrix came from a file and whose name was asked for prints "same result, without
// the questions" over a command with no --file in it, which reproduces the server's default
// environment pair instead of the file's matrix.
func manifestForCreate(b *spec.Binder) (*manifest.Manifest, string, error) {
	path, _ := b.String("file")
	explicit := path != ""
	ignore, _ := b.Bool("no-manifest")
	if ignore {
		// THE OPT-OUT, and the reason it exists. Discovery is what makes `alethia project create`
		// in a checked-out repository do the right thing with no arguments, so it stays — but a
		// scripted `project create svc-7 --region eu-west-1 --cloud-account acct --no-input` run
		// from a tree that happens to hold an example alethia.yaml would take that file's
		// environments, or fail naming a file the caller never mentioned, and before this flag
		// there was no way to say "read none".
		if explicit {
			return nil, "", refusal(clierr.CodeInvalidUsage, "",
				"--file names a manifest and --no-manifest says to read none: pass one")
		}
		return nil, "", nil
	}
	if path == "" {
		found, ok := manifest.Find(".")
		if !ok {
			return nil, "", nil
		}
		path = found
	}
	m, err := manifest.Load(path)
	if err != nil {
		return nil, "", clierr.Wrap(clierr.CodeValidationFailed, err)
	}
	m.Normalize()
	// RequireDedicated: `project create` is the front door that brings a project's first Fabric
	// into being, which is exactly the case the server applies that rule to.
	if err := m.Validate(manifest.Rules{
		Stages:           environmentStages(),
		Placements:       placementModes(),
		RequireDedicated: true,
	}); err != nil {
		if !explicit {
			// A file nobody asked for, refused. Saying so is the difference between "your command
			// is wrong" and "the directory you ran in holds a broken file" — a scripted caller
			// that never passed `--file` would otherwise read this as a defect in its invocation.
			return nil, "", clierr.Wrap(clierr.CodeValidationFailed,
				fmt.Errorf("%s in this directory was read because no --file was given, and it cannot be used: %w", path, err))
		}
		return nil, "", clierr.Wrap(clierr.CodeValidationFailed, err)
	}
	return m, path, nil
}

// createReplayArgs renders the `project create` that would have produced this project.
//
// It takes the SENT params rather than a hand-picked subset of them, because a replay line is
// only worth printing if running it reproduces the run: --stage, --placement-mode and
// --iac-version each change the project that comes out, and a line that dropped them invited
// the reader to commit a command that creates a `development` project on the server's default
// placement with an unpinned OpenTofu version.
//
// It prefers the LABEL the caller (or the picker) used over the resolved identity id, because a
// replay line carrying a UUID is the thing this command exists to stop printing. The id appears
// only when that is all we have — the picker returns one — and `--cloud-account` takes it too.
func createReplayArgs(params api.CreateProjectParams, accountRef, fileRef string) []string {
	args := []string{"alethia", "project", "create", params.ProjectName}
	if fileRef != "" {
		// The matrix came from the file, and a list of records has no flag spelling — so a replay
		// line without it reproduces the SERVER's default environment pair, not the project that
		// was just made. `--file` is named even when it is the discovered ./alethia.yaml, because
		// the line is meant to be pasted into a script that runs in some other directory.
		args = append(args, "--file", fileRef)
	}
	if params.Region != "" {
		args = append(args, "--region", params.Region)
	}
	switch {
	case accountRef != "":
		args = append(args, "--cloud-account", accountRef)
	case params.CloudIdentityID != "":
		args = append(args, "--cloud-account", params.CloudIdentityID)
	}
	if params.Stage != "" {
		args = append(args, "--stage", params.Stage)
	}
	if params.Placement != "" {
		args = append(args, "--placement-mode", params.Placement)
	}
	if params.IacVersion != "" {
		args = append(args, "--iac-version", params.IacVersion)
	}
	if params.Template != "" {
		args = append(args, "--template", params.Template)
	}
	for _, id := range params.FromScans {
		args = append(args, "--from-scan", id)
	}
	// The node shape changes the project that comes out (#5266), so a replay without it would
	// reproduce the catalog default instead of the shape that was asked for.
	return append(args, nodeShapeArgs(params.NodeShape)...)
}

// manifestFromCreate renders the create that just ran as the alethia.yaml that reproduces it.
//
// This is the replay for a run that declared a matrix through the form: a list of records has no
// flag spelling, so the thing a person commits is the file, and `alethia apply` reads it.
func manifestFromCreate(params api.CreateProjectParams, accountRef string) *manifest.Manifest {
	account := accountRef
	if account == "" {
		account = params.CloudIdentityID
	}
	m := &manifest.Manifest{
		Project:      params.ProjectName,
		Cloud:        manifest.Cloud{Account: account, Region: params.Region},
		IaC:          manifest.IaC{Version: params.IacVersion},
		Environments: manifest.FromEnvironmentSpecs(params.Environments),
	}
	// The node shape (#5266) has no scalar key in the file: it is the dedicated environments'
	// cluster component, which is what `apply` creates the cluster row from.
	withNodeShape(m, params.NodeShape)
	return m
}

// printManifestReplay prints the file a form-declared matrix adds up to, under the same
// conditions printReplay applies: only after questions were asked, and only on human output.
func printManifestReplay(out io.Writer, format string, params api.CreateProjectParams, accountRef string) {
	if format != ui.FormatTable {
		return
	}
	data, err := manifest.Render(manifestFromCreate(params, accountRef))
	if err != nil {
		return
	}
	fmt.Fprintln(out, ui.MutedStyle.Render("Same result, without the questions — save this as "+manifest.FileName+" and run `alethia apply`:"))
	for _, line := range strings.Split(strings.TrimRight(string(data), "\n"), "\n") {
		fmt.Fprintln(out, ui.MutedStyle.Render("  "+line))
	}
}

// promptEnvMatrix asks for the environment matrix one environment at a time and returns it as
// the wire shape — the same shape a manifest's environments render to, so the form and the file
// are one spec with two entry points rather than two grammars.
//
// declineNote says what NOT declaring a matrix leaves you with, and it is a parameter because the
// two callers give different answers. `project create` posts no environments and the server seeds
// its Production + Preview pair; `up` writes a manifest whose fallback is one environment at the
// chosen stage, and `apply` then creates exactly that. Sharing one sentence meant `up` promised a
// preview environment it never created.
func promptEnvMatrix(declineNote string) ([]api.EnvironmentSpec, error) {
	if err := requireInteractiveForm(); err != nil {
		return nil, err
	}
	declare, err := askYesNo("Declare the environment matrix now?", declineNote)
	if err != nil {
		return nil, err
	}
	if !declare {
		return nil, nil
	}

	var specs []api.EnvironmentSpec
	seen := map[string]bool{}
	for {
		a := envAnswers{}
		if err := askEnvironmentSpec(&a, len(specs) == 0); err != nil {
			return nil, err
		}
		// Reported while the person is still answering rather than after the last question,
		// against the same normalisation the server's uniqueness applies.
		key := names.NormalizeEnvironmentName(a.Name)
		if seen[key] {
			return nil, refusal(clierr.CodeValidationFailed, "", "the matrix lists %q twice", a.Name)
		}
		seen[key] = true
		specs = append(specs, envSpecFrom(a, len(specs) == 0))

		var summary []string
		for _, s := range specs {
			summary = append(summary, fmt.Sprintf("%s (%s, %s)", s.Name, s.Stage, s.PlacementMode))
		}
		more, err := askYesNo("Add another environment?", "So far: "+strings.Join(summary, "  "))
		if err != nil {
			return nil, err
		}
		if !more {
			return specs, nil
		}
	}
}

// promptProjectName asks for the project's name when it was not passed as the argument.
func promptProjectName() (string, error) {
	if err := requireInteractiveForm(); err != nil {
		return "", err
	}
	name, err := askLine("Project name", "The app this infrastructure belongs to, e.g. boutique")
	if err != nil {
		return "", err
	}
	if name == "" {
		return "", refusal(clierr.CodeValidationFailed, "", "a project name is required")
	}
	return name, nil
}

// askCreateStart is the form's "Start from" question. A seam, so command tests can answer it.
var askCreateStart = defaultAskCreateStart

// startEnvironments, startScans: the two "Start from" answers that are not a template.
const (
	startEnvironments = "environments"
	startScans        = "scans"
)

// defaultAskCreateStart asks what the project starts from: one of createTemplates, the proposal of
// finished repository scans (their job ids, as `alethia scan` printed them), or environments asked
// one by one (an empty answer: the command's own matrix questions follow).
func defaultAskCreateStart() (string, []string, error) {
	if err := requireInteractiveForm(); err != nil {
		return "", nil, err
	}
	options := []huh.Option[string]{huh.NewOption("Environments, asked one by one", startEnvironments)}
	for _, t := range createTemplates {
		options = append(options, huh.NewOption(createStartLabel(t), t))
	}
	options = append(options, huh.NewOption("Finished repository scans", startScans))
	chosen := startEnvironments
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().Title("Start from").Options(options...).Value(&chosen),
	)); err != nil {
		return "", nil, formError(err)
	}
	return resolveCreateStart(chosen, func() (string, error) {
		return askLine("Scan job ids", "The job id of each finished scan, separated by spaces or commas")
	})
}

// resolveCreateStart turns the "Start from" answer into a template or scans: nothing for
// environments asked one by one, the ids `askIDs` reads for scans, else the template itself.
func resolveCreateStart(chosen string, askIDs func() (string, error)) (string, []string, error) {
	switch chosen {
	case startEnvironments:
		return "", nil, nil
	case startScans:
		line, err := askIDs()
		if err != nil {
			return "", nil, err
		}
		ids := strings.FieldsFunc(line, func(r rune) bool { return r == ',' || r == ' ' })
		if len(ids) == 0 {
			return "", nil, refusal(clierr.CodeValidationFailed, "", "name at least one scan job id")
		}
		return "", ids, nil
	}
	return chosen, nil, nil
}

// createStartLabel is how the form names a `--template` value.
func createStartLabel(t string) string {
	switch t {
	case "standard":
		return "Standard template"
	case "ai":
		return "AI template"
	case "custom":
		return "Custom template"
	case "blank":
		return "Blank: one production environment"
	}
	return t
}

// promptRegion asks for the project's region when it wasn't passed (TTY only).
//
// An empty answer is NOT refused here the way an empty project name is: the server's own
// error for a missing region names the field, and refusing locally would turn a dismissed
// form into a message about a flag the person was in the middle of answering.
func promptRegion() (string, error) {
	if err := requireInteractiveForm(); err != nil {
		return "", err
	}
	return askLine("Region", "The cloud region to provision into (e.g. eu-west-1)")
}

// projectCreateRequest is what `project create` sends, as the dry run reports it. The keys are the
// ones POST /api/cli/projects reads.
type projectCreateRequest struct {
	ProjectName     string                `json:"project_name"`
	Region          string                `json:"region"`
	CloudIdentityID string                `json:"cloud_identity_id,omitempty"`
	Stage           string                `json:"stage,omitempty"`
	IacVersion      string                `json:"iac_version,omitempty"`
	PlacementMode   string                `json:"placement_mode,omitempty"`
	Environments    []api.EnvironmentSpec `json:"environments,omitempty"`
	api.ProjectNodeShape
	Template  string   `json:"template,omitempty"`
	FromScans []string `json:"from_scans,omitempty"`
}

// runProjectCreate creates the project and reports it: the project's card for a person, one
// result for a program. On a dry run nothing is sent and the result carries the request.
func runProjectCreate(c apiClient, p *Printer, params api.CreateProjectParams, dryRun bool) error {
	if dryRun {
		request := projectCreateRequest{
			ProjectName: params.ProjectName, Region: params.Region,
			CloudIdentityID: params.CloudIdentityID, Stage: params.Stage,
			IacVersion: params.IacVersion, PlacementMode: params.Placement,
			Environments: params.Environments, ProjectNodeShape: params.NodeShape,
			Template: params.Template, FromScans: params.FromScans,
		}
		return p.Result(MutationResult{
			ID: params.ProjectName, Kind: "project", Action: ResultCreated, DryRun: true,
			Object: map[string]projectCreateRequest{"request": request},
		}, func(w io.Writer) {
			fmt.Fprintln(w, ui.MutedStyle.Render(fmt.Sprintf(
				"Would create project %s in %s. Nothing was sent.", params.ProjectName, params.Region)))
		})
	}
	project, err := c.CreateProject(params)
	if errors.Is(err, api.ErrConsoleTooOld) {
		return consoleTooOld(params, project)
	}
	if err != nil {
		return projectCreateError(err)
	}
	if project == nil {
		return errAnswerLacks("project", "alethia project list")
	}
	var object any = project
	if project.CreatedFrom != nil {
		object = createdFromScans{Project: project, Shorthand: project.CreatedFrom}
	}
	if err := p.Result(MutationResult{ID: project.ID, Kind: "project", Action: ResultCreated, Object: object},
		func(w io.Writer) { _ = renderProjectCard(w, ui.FormatTable, project) }); err != nil {
		return err
	}
	// Scans whose proposal did not attach leave an empty project: say so, and where to propose from
	// them, rather than let the card read as the finished project.
	if len(params.FromScans) > 0 && project.CreatedFrom != nil && project.CreatedFrom.ProposalID == nil {
		p.Progress(fmt.Sprintf("The scans' proposal was not attached to %s: open its Architecture page in the console and propose from the scans there.", project.ProjectName))
	}
	return nil
}

// createdFromScans is the json answer of a shorthand create: the project, and what the console
// honoured of the template or the scans (`proposal_id` included).
type createdFromScans struct {
	*api.Project
	Shorthand *api.CreateShorthand `json:"shorthand"`
}

// consoleTooOld is the refusal for a console that did not confirm the template or the scans: it
// predates them, so the project it made is not the one asked for. Exit 14, as for any version
// mismatch. When the console answered with a project, that project EXISTS: the error says so, names
// it in the message and in `created`, and says what to do with it.
func consoleTooOld(params api.CreateProjectParams, made *api.Project) error {
	asked := "--template " + params.Template
	if len(params.FromScans) > 0 {
		asked = "--from-scan"
	}
	if made == nil || made.ID == "" {
		return refusal(clierr.CodeConsoleTooOld, "update the console, or create without "+asked,
			"the console did not confirm %s: it is older than this CLI", asked)
	}
	e := refusal(clierr.CodeConsoleTooOld,
		fmt.Sprintf("delete it with `alethia project delete %s`, or keep it and finish it in the console; update the console to create with %s", made.ID, asked),
		"the console did not confirm %s: it is older than this CLI, and it created a plain project %s (%s) instead", asked, made.ProjectName, made.ID)
	e.Created = &clierr.Created{Kind: "project", ID: made.ID, Name: made.ProjectName}
	return e
}

// cloudNotOfferedSentence is how the control plane's refusal of a cloud it does not offer ends:
// "<Cloud> is not available in this release." (CloudNotOfferedError in
// apps/console/lib/cloud-providers/availability.ts).
const cloudNotOfferedSentence = "is not available in this release."

// projectCreateError classifies a failed create.
//
// One refusal is recognised by its sentence: a project on a cloud this release does not offer.
// The control plane says so in one sentence, and that sentence is what the person is shown — not
// wrapped, and not followed by a status. It is recognised by the sentence rather than by the
// status because the route has answered it with more than one: a server fault today, a client
// error once the route maps it. Either way it is a refusal of the input, so it exits as one, and
// the hint names the clouds that are offered.
//
// Anything else keeps the class the control plane's answer gave it.
func projectCreateError(err error) error {
	var apiErr *api.APIError
	if errors.As(err, &apiErr) && strings.HasSuffix(strings.TrimSpace(apiErr.Message), cloudNotOfferedSentence) {
		e := refusal(clierr.CodeValidationFailed,
			"this release offers "+enabledCloudList()+": link an account on one of them and pass it with --cloud-account",
			"%s", strings.TrimSpace(apiErr.Message))
		e.HTTPStatus = apiErr.StatusCode
		e.RequestID = apiErr.RequestID
		e.Cause = err
		return e
	}
	return fmt.Errorf("failed to create project: %w", err)
}

// renderProjectCard renders a single project as a Field/Value card (table/csv) or the typed
// object (json).
func renderProjectCard(out io.Writer, format string, p *api.Project) error {
	provider := ui.SymbolDash
	if p.CloudProvider != "" {
		provider = strings.ToUpper(p.CloudProvider)
	}
	rows := [][]string{
		{"Project", p.ProjectName},
		{"Slug", ui.OrDash(p.Slug)},
		{"Status", p.Status},
		{"Provider", provider},
		{"Region", p.Region},
		{"Env", p.EnvironmentStage},
		{"IaC", p.IacVersion},
		{"ID", p.ID},
	}
	return ui.RenderCard(out, format, "alethia · project", rows, p)
}

func init() {
	// The seven hand-written registrations these replace each repeated a usage string the form also
	// held, in a different file, with nothing comparing them. Generating them makes "anything a form
	// can ask, a flag can set" true by construction rather than by assertion.
	projectCreateBinder = spec.RegisterFlags(projectCreateCmd, projectCreateSpec)
	addDryRunFlag(projectCreateCmd)
	projectCmd.AddCommand(projectCreateCmd)
}
