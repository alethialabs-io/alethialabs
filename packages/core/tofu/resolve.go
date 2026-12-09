// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package tofu

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	goversion "github.com/hashicorp/go-version"
	"github.com/hashicorp/hcl/v2"
	"github.com/hashicorp/hcl/v2/hclparse"
	"github.com/zclconf/go-cty/cty"

	"github.com/alethialabs-io/alethialabs/packages/core/compat"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The engine resolver (IAC-P2d, docs/design/iac-engine-selection.md §2–§4). It decides, per job,
// which OpenTofu release runs an environment's root module, and says why:
//
//  1. pin              — the environment's engine_pin (the owner's explicit choice)
//  2. version_file     — `.opentofu-version` in the root module
//  3. required_version — the root module's own version constraints
//  4. default / held   — the catalog default, or the engine that last applied the environment
//
// then the ratchet: an environment is never run on an engine older than the one that last wrote
// its state.
//
// HOW STEP 3 READS A MODULE, and why it is not "intersect every required_version". §10 O8 asked
// this unit to read upstream before building this branch. OpenTofu v1.12 and v1.13
// (internal/configs/diagnostics.go, checkVersionRequirements) check, file by file, every
// `language { compatible_with { opentofu = "…" } }` block and every `terraform { required_version }`
// in a `.tofu` file, and a module is compatible only when every one of them admits the running
// version: that is an intersection, so O8's default stands and the language block does not replace
// required_version. But the same function SKIPS `required_version` in a `.tf` file, which it reads
// as a constraint on OpenTofu's predecessor. Releases before 1.12 do honour a `.tf`
// required_version (merged across files, an override file's replacing the rest), and cannot parse a
// top-level `language` block at all. So whether a constraint applies depends on the release being
// tried, and admits() asks the question per candidate, as the release itself would.
//
// The resolver is a pure function of its input plus a parse-only read of the module directory: it
// never evaluates an expression, never runs `tofu`, never touches the network.

// Resolution steps (Resolution.Step).
const (
	StepPin             = "pin"
	StepVersionFile     = "version_file"
	StepRequiredVersion = "required_version"
	StepDefault         = "default"
	StepHeld            = "held"
	// StepPlan is an apply that carries out a saved plan: it runs the plan's engine, exactly.
	StepPlan = "plan"
)

// Refusal codes (ResolveError.Code). Stable: they are the scan finding's `rule` too.
const (
	CodeEngineDenied          = "engine_denied"
	CodeEngineUnsatisfiable   = "engine_unsatisfiable"
	CodeEngineVersionFile     = "engine_version_file"
	CodeEngineRatchetConflict = "engine_ratchet_conflict"
	// CodeEnginePin is a pin that is not one exact version. The console's CHECK constraint on
	// project_environments.engine_pin makes it unreachable from the console; it exists so a
	// hand-built snapshot is refused with a reason rather than run on a guess.
	CodeEnginePin = "engine_pin"
)

// Warning codes and levels (EngineWarning).
const (
	WarnEngineEOL      = "engine_eol"
	WarnEngineFlagged  = "engine_flagged"
	WarnEngineUnlisted = "engine_unlisted"
	WarnEngineRaised   = "engine_raised"

	LevelWarning = "warning"
	LevelNotice  = "notice"
)

// VersionFileName is the per-module engine file step 2 reads. `.terraform-version` and
// `.tool-versions` are deliberately not read (ruling Q1).
const VersionFileName = ".opentofu-version"

// languageBlockSince is the first OpenTofu release that reads a top-level `language` block, and
// the first that ignores `required_version` in a `.tf` file.
var languageBlockSince = goversion.Must(goversion.NewVersion("1.12.0"))

// ResolveInput is everything the resolver reads besides the module directory's files.
type ResolveInput struct {
	// ModuleDir is the root module the job will run.
	ModuleDir string
	// DisplayDir names the module directory in reasons and messages ("infra/prod"). Empty means
	// "the root module": a runner temp path means nothing to the person reading the job.
	DisplayDir string
	// Selection is the snapshot's iac_engine (nil on a pre-P2 snapshot).
	Selection *types.EngineSelection
	// Catalog is the opentofu engine catalog (compat.MustLoad().OpenTofu()).
	Catalog compat.EngineCatalog
	// Now decides end of support; injected so tests are deterministic.
	Now time.Time
}

// Resolution is the resolver's answer for one job.
type Resolution struct {
	// Requested is the version the deciding step yielded, before the ratchet.
	Requested string `json:"requested"`
	// Resolved is the version the job runs: Requested, or last_applied when the ratchet raised it.
	Resolved string `json:"resolved"`
	// Step is the deciding step: pin | version_file | required_version | default | held | plan.
	Step string `json:"step"`
	// Reason is the one-line why, shown on the run page, over MCP and sealed in the receipt.
	Reason string `json:"reason"`
	// Raised is true when the ratchet moved Requested up to last_applied.
	Raised bool `json:"raised,omitempty"`
	// Warnings are the non-blocking findings about the resolved engine, in a stable order.
	Warnings []EngineWarning `json:"warnings,omitempty"`
}

// EngineWarning is one non-blocking finding about the resolved engine.
type EngineWarning struct {
	// Code is stable: engine_eol | engine_flagged | engine_unlisted | engine_raised.
	Code string `json:"code"`
	// Level is "warning" (shown with a warning badge, audited) or "notice" (shown, not audited).
	Level string `json:"level"`
	// Message is the user-facing sentence.
	Message string `json:"message"`
}

// ResolveError is a refusal the resolver can explain; Code is stable, Message is the user-facing text.
type ResolveError struct {
	Code    string // engine_denied | engine_unsatisfiable | engine_version_file | engine_ratchet_conflict | engine_pin
	File    string // module-relative file, when one is to blame
	Message string
}

// Error returns the user-facing message.
func (e *ResolveError) Error() string { return e.Message }

// exactVersionRe is one exact OpenTofu version, an optional prerelease included (the shape the
// project_environments CHECK constraints admit).
var exactVersionRe = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$`)

// parseExact parses one exact version, accepting a leading "v" and surrounding whitespace. It
// returns the normalized string ("1.12.13") and the parsed version.
func parseExact(raw string) (string, *goversion.Version, bool) {
	s := normalizeVersion(raw)
	if !exactVersionRe.MatchString(s) {
		return "", nil, false
	}
	v, err := goversion.NewVersion(s)
	if err != nil {
		return "", nil, false
	}
	return s, v, true
}

// Resolve applies the precedence (§2.2–§2.4) and the ratchet (§3.4). It returns a *ResolveError
// for every refusal.
func Resolve(in ResolveInput) (Resolution, error) {
	cat := in.Catalog
	dir := in.DisplayDir
	if dir == "" {
		dir = "the root module"
	}

	var last string
	var lastV *goversion.Version
	if in.Selection != nil && in.Selection.LastApplied != nil && strings.TrimSpace(*in.Selection.LastApplied) != "" {
		s, v, ok := parseExact(*in.Selection.LastApplied)
		if !ok {
			// The console's CHECK constraint keeps this unreachable; a value we cannot compare
			// cannot hold anything, and guessing would risk the downgrade the ratchet exists for.
			return Resolution{}, &ResolveError{Code: CodeEnginePin, Message: fmt.Sprintf("This environment's last-applied OpenTofu version, %q, is not an exact version, so Alethia cannot tell which engines are safe to run it with.", *in.Selection.LastApplied)}
		}
		last, lastV = s, v
	}

	res, err := decide(in, dir, last, lastV)
	if err != nil {
		return Resolution{}, err
	}

	// The ratchet (§3.4): steps 1 and 2 are taken as written, then raised, never refused.
	if lastV != nil && (res.Step == StepPin || res.Step == StepVersionFile) {
		if reqV, err := goversion.NewVersion(res.Requested); err == nil && reqV.LessThan(lastV) {
			res.Resolved = last
			res.Raised = true
			res.Reason += fmt.Sprintf(" — raised from %s: this environment was last applied with %s, and Alethia never applies an older engine", res.Requested, last)
		}
	}

	if rule, denied := cat.Denied(res.Resolved); denied {
		return Resolution{}, deniedError(res.Resolved, rule, cat.Default)
	}
	res.Warnings = engineWarnings(cat, res, in.Now)
	return res, nil
}

// decide runs the four precedence steps and returns the first answer, before the ratchet.
func decide(in ResolveInput, dir, last string, lastV *goversion.Version) (Resolution, error) {
	cat := in.Catalog

	// Step 1: the pin.
	if in.Selection != nil && in.Selection.Pin != nil && strings.TrimSpace(*in.Selection.Pin) != "" {
		pin, _, ok := parseExact(*in.Selection.Pin)
		if !ok {
			return Resolution{}, &ResolveError{Code: CodeEnginePin, Message: fmt.Sprintf("The OpenTofu pin on this environment, %q, is not one exact version, such as %s.", *in.Selection.Pin, cat.Default)}
		}
		return Resolution{Requested: pin, Resolved: pin, Step: StepPin, Reason: "pinned on this environment"}, nil
	}

	// Step 2: .opentofu-version.
	if v, found, err := readVersionFile(in.ModuleDir, dir, cat.Default); err != nil {
		return Resolution{}, err
	} else if found {
		return Resolution{Requested: v, Resolved: v, Step: StepVersionFile, Reason: "from " + VersionFileName + " in " + dir}, nil
	}

	// Step 3: the module's own constraints.
	mod, err := readConstraints(in.ModuleDir)
	if err != nil {
		return Resolution{}, err
	}
	if mod.any() {
		return decideFromConstraints(cat, mod, last, lastV)
	}

	// Step 4: held, or the default.
	if lastV != nil {
		reason := "the engine that last applied this environment"
		if !SameVersion(last, cat.Default) {
			reason += "; Alethia's default is now " + cat.Default
		}
		return Resolution{Requested: last, Resolved: last, Step: StepHeld, Reason: reason}, nil
	}
	return Resolution{Requested: cat.Default, Resolved: cat.Default, Step: StepDefault, Reason: "Alethia's default for new environments"}, nil
}

// decideFromConstraints is step 3 (§2.3, §2.4, §3.4): hold an applied environment on its engine
// when the module admits it, else the newest admitted release, else refuse.
func decideFromConstraints(cat compat.EngineCatalog, mod moduleConstraints, last string, lastV *goversion.Version) (Resolution, error) {
	if lastV != nil && mod.admits(lastV) {
		c, file := mod.describe(lastV)
		return Resolution{
			Requested: last, Resolved: last, Step: StepRequiredVersion,
			Reason: fmt.Sprintf("from required_version %q in %s: keeps %s, the engine that last applied this environment", c, file, last),
		}, nil
	}

	chosen, chosenV, ok := mod.newestAdmitted(cat)
	if !ok {
		c, file := mod.describe(nil)
		return Resolution{}, &ResolveError{
			Code: CodeEngineUnsatisfiable, File: file,
			Message: fmt.Sprintf("No OpenTofu release satisfies required_version %q in %s. The newest OpenTofu Alethia knows is %s. If this constraint was written for Terraform, add a .tofu file with the same name that states an OpenTofu constraint (OpenTofu reads it instead of the .tf file), or, on OpenTofu 1.12 and later, state the engine constraint in a language block.", c, file, newestKnown(cat)),
		}
	}
	if lastV != nil && chosenV.LessThan(lastV) {
		c, file := mod.describe(lastV)
		return Resolution{}, &ResolveError{
			Code: CodeEngineRatchetConflict, File: file,
			Message: fmt.Sprintf("This environment was last applied with OpenTofu %s, and required_version %q in %s allows no version at or above it. Alethia never applies an environment with an older engine than the one that last applied it. Change required_version to allow %s or later.", last, c, file, last),
		}
	}
	c, file := mod.describe(chosenV)
	reason := fmt.Sprintf("from required_version %q in %s: newest allowed is %s", c, file, chosen)
	if !mod.constrains(chosenV) {
		reason += " (OpenTofu 1.12 and later ignore required_version in .tf files)"
	}
	return Resolution{Requested: chosen, Resolved: chosen, Step: StepRequiredVersion, Reason: reason}, nil
}

// FromPlan is the resolution of an apply that carries out a saved plan (§2.5): OpenTofu refuses to
// apply a plan written by another release, and the approval was given for that plan, so the apply
// runs the plan's engine exactly. planJobID may be empty when the caller does not know it.
func FromPlan(version, planJobID string, cat compat.EngineCatalog, now time.Time) (Resolution, error) {
	v, _, ok := parseExact(version)
	if !ok {
		return Resolution{}, fmt.Errorf("the saved plan records OpenTofu %q, which is not an exact version", version)
	}
	reason := "from the plan this apply carries out"
	if id := strings.TrimSpace(planJobID); id != "" {
		reason += " (job " + id + ")"
	}
	res := Resolution{Requested: v, Resolved: v, Step: StepPlan, Reason: reason}
	if rule, denied := cat.Denied(v); denied {
		return Resolution{}, deniedError(v, rule, cat.Default)
	}
	res.Warnings = engineWarnings(cat, res, now)
	return res, nil
}

// CheckModuleEngine runs the parse-only half of the resolver over a module (steps 2 and 3, the
// denylist, and the unsatisfiable check) and returns its refusals as scan findings. It needs no
// environment: it answers "can any OpenTofu run this module at all?".
func CheckModuleEngine(moduleDir string, catalog compat.EngineCatalog) []types.IacScanFinding {
	_, err := Resolve(ResolveInput{ModuleDir: moduleDir, DisplayDir: ".", Catalog: catalog, Now: time.Now()})
	if err == nil {
		return nil
	}
	var re *ResolveError
	if !errors.As(err, &re) {
		return []types.IacScanFinding{{Severity: "error", Rule: CodeEngineUnsatisfiable, File: ".", Detail: err.Error()}}
	}
	file := re.File
	if file == "" {
		file = "."
	}
	return []types.IacScanFinding{{Severity: "error", Rule: re.Code, File: file, Detail: re.Message}}
}

// deniedError is the engine_denied refusal.
func deniedError(v string, rule compat.EngineRule, def string) *ResolveError {
	return &ResolveError{
		Code:    CodeEngineDenied,
		Message: fmt.Sprintf("OpenTofu %s is refused: %s Choose another version; Alethia's default is %s.", v, ensureSentence(rule.Reason), def),
	}
}

// ensureSentence ends a catalog reason with a full stop, so the messages that embed it read as
// sentences whatever the catalog author typed.
func ensureSentence(s string) string {
	s = strings.TrimSpace(s)
	if s == "" || strings.HasSuffix(s, ".") {
		return s
	}
	return s + "."
}

// newestKnown is the newest release the catalog lists.
func newestKnown(cat compat.EngineCatalog) string {
	if len(cat.Minors) == 0 {
		return cat.Default
	}
	return cat.Minors[0].Latest
}

// engineWarnings computes the non-blocking findings (§4.1) for the resolved engine, in the order
// eol, flagged, unlisted, raised.
func engineWarnings(cat compat.EngineCatalog, res Resolution, now time.Time) []EngineWarning {
	v := res.Resolved
	var out []EngineWarning
	minor, listed := cat.Minor(v)
	if listed {
		if ends, err := time.Parse("2006-01-02", minor.SupportEnds); err == nil && !now.Before(ends) {
			out = append(out, EngineWarning{Code: WarnEngineEOL, Level: LevelWarning, Message: fmt.Sprintf(
				"OpenTofu %s is past upstream support: the %s line ended on %s. It runs, but it no longer gets fixes. Alethia's default is %s.",
				v, minor.Minor, minor.SupportEnds, cat.Default)})
		}
	}
	for _, rule := range cat.FlaggedFor(v) {
		use := rule.FixedIn
		if use == "" {
			use = cat.Default
		}
		out = append(out, EngineWarning{Code: WarnEngineFlagged, Level: LevelWarning, Message: fmt.Sprintf(
			"OpenTofu %s is flagged: %s It runs. Use %s or later.", v, ensureSentence(rule.Reason), use)})
	}
	if !listed {
		// The download unit verifies a release's signature before it runs; until it ships, an
		// unlisted release runs only when a runner already carries it, so the message claims no
		// verification it cannot back.
		out = append(out, EngineWarning{Code: WarnEngineUnlisted, Level: LevelWarning, Message: fmt.Sprintf(
			"Alethia has not tested OpenTofu %s. It runs.", v)})
	}
	if res.Raised {
		out = append(out, EngineWarning{Code: WarnEngineRaised, Level: LevelNotice, Message: fmt.Sprintf(
			"Asked for OpenTofu %s; running %s, the engine that last applied this environment. Alethia never applies an environment with an older engine.",
			res.Requested, res.Resolved)})
	}
	return out
}

// readVersionFile reads step 2's `.opentofu-version`. found is false when the module has none.
func readVersionFile(moduleDir, dir, def string) (string, bool, error) {
	if moduleDir == "" {
		return "", false, nil
	}
	raw, err := os.ReadFile(filepath.Join(moduleDir, VersionFileName))
	if errors.Is(err, os.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, &ResolveError{Code: CodeEngineVersionFile, File: VersionFileName, Message: fmt.Sprintf("%s in %s could not be read: %v.", VersionFileName, dir, err)}
	}
	v, _, ok := parseExact(string(raw))
	if !ok {
		return "", false, &ResolveError{
			Code: CodeEngineVersionFile, File: VersionFileName,
			Message: fmt.Sprintf("%s in %s must hold one exact OpenTofu version, such as %s. It holds %q.", VersionFileName, dir, def, strings.TrimSpace(string(raw))),
		}
	}
	return v, true, nil
}

// constraintSource is one version constraint a root-module file declares.
type constraintSource struct {
	text     string
	file     string
	c        goversion.Constraints
	language bool // a `language { compatible_with { opentofu } }` block, not required_version
	tofuFile bool // declared in a .tofu file
	override bool // declared in an override file
	exact    *goversion.Version
}

// moduleConstraints is every engine constraint of a root module.
type moduleConstraints struct {
	sources []constraintSource
}

// any reports whether the module declares any engine constraint at all.
func (m moduleConstraints) any() bool { return len(m.sources) > 0 }

// applicable returns the constraints release v enforces. From 1.12: every language block and every
// required_version in a .tofu file, each on its own. Before 1.12: required_version only, merged as
// OpenTofu merges a module — an override file's constraint replaces the others.
func (m moduleConstraints) applicable(v *goversion.Version) []constraintSource {
	var out []constraintSource
	if !v.LessThan(languageBlockSince) {
		for _, s := range m.sources {
			if s.language || s.tofuFile {
				out = append(out, s)
			}
		}
		return out
	}
	var base, over []constraintSource
	for _, s := range m.sources {
		switch {
		case s.language:
		case s.override:
			over = append(over, s)
		default:
			base = append(base, s)
		}
	}
	if len(over) > 0 {
		// Override files merge in lexical order, each replacing what came before; the last one
		// that sets required_version is what the module ends up with.
		return over[len(over)-1:]
	}
	return base
}

// hasLanguageBlock reports whether the module declares a top-level language block.
func (m moduleConstraints) hasLanguageBlock() bool {
	for _, s := range m.sources {
		if s.language {
			return true
		}
	}
	return false
}

// admits reports whether release v would run the module.
func (m moduleConstraints) admits(v *goversion.Version) bool {
	if v.LessThan(languageBlockSince) && m.hasLanguageBlock() {
		return false // a release before 1.12 cannot parse a top-level language block
	}
	for _, s := range m.applicable(v) {
		if !s.c.Check(v) {
			return false
		}
	}
	return true
}

// constrains reports whether any of the module's constraints applies to release v.
func (m moduleConstraints) constrains(v *goversion.Version) bool {
	return len(m.applicable(v)) > 0
}

// describe renders the constraints that apply to v (every constraint when v is nil, or when none
// applies) as the `"<C>" in <file>` pair the reasons and messages quote.
func (m moduleConstraints) describe(v *goversion.Version) (string, string) {
	srcs := m.sources
	if v != nil {
		if a := m.applicable(v); len(a) > 0 {
			srcs = a
		}
	}
	var texts, files []string
	seen := map[string]bool{}
	for _, s := range srcs {
		texts = append(texts, s.text)
		if !seen[s.file] {
			seen[s.file] = true
			files = append(files, s.file)
		}
	}
	return strings.Join(texts, ", "), strings.Join(files, ", ")
}

// newestAdmitted picks a release by §2.4: an exact version the module names when it names one,
// otherwise each catalog minor's latest — supported minors first, newest first — skipping denied
// releases.
func (m moduleConstraints) newestAdmitted(cat compat.EngineCatalog) (string, *goversion.Version, bool) {
	var candidates []*goversion.Version
	for _, s := range m.sources {
		if s.exact != nil {
			candidates = append(candidates, s.exact)
		}
	}
	if len(candidates) > 0 {
		sort.SliceStable(candidates, func(i, j int) bool { return candidates[j].LessThan(candidates[i]) })
	} else {
		var supported, rest []*goversion.Version
		for _, mn := range cat.Minors {
			v, err := goversion.NewVersion(mn.Latest)
			if err != nil {
				continue
			}
			if mn.Supported {
				supported = append(supported, v)
			} else {
				rest = append(rest, v)
			}
		}
		candidates = append(supported, rest...)
	}
	for _, v := range candidates {
		s := v.Original()
		if _, denied := cat.Denied(s); denied {
			continue
		}
		if m.admits(v) {
			return s, v, true
		}
	}
	return "", nil, false
}

// readConstraints reads every engine constraint of the root module in dir, parse-only. Child
// modules are not read. A `.tofu` file shadows the `.tf` file of the same basename, as OpenTofu
// 1.8+ does. A file that does not parse is skipped here: `tofu` and the static gate report it.
func readConstraints(dir string) (moduleConstraints, error) {
	var out moduleConstraints
	if dir == "" {
		return out, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return out, &ResolveError{Code: CodeEngineUnsatisfiable, Message: fmt.Sprintf("The module directory could not be read to resolve its OpenTofu version: %v.", err)}
	}
	tofuBases := map[string]bool{}
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".tofu") {
			tofuBases[strings.TrimSuffix(e.Name(), ".tofu")] = true
		}
	}
	var names []string
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() {
			continue
		}
		switch {
		case strings.HasSuffix(name, ".tofu"):
		case strings.HasSuffix(name, ".tf"):
			if tofuBases[strings.TrimSuffix(name, ".tf")] {
				continue // shadowed by its .tofu twin
			}
		default:
			continue
		}
		names = append(names, name)
	}
	// Normal files first, then override files, each group in lexical order — the order OpenTofu
	// merges them in.
	sort.SliceStable(names, func(i, j int) bool {
		oi, oj := isOverrideFile(names[i]), isOverrideFile(names[j])
		if oi != oj {
			return !oi
		}
		return names[i] < names[j]
	})

	parser := hclparse.NewParser()
	for _, name := range names {
		f, diags := parser.ParseHCLFile(filepath.Join(dir, name))
		if diags.HasErrors() || f == nil {
			continue
		}
		srcs, err := fileConstraints(f.Body, name)
		if err != nil {
			return out, err
		}
		out.sources = append(out.sources, srcs...)
	}
	return out, nil
}

// isOverrideFile reports whether OpenTofu treats the file as an override file.
func isOverrideFile(name string) bool {
	base := strings.TrimSuffix(strings.TrimSuffix(name, ".tofu"), ".tf")
	return base == "override" || strings.HasSuffix(base, "_override")
}

// rootVersionSchema is the slice of a configuration file the resolver reads.
var rootVersionSchema = &hcl.BodySchema{
	Blocks: []hcl.BlockHeaderSchema{{Type: "terraform"}, {Type: "language"}},
}

// fileConstraints extracts a file's `terraform { required_version }` and
// `language { compatible_with { opentofu } }` constraints.
func fileConstraints(body hcl.Body, name string) ([]constraintSource, error) {
	content, _, _ := body.PartialContent(rootVersionSchema)
	var out []constraintSource
	tofuFile := strings.HasSuffix(name, ".tofu")
	override := isOverrideFile(name)
	for _, block := range content.Blocks {
		switch block.Type {
		case "terraform":
			inner, _, _ := block.Body.PartialContent(&hcl.BodySchema{Attributes: []hcl.AttributeSchema{{Name: "required_version"}}})
			attr, ok := inner.Attributes["required_version"]
			if !ok {
				continue
			}
			src, err := constraintFrom(attr, name)
			if err != nil {
				return nil, err
			}
			if src == nil {
				continue
			}
			src.tofuFile, src.override = tofuFile, override
			out = append(out, *src)
		case "language":
			inner, _, _ := block.Body.PartialContent(&hcl.BodySchema{Blocks: []hcl.BlockHeaderSchema{{Type: "compatible_with"}}})
			for _, cw := range inner.Blocks {
				attrs, _, _ := cw.Body.PartialContent(&hcl.BodySchema{Attributes: []hcl.AttributeSchema{{Name: "opentofu"}}})
				attr, ok := attrs.Attributes["opentofu"]
				if !ok {
					continue
				}
				src, err := constraintFrom(attr, name)
				if err != nil {
					return nil, err
				}
				if src == nil {
					continue
				}
				src.language, src.tofuFile, src.override = true, tofuFile, override
				out = append(out, *src)
			}
		}
	}
	return out, nil
}

// constraintFrom reads one constraint attribute. It must be a literal string, as OpenTofu requires;
// anything else (a reference, a function call) is left to `tofu` to reject, and contributes
// nothing here. A literal that is not a valid constraint is a refusal naming the file.
func constraintFrom(attr *hcl.Attribute, file string) (*constraintSource, error) {
	if len(attr.Expr.Variables()) > 0 {
		return nil, nil
	}
	val, diags := attr.Expr.Value(nil)
	if diags.HasErrors() || val.IsNull() || !val.IsKnown() || val.Type() != cty.String {
		return nil, nil
	}
	text := strings.TrimSpace(val.AsString())
	c, err := goversion.NewConstraint(text)
	if err != nil {
		return nil, &ResolveError{Code: CodeEngineUnsatisfiable, File: file, Message: fmt.Sprintf("required_version %q in %s is not a valid version constraint.", text, file)}
	}
	src := &constraintSource{text: text, file: file, c: c}
	// A single exact clause ("1.12.13" or "= 1.12.13") names its release (§2.4 step 1).
	if len(c) == 1 {
		clause := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(text), "="))
		if !strings.ContainsAny(clause, "<>!~=,") {
			if _, v, ok := parseExact(clause); ok {
				src.exact = v
			}
		}
	}
	return src, nil
}
