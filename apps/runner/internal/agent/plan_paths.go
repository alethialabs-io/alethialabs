// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bytes"
	"encoding/json"
	"regexp"
	"sort"
	"strconv"
)

// The attribute PATHS a plan's resource change records beside its values (Jobs S1): which paths
// changed, which OpenTofu marks sensitive, and which force a replacement. Paths only — never a
// value — so the console can say "hidden · sensitive" for a path whose value the runner dropped,
// and mark the rows that changed.
//
// The syntax is the console's (apps/console/lib/jobs/changes.ts, `step`): an identifier key is
// `.name` (no dot at the root), any other key is `["key"]` in JSON quoting, and a list index is
// `[0]`. The two sides must agree byte for byte, or a sensitive path would not match its row.

// maxRecordedPaths bounds each path list on one resource change.
const maxRecordedPaths = 500

// identKey is the console's IDENT: a key written with a dot.
var identKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]*$`)

// pathStep appends one key or index to a path.
func pathStep(prefix string, key any) string {
	switch k := key.(type) {
	case int:
		return prefix + "[" + strconv.Itoa(k) + "]"
	case float64:
		// A replace_paths index arrives from JSON as a number.
		return prefix + "[" + strconv.FormatInt(int64(k), 10) + "]"
	case string:
		if identKey.MatchString(k) {
			if prefix == "" {
				return k
			}
			return prefix + "." + k
		}
		return prefix + "[" + jsonQuote(k) + "]"
	default:
		return prefix
	}
}

// jsonQuote quotes s as JSON.stringify does: without escaping <, > and &.
func jsonQuote(s string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	return string(bytes.TrimRight(buf.Bytes(), "\n"))
}

// leaves flattens a value into its leaf paths and their JSON text. An empty object or list is a
// leaf of its own; null is absent. A path in `stop` (a sensitive one) is one leaf, whole: the keys
// inside a sensitive map can be secrets themselves, so no path below it is ever recorded.
func leaves(v any, prefix string, out map[string]string, stop map[string]bool) {
	if v != nil && prefix != "" && stop[prefix] {
		b, _ := json.Marshal(v)
		out[prefix] = string(b)
		return
	}
	switch val := v.(type) {
	case nil:
		return
	case map[string]any:
		if len(val) == 0 && prefix != "" {
			out[prefix] = "{}"
		}
		for k, member := range val {
			leaves(member, pathStep(prefix, k), out, stop)
		}
	case []any:
		if len(val) == 0 && prefix != "" {
			out[prefix] = "[]"
		}
		for i, member := range val {
			leaves(member, pathStep(prefix, i), out, stop)
		}
	default:
		if prefix != "" {
			b, _ := json.Marshal(val)
			out[prefix] = string(b)
		}
	}
}

// markedPaths collects the paths a sensitive or unknown mask marks with `true`, at the depth it
// marks them (a marked object is one path, not its members). A mark at or below a path in `stop`
// is recorded as that path: nothing below a sensitive path is named.
func markedPaths(mask any, prefix string, out map[string]bool, stop map[string]bool) {
	if prefix != "" && stop[prefix] {
		if marksAny(mask) {
			out[prefix] = true
		}
		return
	}
	switch m := mask.(type) {
	case bool:
		if m && prefix != "" {
			out[prefix] = true
		}
	case map[string]any:
		for k, member := range m {
			markedPaths(member, pathStep(prefix, k), out, stop)
		}
	case []any:
		for i, member := range m {
			markedPaths(member, pathStep(prefix, i), out, stop)
		}
	}
}

// marksAny reports whether a mask marks anything at or below it.
func marksAny(mask any) bool {
	switch m := mask.(type) {
	case bool:
		return m
	case map[string]any:
		for _, member := range m {
			if marksAny(member) {
				return true
			}
		}
	case []any:
		for _, member := range m {
			if marksAny(member) {
				return true
			}
		}
	}
	return false
}

// sortedPaths is the set as a sorted list, cut at maxRecordedPaths; true when it was cut.
func sortedPaths(set map[string]bool) ([]any, bool) {
	list := make([]string, 0, len(set))
	for p := range set {
		list = append(list, p)
	}
	sort.Strings(list)
	cut := len(list) > maxRecordedPaths
	if cut {
		list = list[:maxRecordedPaths]
	}
	out := make([]any, len(list))
	for i, p := range list {
		out[i] = p
	}
	return out, cut
}

// changedPaths lists the leaf paths whose value differs between before and after, or that only one
// side has, plus every path the unknown mask marks (its value is decided by the apply, which is
// how OpenTofu's own plan output shows it: "~ … (known after apply)"). It compares the raw values
// — sensitive ones included, because "this secret changed" is what OpenTofu says too — and records
// only the paths; a sensitive path is compared whole and named once.
func changedPaths(before, after, afterUnknown any, sensitive map[string]bool) ([]any, bool) {
	b, a := map[string]string{}, map[string]string{}
	leaves(before, "", b, sensitive)
	leaves(after, "", a, sensitive)
	changed := map[string]bool{}
	markedPaths(afterUnknown, "", changed, sensitive)
	for p, v := range a {
		if b[p] != v {
			changed[p] = true
		}
	}
	for p := range b {
		if _, ok := a[p]; !ok {
			changed[p] = true
		}
	}
	return sortedPaths(changed)
}

// sensitiveSet is the set of paths either sensitive mask marks.
func sensitiveSet(beforeSensitive, afterSensitive any) map[string]bool {
	set := map[string]bool{}
	markedPaths(beforeSensitive, "", set, nil)
	markedPaths(afterSensitive, "", set, nil)
	return set
}

// replacePaths renders OpenTofu's `replace_paths` (each a list of keys and indexes) as paths, and
// keeps a path already rendered; empty for anything else.
func replacePaths(raw any) []any {
	list, ok := raw.([]any)
	if !ok {
		return nil
	}
	out := []any{}
	for _, p := range list {
		if done, ok := p.(string); ok {
			// Recorded already, by recordPaths.
			out = append(out, done)
			continue
		}
		steps, ok := p.([]any)
		if !ok {
			continue
		}
		path := ""
		for _, k := range steps {
			path = pathStep(path, k)
		}
		if path != "" {
			out = append(out, path)
		}
	}
	return out
}

// recordPaths adds the before-values and the three path lists to a reduced resource change (S1).
// `before` is kept without any value EITHER sensitive mask marks (an attribute that becomes
// sensitive keeps its old value hidden too); a mask whose shape does not fit drops the value.
//
// It is IDEMPOTENT: given a change it reduced before — no masks, the path lists already there — it
// records the same thing again. A list already present is kept, because it cannot be computed again
// from values whose sensitive members are gone. Only a change that carries `before` gets
// changed_paths: without the prior values there is nothing to compare, and the console reads a
// missing list as "not known", which is the truth.
func recordPaths(change map[string]any, c map[string]any) {
	beforeSensitive := c["before_sensitive"]
	before, hasBefore := c["before"]
	if hasBefore {
		if v, keep := plannedValue(before, beforeSensitive, c["after_sensitive"]); keep {
			change["before"] = v
		}
	}
	set := sensitiveSet(beforeSensitive, c["after_sensitive"])
	for _, p := range stringList(c["sensitive_paths"]) {
		set[p] = true
	}
	sensitive, cut := sortedPaths(set)
	if len(sensitive) > 0 {
		change["sensitive_paths"] = sensitive
	}
	if kept, ok := c["changed_paths"].([]any); ok {
		change["changed_paths"] = stringAnys(stringList(kept))
	} else if hasBefore {
		changed, cutC := changedPaths(before, c["after"], c["after_unknown"], set)
		change["changed_paths"] = changed
		cut = cut || cutC
	}
	if rp := replacePaths(c["replace_paths"]); len(rp) > 0 {
		change["replace_paths"] = rp
	}
	if cut || c["paths_truncated"] == true {
		change["paths_truncated"] = true
	}
}

// stringList is the strings of a JSON list; anything else in it, or a non-list, is left out.
func stringList(raw any) []string {
	list, _ := raw.([]any)
	out := make([]string, 0, len(list))
	for _, v := range list {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// stringAnys is a string list as a JSON list.
func stringAnys(list []string) []any {
	out := make([]any, len(list))
	for i, s := range list {
		out[i] = s
	}
	return out
}
