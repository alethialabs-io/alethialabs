// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/alethialabs-io/alethialabs/packages/core/argocd"
)

// What Alethia owns in the apps repository, and how it re-renders it on every deploy (#10677).
//
// OWNERSHIP IS A FILE IN THE REPOSITORY. argocd.OwnershipFile lists every path Alethia owns, with the
// digest of what Alethia last wrote there. A path is Alethia's if and only if it is listed; every
// other file in the repository is the customer's and is never read for content, written or deleted.
//
// A HAND EDIT IS REPORTED, NOT OVERWRITTEN. Before writing a path Alethia compares the file with the
// digest it recorded. If a person changed it, and the change is not simply what Alethia was about to
// write anyway, the deploy reports the difference as a warning (with a diff) and leaves that
// SERVICE'S directory exactly as it is — every file in it, not only the edited one, so a Deployment
// is never updated while the ExternalSecret it reads is held back. Other services still re-render.
// We chose "report and hold" over "overwrite" because the edit may be the fix someone made at 3am,
// and over "open a pull request" because the deploy has already been approved and the apps repo is
// Alethia's to write; holding is the one choice that loses nothing and is visible on the Deploy tab.
// The person resolves it by making the file match what Alethia shows, or by setting its entry in the
// ownership file to "accept" (Alethia then overwrites it once), or by removing the entry (the file
// becomes theirs, and Alethia stops writing that service until the path is free).

// ownershipSchema versions the ownership file's shape.
const ownershipSchema = "alethia.io/apps-ownership/v1"

// acceptDigest is the value a person writes into an entry to let Alethia overwrite a held file.
const acceptDigest = "accept"

// ownershipRecord is the JSON shape of argocd.OwnershipFile.
type ownershipRecord struct {
	Schema string `json:"schema"`
	// About tells a person reading the repository what the file is.
	About string `json:"about"`
	// Files maps a path (relative to the apps path) to "sha256:<hex>" of what Alethia last wrote,
	// "" when Alethia moved the file there without having rendered those bytes (a pre-split file
	// that had changed since), or "accept".
	Files map[string]string `json:"files"`
	// PendingAdoption are live objects pinned during the move out of the single `apps` Application
	// that their new Application had not yet adopted; the next deploy finishes them.
	PendingAdoption []argocd.ResourceRef `json:"pending_adoption,omitempty"`
}

// ownershipAbout is the human sentence written into the ownership file.
const ownershipAbout = "Alethia writes the files listed here and re-renders them on every approved change. " +
	"A hand edit to one of them is reported on the deploy, not overwritten. Every other file in this repository is yours."

// digestOf is the recorded form of a file's content digest.
func digestOf(b []byte) string {
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// readOwnership loads the ownership file under appsDir. ok=false when it does not exist; an error
// when it exists but cannot be read or parsed (the caller then changes nothing).
func readOwnership(appsDir string) (rec ownershipRecord, ok bool, err error) {
	raw, err := os.ReadFile(filepath.Join(appsDir, filepath.FromSlash(argocd.OwnershipFile)))
	if errors.Is(err, os.ErrNotExist) {
		return ownershipRecord{Files: map[string]string{}}, false, nil
	}
	if err != nil {
		return rec, true, err
	}
	if err := json.Unmarshal(raw, &rec); err != nil {
		return rec, true, fmt.Errorf("%s is not valid JSON: %w", argocd.OwnershipFile, err)
	}
	if rec.Schema != ownershipSchema {
		return rec, true, fmt.Errorf("%s has schema %q, expected %q", argocd.OwnershipFile, rec.Schema, ownershipSchema)
	}
	if rec.Files == nil {
		rec.Files = map[string]string{}
	}
	for p := range rec.Files {
		if !ownedPathOK(p) {
			return rec, true, fmt.Errorf("%s lists %q, which is outside %s/", argocd.OwnershipFile, p, argocd.OwnedTreeDir)
		}
	}
	return rec, true, nil
}

// writeOwnership writes the record (keys sorted by encoding/json) under appsDir.
func writeOwnership(appsDir string, rec ownershipRecord) error {
	rec.Schema = ownershipSchema
	rec.About = ownershipAbout
	b, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	full := filepath.Join(appsDir, filepath.FromSlash(argocd.OwnershipFile))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return err
	}
	return os.WriteFile(full, append(b, '\n'), 0o644)
}

// ownedPathOK reports whether p is a clean path inside the owned service or shared directories.
// Ownership entries come from a file a person can edit, so an entry like "../../x" or "README.md"
// must never make Alethia write or delete outside its tree.
func ownedPathOK(p string) bool {
	if p == "" || strings.HasPrefix(p, "/") || path.Clean(p) != p {
		return false
	}
	return strings.HasPrefix(p, argocd.OwnedServicesDir+"/") || strings.HasPrefix(p, argocd.OwnedSharedDir+"/")
}

// unitOfPath is the directory unit an owned path belongs to: "services/<svc>" or "shared". Every
// file of one unit is written, or held, together.
func unitOfPath(p string) string {
	rest := strings.TrimPrefix(p, argocd.OwnedTreeDir+"/")
	if strings.HasPrefix(rest, "shared/") {
		return "shared"
	}
	parts := strings.SplitN(rest, "/", 3)
	if len(parts) >= 2 {
		return parts[0] + "/" + parts[1]
	}
	return rest
}

// unitMaxLen keeps "svc-<unit>" within a 63-character label, so the Application name is valid under
// either Argo CD tracking method (the label method writes the name into a label value).
const unitMaxLen = 63 - len(argocd.ServiceAppPrefix)

// unitDirName is the directory (and so Application) name for a rendered app. App names are DNS-1123
// labels already; one longer than unitMaxLen is cut and given a short digest so two long names that
// share a prefix stay distinct.
func unitDirName(appName string) string {
	if len(appName) <= unitMaxLen {
		return appName
	}
	sum := sha256.Sum256([]byte(appName))
	head := strings.TrimRight(appName[:unitMaxLen-9], "-")
	return head + "-" + hex.EncodeToString(sum[:])[:8]
}

// yamlDocSep splits a multi-document YAML stream on its "---" separator lines.
var yamlDocSep = regexp.MustCompile(`(?m)^---[ \t]*$`)

// docHeader is the part of a Kubernetes object the ownership code reads.
type docHeader struct {
	APIVersion string `yaml:"apiVersion"`
	Kind       string `yaml:"kind"`
	Metadata   struct {
		Name        string            `yaml:"name"`
		Namespace   string            `yaml:"namespace"`
		Labels      map[string]string `yaml:"labels"`
		Annotations map[string]string `yaml:"annotations"`
	} `yaml:"metadata"`
}

// identity is the object's key across the cluster: group/kind/namespace/name.
func (h docHeader) identity() string {
	return h.ref().String()
}

// ref converts the header to a ResourceRef (namespace defaulted the way the apps namespace is).
func (h docHeader) ref() argocd.ResourceRef {
	group := ""
	if g, _, found := strings.Cut(h.APIVersion, "/"); found {
		group = g
	}
	ns := h.Metadata.Namespace
	if ns == "" {
		ns = appNamespace
	}
	return argocd.ResourceRef{Group: group, Kind: h.Kind, Namespace: ns, Name: h.Metadata.Name}
}

// splitDocs splits a YAML file into its non-empty documents, each trimmed and parsed. A document
// that does not parse is returned with ok=false in its header slot, so callers can refuse it.
func splitDocs(content []byte) (docs []string, headers []docHeader, err error) {
	for _, raw := range yamlDocSep.Split(string(content), -1) {
		d := strings.TrimSpace(raw)
		if d == "" {
			continue
		}
		var h docHeader
		if uerr := yaml.Unmarshal([]byte(d), &h); uerr != nil {
			return nil, nil, uerr
		}
		if h.Kind == "" && h.Metadata.Name == "" {
			continue // a comment-only document
		}
		docs = append(docs, d)
		headers = append(headers, h)
	}
	return docs, headers, nil
}

// joinDocs reassembles documents into one YAML stream.
func joinDocs(docs []string) []byte {
	return []byte(strings.Join(docs, "\n---\n") + "\n")
}

// hoistSharedObjects moves every object that two or more service units declare into the shared
// unit, once. Without it two Applications would both claim the object — the keyless
// ServiceAccount every keyless service renders is the real case — and with self-heal on both they
// would rewrite its tracking id back and forth forever. Returns warnings when the copies differ.
func hoistSharedObjects(tree map[string][]byte) (warnings []string, err error) {
	type occurrence struct {
		file string
		idx  int
	}
	type parsed struct {
		docs    []string
		headers []docHeader
	}
	files := make([]string, 0, len(tree))
	for f := range tree {
		files = append(files, f)
	}
	sort.Strings(files)
	byFile := map[string]*parsed{}
	where := map[string][]occurrence{}
	for _, f := range files {
		if unitOfPath(f) == "shared" {
			continue
		}
		docs, headers, perr := splitDocs(tree[f])
		if perr != nil {
			return nil, fmt.Errorf("parse rendered %s: %w", f, perr)
		}
		byFile[f] = &parsed{docs: docs, headers: headers}
		for i, h := range headers {
			where[h.identity()] = append(where[h.identity()], occurrence{f, i})
		}
	}
	drop := map[string]map[int]bool{}
	ids := make([]string, 0, len(where))
	for id := range where {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		occ := where[id]
		units := map[string]bool{}
		for _, o := range occ {
			units[unitOfPath(o.file)] = true
		}
		if len(units) < 2 {
			continue
		}
		first := byFile[occ[0].file]
		h := first.headers[occ[0].idx]
		body := first.docs[occ[0].idx]
		for _, o := range occ[1:] {
			if byFile[o.file].docs[o.idx] != body {
				warnings = append(warnings, fmt.Sprintf("%s is rendered differently by more than one service; the copy from %s is used", id, occ[0].file))
				break
			}
		}
		name := strings.ToLower(h.Kind) + "-" + h.Metadata.Name + ".yaml"
		tree[argocd.OwnedSharedDir+"/"+name] = joinDocs([]string{body})
		for _, o := range occ {
			if drop[o.file] == nil {
				drop[o.file] = map[int]bool{}
			}
			drop[o.file][o.idx] = true
		}
	}
	for f, idx := range drop {
		var keep []string
		for i, d := range byFile[f].docs {
			if !idx[i] {
				keep = append(keep, d)
			}
		}
		if len(keep) == 0 {
			delete(tree, f)
			continue
		}
		tree[f] = joinDocs(keep)
	}
	return warnings, nil
}

// reconcileResult is what a reconcile pass did to the work tree.
type reconcileResult struct {
	Warnings []string
	Written  []string
	Removed  []string
	Held     []string // units left as they are because of a hand edit
}

// reconcileOwned brings the owned tree under appsDir to `desired`, unit by unit, honouring the
// ownership record. It never touches a path outside argocd.OwnedServicesDir/OwnedSharedDir, never a
// path the record does not list (except to create one that does not exist), and never a unit that
// holds a hand edit. rec is updated in place.
func reconcileOwned(appsDir string, desired map[string][]byte, rec *ownershipRecord) (reconcileResult, error) {
	var res reconcileResult
	units := map[string][]string{}
	add := func(p string) {
		u := unitOfPath(p)
		for _, q := range units[u] {
			if q == p {
				return
			}
		}
		units[u] = append(units[u], p)
	}
	for p := range desired {
		if !ownedPathOK(p) {
			return res, fmt.Errorf("refusing to render %q: outside %s/", p, argocd.OwnedTreeDir)
		}
		add(p)
	}
	for p := range rec.Files {
		add(p)
	}
	unitNames := make([]string, 0, len(units))
	for u := range units {
		unitNames = append(unitNames, u)
	}
	sort.Strings(unitNames)

	for _, u := range unitNames {
		paths := units[u]
		sort.Strings(paths)
		var conflicts []string
		for _, p := range paths {
			cur, readErr := os.ReadFile(filepath.Join(appsDir, filepath.FromSlash(p)))
			exists := readErr == nil
			if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
				return res, readErr
			}
			recorded, owned := rec.Files[p]
			want, wanted := desired[p]
			switch {
			case !exists:
				// Absent: free to (re)create. A person deleting an owned file hands it back.
			case wanted && bytes.Equal(cur, want):
				// Already what we would write: nothing to defend.
			case !owned:
				conflicts = append(conflicts, fmt.Sprintf("%s exists but is not listed in %s, so it is yours; Alethia will not overwrite it", p, argocd.OwnershipFile))
			case recorded == acceptDigest || recorded == digestOf(cur):
				// Unchanged since Alethia wrote it, or explicitly accepted.
			default:
				if wanted {
					conflicts = append(conflicts, fmt.Sprintf("%s was changed by hand since Alethia wrote it:\n%s", p, unifiedDiff(cur, want)))
				} else {
					conflicts = append(conflicts, fmt.Sprintf("%s was changed by hand and its service is no longer rendered; Alethia leaves it in place", p))
				}
			}
		}
		if len(conflicts) > 0 {
			res.Held = append(res.Held, u)
			res.Warnings = append(res.Warnings, fmt.Sprintf(
				"Alethia did not update %s/%s: %s To let Alethia write it again, make the file match the version shown, or set its entry in %s to %q.",
				argocd.OwnedTreeDir, u, strings.Join(conflicts, "; "), argocd.OwnershipFile, acceptDigest))
			continue
		}
		for _, p := range paths {
			full := filepath.Join(appsDir, filepath.FromSlash(p))
			if want, wanted := desired[p]; wanted {
				cur, _ := os.ReadFile(full)
				if !bytes.Equal(cur, want) {
					if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
						return res, err
					}
					if err := os.WriteFile(full, want, 0o644); err != nil {
						return res, err
					}
					res.Written = append(res.Written, p)
				}
				rec.Files[p] = digestOf(want)
				continue
			}
			if err := os.Remove(full); err != nil && !errors.Is(err, os.ErrNotExist) {
				return res, err
			}
			res.Removed = append(res.Removed, p)
			delete(rec.Files, p)
		}
		if strings.HasPrefix(u, "services/") && !unitHasDesired(desired, u) {
			res.Warnings = append(res.Warnings, fmt.Sprintf(
				"Service directory %s/%s was removed. Its Argo CD Application is deleted without deleting what it ran (preserveResourcesOnDeletion), so its workloads keep running until a person removes them.",
				argocd.OwnedTreeDir, u))
		}
	}
	return res, nil
}

// unitHasDesired reports whether any desired path belongs to unit u.
func unitHasDesired(desired map[string][]byte, u string) bool {
	for p := range desired {
		if unitOfPath(p) == u {
			return true
		}
	}
	return false
}

// repoState is how an apps path is classified before Alethia writes into it.
type repoState int

const (
	// repoFresh holds no manifests: Alethia renders into it.
	repoFresh repoState = iota
	// repoManaged holds the ownership file: Alethia re-renders what it owns.
	repoManaged
	// repoLegacy holds only files Alethia wrote at the root before the split: Alethia moves them.
	repoLegacy
	// repoByo holds manifests Alethia did not write: Alethia changes nothing.
	repoByo
)

// legacyRootFile is one YAML file at the apps path's root, as written before the split.
type legacyRootFile struct {
	Name    string
	Content []byte
}

// classifyAppsDir decides what the apps path is from the repository alone. legacyNames are the
// filenames the pre-split writer would produce for the current services; a root file is also
// recognised as Alethia's when one of its objects carries app.kubernetes.io/managed-by=alethia (a
// service removed since keeps its Deployment's label). Any other root YAML makes the repo
// bring-your-own, and so does an alethia/ directory with no ownership file.
func classifyAppsDir(appsDir string, legacyNames map[string]bool) (repoState, []legacyRootFile, string) {
	if _, err := os.Stat(filepath.Join(appsDir, filepath.FromSlash(argocd.OwnershipFile))); err == nil {
		return repoManaged, nil, ""
	}
	if fi, err := os.Stat(filepath.Join(appsDir, argocd.OwnedTreeDir)); err == nil && fi.IsDir() {
		return repoByo, nil, fmt.Sprintf("%s/ exists but holds no %s, so Alethia cannot tell which files are its own", argocd.OwnedTreeDir, argocd.OwnershipFile)
	}
	entries, err := os.ReadDir(appsDir)
	if err != nil {
		return repoByo, nil, "the apps path could not be read"
	}
	var legacy []legacyRootFile
	var foreign []string
	for _, e := range entries {
		n := strings.ToLower(e.Name())
		if e.IsDir() || (!strings.HasSuffix(n, ".yaml") && !strings.HasSuffix(n, ".yml")) {
			continue
		}
		b, rerr := os.ReadFile(filepath.Join(appsDir, e.Name()))
		if rerr != nil {
			foreign = append(foreign, e.Name())
			continue
		}
		if legacyNames[e.Name()] || labelledAlethia(b) {
			legacy = append(legacy, legacyRootFile{Name: e.Name(), Content: b})
			continue
		}
		foreign = append(foreign, e.Name())
	}
	switch {
	case len(foreign) > 0:
		sort.Strings(foreign)
		return repoByo, nil, "the apps path holds manifests Alethia did not write: " + strings.Join(foreign, ", ")
	case len(legacy) > 0:
		return repoLegacy, legacy, ""
	default:
		return repoFresh, nil, ""
	}
}

// labelledAlethia reports whether any object in a file carries app.kubernetes.io/managed-by=alethia.
func labelledAlethia(b []byte) bool {
	_, headers, err := splitDocs(b)
	if err != nil {
		return false
	}
	for _, h := range headers {
		if h.Metadata.Labels["app.kubernetes.io/managed-by"] == "alethia" {
			return true
		}
	}
	return false
}

// unitAppName is the Application that syncs an owned path's unit.
func unitAppName(p string) string {
	u := unitOfPath(p)
	if u == "shared" {
		return argocd.SharedAppName
	}
	return argocd.ServiceAppName(strings.TrimPrefix(u, "services/"))
}

// migrationRefs lists the live objects the legacy root files declare, each with the Application that
// will own it in `tree` (the owned tree as it will be pushed). Hooks are skipped (Argo CD creates and
// deletes them per sync and never prunes them). An object found in no unit gets TargetApp "".
func migrationRefs(legacy []legacyRootFile, tree map[string][]byte) ([]argocd.ResourceRef, error) {
	owner := map[string]string{}
	paths := make([]string, 0, len(tree))
	for p := range tree {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	for _, p := range paths {
		_, headers, err := splitDocs(tree[p])
		if err != nil {
			return nil, fmt.Errorf("parse %s: %w", p, err)
		}
		for _, h := range headers {
			if _, seen := owner[h.identity()]; !seen {
				owner[h.identity()] = unitAppName(p)
			}
		}
	}
	seen := map[string]bool{}
	var refs []argocd.ResourceRef
	for _, f := range legacy {
		_, headers, err := splitDocs(f.Content)
		if err != nil {
			return nil, fmt.Errorf("parse %s: %w", f.Name, err)
		}
		for _, h := range headers {
			if argocd.IsHookDocument(h.Metadata.Annotations) || seen[h.identity()] {
				continue
			}
			seen[h.identity()] = true
			r := h.ref()
			r.TargetApp = owner[h.identity()]
			if err := r.Validate(); err != nil {
				return nil, fmt.Errorf("%s: %w", f.Name, err)
			}
			refs = append(refs, r)
		}
	}
	return refs, nil
}

// diffMaxLines caps a reported diff; a deploy warning is not the place for a whole file.
const diffMaxLines = 60

// diffMaxInput is the largest file (in lines) the quadratic line diff runs on.
const diffMaxInput = 2000

// secretKeyRe matches a YAML key whose value is likely a credential, so a diff never echoes it.
// A hand edit can paste a literal password into an env value; the warning carrying the diff is
// stored with the job and shown to everyone who can read the project.
var secretKeyRe = regexp.MustCompile(`(?i)(password|passwd|secret|token|api[_-]?key|private[_-]?key|credential)`)

// keyValueRe splits a YAML line into indent+key and value.
var keyValueRe = regexp.MustCompile(`^(\s*-?\s*"?([A-Za-z0-9_.\-/]+)"?\s*:)\s*(\S.*)$`)

// redactLines replaces the value of every line whose key names a credential, and the `value:` line
// that follows an env `name:` naming one.
func redactLines(lines []string) []string {
	out := make([]string, len(lines))
	prevSecretName := false
	for i, l := range lines {
		out[i] = l
		m := keyValueRe.FindStringSubmatch(l)
		if m == nil {
			prevSecretName = false
			continue
		}
		key, val := m[2], m[3]
		switch {
		case key == "value" && prevSecretName:
			out[i] = m[1] + " [redacted]"
		case key != "name" && secretKeyRe.MatchString(key):
			out[i] = m[1] + " [redacted]"
		}
		prevSecretName = key == "name" && secretKeyRe.MatchString(val)
	}
	return out
}

// unifiedDiff renders the changed lines between the file in the repository (-) and what Alethia
// would write (+), with credential values redacted and the output capped.
func unifiedDiff(repo, alethia []byte) string {
	a := redactLines(strings.Split(strings.TrimRight(string(repo), "\n"), "\n"))
	b := redactLines(strings.Split(strings.TrimRight(string(alethia), "\n"), "\n"))
	if len(a) > diffMaxInput || len(b) > diffMaxInput {
		return fmt.Sprintf("  (the files differ; %d vs %d lines is too large to show)", len(a), len(b))
	}
	// Longest common subsequence table, then a walk that emits the edit script.
	lcs := make([][]int, len(a)+1)
	for i := range lcs {
		lcs[i] = make([]int, len(b)+1)
	}
	for i := len(a) - 1; i >= 0; i-- {
		for j := len(b) - 1; j >= 0; j-- {
			if a[i] == b[j] {
				lcs[i][j] = lcs[i+1][j+1] + 1
			} else {
				lcs[i][j] = max(lcs[i+1][j], lcs[i][j+1])
			}
		}
	}
	var out []string
	emit := func(s string) { out = append(out, s) }
	emit("  --- in the repository")
	emit("  +++ what Alethia renders")
	i, j := 0, 0
	for i < len(a) || j < len(b) {
		switch {
		case i < len(a) && j < len(b) && a[i] == b[j]:
			i++
			j++
		case j < len(b) && (i == len(a) || lcs[i][j+1] >= lcs[i+1][j]):
			emit(fmt.Sprintf("  +%d: %s", j+1, b[j]))
			j++
		default:
			emit(fmt.Sprintf("  -%d: %s", i+1, a[i]))
			i++
		}
	}
	if len(out) > diffMaxLines {
		more := len(out) - diffMaxLines
		out = append(out[:diffMaxLines], fmt.Sprintf("  … %d more changed line(s)", more))
	}
	return strings.Join(out, "\n")
}

// logReconcile writes a one-line summary of a reconcile pass.
func logReconcile(stdout io.Writer, r reconcileResult) {
	if len(r.Written) > 0 {
		fmt.Fprintf(stdout, "Rendered %d Alethia-owned file(s) into the apps repo: %s\n", len(r.Written), strings.Join(r.Written, ", "))
	}
	if len(r.Removed) > 0 {
		fmt.Fprintf(stdout, "Removed %d Alethia-owned file(s) no longer rendered: %s\n", len(r.Removed), strings.Join(r.Removed, ", "))
	}
	for _, w := range r.Warnings {
		fmt.Fprintln(stdout, w)
	}
}
