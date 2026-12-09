// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package compat is the version-compatibility matrix + preflight engine (the
// `wave:compat` seam). It maps the platform's independently-versioned parts —
// cluster Kubernetes, platform components (ArgoCD / Talos / Cilium / hcloud CCM
// + CSI), and the add-on charts — to the compatibility constraints that today
// live only as scattered code comments, and evaluates a proposed config against
// them into a structured, honest Report.
//
// The single source of truth is matrix.json, embedded here for the Go engine and
// code-generated into TypeScript (apps/console/scripts/gen-matrix.mjs) for the
// console, so the two never drift — the same discipline the catalog uses. The
// Report contract deliberately mirrors packages/core/verify verbatim (pass / fail
// / warn / not_evaluable, Override, Unwaived): a version the matrix has no data
// for is reported not_evaluable, NEVER a silent pass — the same false-PASS the
// verification headline must never produce.
//
// This is the interface-first seam of epic #1186: it defines the loader, the
// types, and the pure engine, and seeds matrix.json with the known couplings.
// Downstream units enrich the data (add-on K8s ranges), wire the config-time
// warning gate, and wire the fail-closed apply gate (COMPAT-001).
package compat

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

//go:embed matrix.json
var matrixJSON []byte

// Matrix is the parsed compatibility matrix document.
type Matrix struct {
	Version        int                 `json:"version"`
	CatalogVersion string              `json:"catalog_version"`
	K8sCloud       map[string]CloudK8s `json:"k8s_cloud"`
	Components     []Component         `json:"components"`
	AddOnK8s       map[string]K8sRange `json:"addon_k8s"`
	// StaticCouplings are build-time version couplings (e.g. a Go const that must
	// match a Dockerfile ARG). They are carried as data — the SSOT a CI guard
	// asserts against — but have no per-config subject, so the runtime engine does
	// not emit controls for them.
	StaticCouplings []StaticCoupling `json:"static_couplings"`
	// Engines is the IaC engine catalog (IAC-P2, docs/design/iac-engine-selection.md §1): which
	// engine releases exist, which is the default, which are baked into the runner image, which
	// are refused, and how a release is verified. Founder ruling Q1 keeps it to one entry,
	// `opentofu`; it stays an array so a second family is a data change, not a schema change.
	Engines []EngineCatalog `json:"engines"`
}

// EngineCatalog is one IaC engine family's releases, default, refusals and trust root.
type EngineCatalog struct {
	ID    string `json:"id"`
	Title string `json:"title,omitempty"`
	// Default is the exact release a new environment resolves to when nothing else decides: the
	// newest patch of the newest minor that is both supported and baked.
	Default string `json:"default"`
	// Minors lists every MAJOR.MINOR line Alethia knows, newest first. An unsupported minor stays
	// listed so a pin to it resolves and is warned about rather than being unknown.
	Minors []EngineMinor `json:"minors"`
	// Deny lists releases known broken for plan or apply. It is the only catalog-driven refusal.
	Deny []EngineRule `json:"deny"`
	// Flagged lists releases that run but carry a warning beyond end of support.
	Flagged        []EngineRule `json:"flagged"`
	Verify         EngineVerify `json:"verify"`
	ReleaseBaseURL string       `json:"release_base_url"`
}

// EngineMinor is one MAJOR.MINOR line of an engine.
type EngineMinor struct {
	Minor  string `json:"minor"`
	Latest string `json:"latest"`
	// SupportEnds is upstream's end of support for the minor, an ISO date (YYYY-MM-DD).
	SupportEnds string `json:"support_ends"`
	// Supported means Alethia supports it: the template gate runs it.
	Supported bool `json:"supported"`
	// Baked means the runner image carries it.
	Baked bool `json:"baked"`
}

// EngineRule matches releases by constraint and says why (deny or flag). Versions uses
// OpenTofu's constraint syntax ("= 1.2.3", ">= 1.2.0, < 1.2.4"). This repository is public, so
// Reason states the effect and the way out, never an advisory identifier.
type EngineRule struct {
	Versions string `json:"versions"`
	Reason   string `json:"reason"`
	Upstream string `json:"upstream,omitempty"`
	FixedIn  string `json:"fixed_in,omitempty"`
}

// EngineVerify is the keyless cosign identity every engine binary is verified against. The two
// URLs equal the constants scripts/verify-opentofu-release.sh hard-codes (couplings drift test).
type EngineVerify struct {
	Method                    string `json:"method"`
	CertificateIdentityPrefix string `json:"certificate_identity_prefix"`
	PrereleaseRef             string `json:"prerelease_ref"`
	CertificateOIDCIssuer     string `json:"certificate_oidc_issuer"`
}

// CloudK8s is a managed cloud's supported Kubernetes minors (mirrors the catalog
// SSOT, which stays authoritative in packages/core/catalog/catalog.json).
type CloudK8s struct {
	Supported []string `json:"supported"`
	Default   string   `json:"default"`
}

// Component is a platform component with its recorded releases.
type Component struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	// Supported is the window Alethia itself supports operating, on the
	// app-version axis. A nil pointer means the component declares none, which
	// SupportedWindow reports as "not declared" rather than as an open window.
	Supported *SupportedWindow   `json:"supported,omitempty"`
	Releases  []ComponentRelease `json:"versions"`
}

// ComponentRelease pins one released version of a component to the Kubernetes
// minor window it supports. An empty bound means unbounded on that side; both
// bounds empty means no window is recorded yet (→ not_evaluable, never a pass).
type ComponentRelease struct {
	Version    string `json:"version"`
	AppVersion string `json:"app_version,omitempty"`
	K8sMin     string `json:"k8s_min"`
	K8sMax     string `json:"k8s_max"`
	// Unsupported records that this release is known-broken, so the prose in Note
	// becomes checkable: TestCouplingArgoCD refuses a support window that would
	// admit it. Absent means supported, which is the common case and the safe
	// zero value — a release admitted in error is still held to the window.
	Unsupported bool   `json:"unsupported,omitempty"`
	Note        string `json:"note,omitempty"`
}

// K8sRange is a supported Kubernetes minor window [K8sMin, K8sMax]. Empty bounds
// follow the same convention as ComponentRelease.
type K8sRange struct {
	K8sMin string `json:"k8s_min"`
	K8sMax string `json:"k8s_max"`
	Note   string `json:"note,omitempty"`
}

// StaticCoupling records a build-time version that must match its peers (a Go
// const, a Dockerfile ARG, and any CI workflow that must run the same engine).
// Data only; asserted by a CI guard, not the runtime engine.
type StaticCoupling struct {
	ID            string `json:"id"`
	Title         string `json:"title,omitempty"`
	Value         string `json:"value"`
	GoConst       string `json:"go_const,omitempty"`
	DockerfileArg string `json:"dockerfile_arg,omitempty"`
	Dockerfile    string `json:"dockerfile,omitempty"`
	// Workflows are CI workflows whose top-level `env` carries another copy of
	// Value. A workflow that gates an artifact on a version DIFFERENT from the one
	// the product ships proves nothing about it, and nothing used to say so: the
	// project-template gate ran OpenTofu 1.10.10 against a runner applying 1.9.0
	// for the life of those templates (#1931). Listing it here brings it under the
	// same drift test as the Go const and the Dockerfile ARG.
	Workflows []CouplingWorkflow `json:"workflows,omitempty"`
	// WorkflowExclusions are the narrow, deliberate places a listed workflow runs
	// something OTHER than Value, carried as data so an exclusion is explicit and
	// drift-checked rather than a silent second literal in a YAML file.
	WorkflowExclusions []CouplingWorkflowExclusion `json:"workflow_exclusions,omitempty"`
	Note               string                      `json:"note,omitempty"`
}

// CouplingWorkflow names a CI workflow and the top-level `env` key in it that must
// carry the coupling's value.
type CouplingWorkflow struct {
	Path   string `json:"path"`
	EnvKey string `json:"env_key"`
	Note   string `json:"note,omitempty"`
}

// CouplingWorkflowExclusion records one documented departure from a coupling
// inside a workflow — what runs a different version, which env key holds it, why
// it has to, the upstream reference, and what retires it. The cloud-parity rule
// admits an exclusion; it does not admit a silent one.
type CouplingWorkflowExclusion struct {
	ID           string `json:"id"`
	Workflow     string `json:"workflow"`
	EnvKey       string `json:"env_key"`
	Value        string `json:"value"`
	Scope        string `json:"scope,omitempty"`
	Reason       string `json:"reason,omitempty"`
	Upstream     string `json:"upstream,omitempty"`
	UpstreamFix  string `json:"upstream_fix,omitempty"`
	WhyThisValue string `json:"why_this_value,omitempty"`
	RetireWhen   string `json:"retire_when,omitempty"`
	Issue        int    `json:"issue,omitempty"`
}

var (
	loaded  *Matrix
	loadErr error
	once    sync.Once
)

// Load parses and memoizes the embedded matrix.
func Load() (*Matrix, error) {
	once.Do(func() {
		m, err := parseMatrix(matrixJSON)
		if err != nil {
			loadErr = err
			return
		}
		loaded = m
	})
	return loaded, loadErr
}

// parseMatrix decodes a matrix document and enforces the engine catalog's field rules, so a
// malformed catalog fails at load rather than at the first resolve that reads it.
func parseMatrix(raw []byte) (*Matrix, error) {
	var m Matrix
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("compat: parse embedded matrix.json: %w", err)
	}
	if err := m.ValidateEngines(); err != nil {
		return nil, fmt.Errorf("compat: matrix.json engines: %w", err)
	}
	return &m, nil
}

// MustLoad returns the matrix or panics — the JSON is embedded and validated by a
// test, so a parse failure is a build-time defect, not a runtime condition.
func MustLoad() *Matrix {
	m, err := Load()
	if err != nil {
		panic(err)
	}
	return m
}

// The one engine id founder ruling Q1 admits (OpenTofu only).
const engineIDOpenTofu = "opentofu"

var (
	exactVersionRe = regexp.MustCompile(`^\d+\.\d+\.\d+$`)
	minorRe        = regexp.MustCompile(`^\d+\.\d+$`)
	constraintRe   = regexp.MustCompile(`^(=|!=|>=|<=|>|<|~>)?\s*v?(\d+(?:\.\d+){0,2})$`)
)

// ValidateEngines enforces the catalog's field rules (iac-engine-selection.md §1.2). The same
// rules are enforced on the TypeScript side by apps/console/scripts/gen-matrix.mjs.
func (m *Matrix) ValidateEngines() error {
	if len(m.Engines) != 1 || m.Engines[0].ID != engineIDOpenTofu {
		return fmt.Errorf("exactly one engine, %q, is allowed (ruling Q1)", engineIDOpenTofu)
	}
	c := m.Engines[0]
	if !exactVersionRe.MatchString(c.Default) {
		return fmt.Errorf("default %q is not an exact MAJOR.MINOR.PATCH", c.Default)
	}
	if len(c.Minors) == 0 {
		return errors.New("no minors listed")
	}
	seen := map[string]bool{}
	anySupported, defaultOK := false, false
	for i, mn := range c.Minors {
		if !minorRe.MatchString(mn.Minor) {
			return fmt.Errorf("minor %q is not MAJOR.MINOR", mn.Minor)
		}
		if seen[mn.Minor] {
			return fmt.Errorf("minor %s is listed twice", mn.Minor)
		}
		seen[mn.Minor] = true
		if i > 0 && compareVersions(c.Minors[i-1].Minor, mn.Minor) <= 0 {
			return fmt.Errorf("minors are not sorted newest first at %s", mn.Minor)
		}
		if !exactVersionRe.MatchString(mn.Latest) || minorOf(mn.Latest) != mn.Minor {
			return fmt.Errorf("minor %s: latest %q is not an exact version inside the minor", mn.Minor, mn.Latest)
		}
		if _, err := time.Parse("2006-01-02", mn.SupportEnds); err != nil {
			return fmt.Errorf("minor %s: support_ends %q is not an ISO date", mn.Minor, mn.SupportEnds)
		}
		if mn.Supported && !mn.Baked {
			return fmt.Errorf("minor %s is supported but not baked", mn.Minor)
		}
		if mn.Baked && !mn.Supported {
			return fmt.Errorf("minor %s is baked but not supported", mn.Minor)
		}
		anySupported = anySupported || mn.Supported
		if mn.Latest == c.Default && mn.Supported && mn.Baked {
			defaultOK = true
		}
	}
	if !anySupported {
		return errors.New("no minor is supported")
	}
	if !defaultOK {
		return fmt.Errorf("default %s is not the latest of a supported, baked minor", c.Default)
	}
	for _, list := range []struct {
		name  string
		rules []EngineRule
	}{{"deny", c.Deny}, {"flagged", c.Flagged}} {
		for _, r := range list.rules {
			if _, err := parseConstraint(r.Versions); err != nil {
				return fmt.Errorf("%s rule %q: %w", list.name, r.Versions, err)
			}
			if strings.TrimSpace(r.Reason) == "" {
				return fmt.Errorf("%s rule %q has no reason", list.name, r.Versions)
			}
		}
	}
	for _, sc := range m.StaticCouplings {
		if sc.ID == "tofu" && sc.Value != c.Default {
			return fmt.Errorf("default %s differs from static_couplings[tofu].value %s", c.Default, sc.Value)
		}
	}
	if r, denied := c.Denied(c.Default); denied {
		return fmt.Errorf("default %s is denied by %q", c.Default, r.Versions)
	}
	if c.Verify.Method != "cosign-keyless" {
		return fmt.Errorf("verify.method %q is not cosign-keyless", c.Verify.Method)
	}
	if c.Verify.CertificateIdentityPrefix == "" || c.Verify.CertificateOIDCIssuer == "" || c.Verify.PrereleaseRef == "" {
		return errors.New("verify is missing its identity prefix, prerelease ref or OIDC issuer")
	}
	if c.ReleaseBaseURL == "" {
		return errors.New("release_base_url is empty")
	}
	return nil
}

// OpenTofu returns the opentofu engine catalog. It errors when the matrix has none.
func (m *Matrix) OpenTofu() (EngineCatalog, error) {
	for _, e := range m.Engines {
		if e.ID == engineIDOpenTofu {
			return e, nil
		}
	}
	return EngineCatalog{}, fmt.Errorf("compat: matrix has no %q engine catalog", engineIDOpenTofu)
}

// Minor returns the catalog's entry for the minor of version v ("1.13.4" → "1.13").
func (c EngineCatalog) Minor(v string) (EngineMinor, bool) {
	want := minorOf(strings.TrimPrefix(strings.TrimSpace(v), "v"))
	if want == "" {
		return EngineMinor{}, false
	}
	for _, mn := range c.Minors {
		if mn.Minor == want {
			return mn, true
		}
	}
	return EngineMinor{}, false
}

// Denied returns the first deny rule matching v.
func (c EngineCatalog) Denied(v string) (EngineRule, bool) {
	for _, r := range c.Deny {
		if constraintMatches(r.Versions, v) {
			return r, true
		}
	}
	return EngineRule{}, false
}

// FlaggedFor returns every flagged rule matching v.
func (c EngineCatalog) FlaggedFor(v string) []EngineRule {
	var out []EngineRule
	for _, r := range c.Flagged {
		if constraintMatches(r.Versions, v) {
			out = append(out, r)
		}
	}
	return out
}

// Baked returns the exact versions the runner image carries (each baked minor's latest).
func (c EngineCatalog) Baked() []string {
	var out []string
	for _, mn := range c.Minors {
		if mn.Baked {
			out = append(out, mn.Latest)
		}
	}
	return out
}

// Supported returns the exact versions the template gate runs (each supported minor's latest).
func (c EngineCatalog) Supported() []string {
	var out []string
	for _, mn := range c.Minors {
		if mn.Supported {
			out = append(out, mn.Latest)
		}
	}
	return out
}

// minorOf returns "MAJOR.MINOR" of an exact version, or "" when v is not one.
func minorOf(v string) string {
	if !exactVersionRe.MatchString(v) {
		return ""
	}
	return v[:strings.LastIndex(v, ".")]
}

// versionClause is one "<op> <version>" term of a constraint.
type versionClause struct {
	op      string
	version string
}

// parseConstraint parses OpenTofu's constraint syntax: comma-separated clauses, each an
// operator (=, !=, >, >=, <, <=, ~>; none means =) and a 1–3 part version. Pre-release
// versions are not admitted: a catalog rule names releases.
func parseConstraint(s string) ([]versionClause, error) {
	parts := strings.Split(s, ",")
	out := make([]versionClause, 0, len(parts))
	for _, p := range parts {
		m := constraintRe.FindStringSubmatch(strings.TrimSpace(p))
		if m == nil {
			return nil, fmt.Errorf("%q is not a version constraint", strings.TrimSpace(p))
		}
		op := m[1]
		if op == "" {
			op = "="
		}
		out = append(out, versionClause{op: op, version: m[2]})
	}
	return out, nil
}

// constraintMatches reports whether exact version v satisfies constraint s. An unparseable
// constraint or version matches nothing; the loader has already refused unparseable rules.
func constraintMatches(s, v string) bool {
	v = strings.TrimPrefix(strings.TrimSpace(v), "v")
	if !exactVersionRe.MatchString(v) {
		return false
	}
	clauses, err := parseConstraint(s)
	if err != nil {
		return false
	}
	for _, cl := range clauses {
		cmp := compareVersions(v, cl.version)
		ok := false
		switch cl.op {
		case "=":
			ok = cmp == 0
		case "!=":
			ok = cmp != 0
		case ">":
			ok = cmp > 0
		case ">=":
			ok = cmp >= 0
		case "<":
			ok = cmp < 0
		case "<=":
			ok = cmp <= 0
		case "~>":
			ok = cmp >= 0 && compareVersions(v, pessimisticUpper(cl.version)) < 0
		}
		if !ok {
			return false
		}
	}
	return true
}

// pessimisticUpper is the exclusive upper bound of "~> v": the rightmost given part may
// increase ("~> 1.2.3" → 1.3, "~> 1.2" → 2). A one-part "~> 1" is read as "< 2".
func pessimisticUpper(v string) string {
	parts := strings.Split(v, ".")
	if len(parts) == 1 {
		n, _ := strconv.Atoi(parts[0])
		return strconv.Itoa(n + 1)
	}
	parts = parts[:len(parts)-1]
	n, _ := strconv.Atoi(parts[len(parts)-1])
	parts[len(parts)-1] = strconv.Itoa(n + 1)
	return strings.Join(parts, ".")
}

// compareVersions compares dotted numeric versions part by part, padding missing parts with 0.
func compareVersions(a, b string) int {
	as, bs := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(as) || i < len(bs); i++ {
		var x, y int
		if i < len(as) {
			x, _ = strconv.Atoi(as[i])
		}
		if i < len(bs) {
			y, _ = strconv.Atoi(bs[i])
		}
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	return 0
}

// Cloud returns a managed cloud's supported-Kubernetes record.
func (m *Matrix) Cloud(slug string) (CloudK8s, bool) {
	c, ok := m.K8sCloud[slug]
	return c, ok
}

// Release returns a component's recorded release by version.
// Component returns a component by id. Two-value, like Cloud and Release: a
// missing component is a fact the caller has to handle, not a zero value it can
// read fields off.
func (m *Matrix) Component(id string) (Component, bool) {
	for _, c := range m.Components {
		if c.ID == id {
			return c, true
		}
	}
	return Component{}, false
}

func (m *Matrix) Release(componentID, version string) (ComponentRelease, bool) {
	for _, c := range m.Components {
		if c.ID != componentID {
			continue
		}
		for _, r := range c.Releases {
			if r.Version == version {
				return r, true
			}
		}
	}
	return ComponentRelease{}, false
}

// AddOnRange returns an add-on's recorded Kubernetes window.
func (m *Matrix) AddOnRange(addonID string) (K8sRange, bool) {
	r, ok := m.AddOnK8s[addonID]
	return r, ok
}
