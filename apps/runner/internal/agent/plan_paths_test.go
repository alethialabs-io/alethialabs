// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

// decode parses a JSON literal for a test.
func decode(t *testing.T, s string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		t.Fatalf("decode %s: %v", s, err)
	}
	return v
}

// The path syntax must be the console's (apps/console/lib/jobs/changes.ts `step`) byte for byte.
func TestPathStep_MatchesTheConsoleSyntax(t *testing.T) {
	cases := []struct {
		prefix string
		key    any
		want   string
	}{
		{"", "tags", "tags"},
		{"tags", "Name", "tags.Name"},
		{"tags", "kubernetes.io/role", `tags["kubernetes.io/role"]`},
		{"", "1st", `["1st"]`},
		{"tags", `a"b<c>&`, `tags["a\"b<c>&"]`},
		{"rules", 0, "rules[0]"},
		{"rules", float64(3), "rules[3]"},
		{"x", true, "x"},
		{"x", "with-dash_ok", "x.with-dash_ok"},
	}
	for _, c := range cases {
		if got := pathStep(c.prefix, c.key); got != c.want {
			t.Errorf("pathStep(%q, %#v) = %q, want %q", c.prefix, c.key, got, c.want)
		}
	}
}

func TestChangedPaths(t *testing.T) {
	before := decode(t, `{"name":"a","tags":{"env":"dev"},"rules":[{"port":80}],"empty":{},"list":[],"gone":"x","same":1}`)
	after := decode(t, `{"name":"b","tags":{"env":"dev","team":"core"},"rules":[{"port":443}],"empty":{},"list":[],"same":1}`)
	got, cut := changedPaths(before, after, decode(t, `{"id":true,"nested":{"deep":[false,true]}}`), nil)
	want := []any{"gone", "id", "name", "nested.deep[1]", "rules[0].port", "tags.team"}
	if cut || !reflect.DeepEqual(got, want) {
		t.Fatalf("changedPaths = %#v (cut %v), want %#v", got, cut, want)
	}
	// A create has no before: every known leaf is a change.
	got, _ = changedPaths(nil, decode(t, `{"a":1,"b":{}}`), nil, nil)
	if !reflect.DeepEqual(got, []any{"a", "b"}) {
		t.Errorf("a create's changed_paths = %#v", got)
	}
}

// Nothing below a sensitive path is ever named — the keys of a sensitive map can be secrets — but
// its change is still reported, as one path.
func TestChangedPaths_NeverNamesBelowASensitivePath(t *testing.T) {
	before := decode(t, `{"env":{"API_KEY_abc123":"v1"},"same":{"k":"v"}}`)
	after := decode(t, `{"env":{"API_KEY_def456":"v2"},"same":{"k":"v"}}`)
	sens := sensitiveSet(decode(t, `{"env":true,"same":true}`), nil)
	got, _ := changedPaths(before, after, decode(t, `{"env":{"API_KEY_new":true}}`), sens)
	if !reflect.DeepEqual(got, []any{"env"}) {
		t.Fatalf("changedPaths = %#v, want [env]", got)
	}
	// An unknown mask that marks nothing below a sensitive path adds nothing.
	got, _ = changedPaths(before, before, decode(t, `{"env":{"x":false,"y":[false],"z":{}}}`), sens)
	if len(got) != 0 {
		t.Errorf("an empty unknown mask under a sensitive path added %#v", got)
	}
}

func TestSensitiveSetAndCap(t *testing.T) {
	set := sensitiveSet(decode(t, `{"a":true,"b":{"c":true,"d":false},"l":[false,true]}`), decode(t, `{"a":true,"e":true}`))
	got, cut := sortedPaths(set)
	if cut || !reflect.DeepEqual(got, []any{"a", "b.c", "e", "l[1]"}) {
		t.Fatalf("sensitive paths = %#v (cut %v)", got, cut)
	}
	many := map[string]bool{}
	for i := 0; i < maxRecordedPaths+5; i++ {
		many[fmt.Sprintf("k%04d", i)] = true
	}
	got, cut = sortedPaths(many)
	if !cut || len(got) != maxRecordedPaths || got[0] != "k0000" {
		t.Fatalf("sortedPaths cap: len %d, cut %v", len(got), cut)
	}
}

func TestReplacePaths(t *testing.T) {
	got := replacePaths(decode(t, `[["engine"],["tags","kubernetes.io/role"],["rules",0,"port"],"not-a-path",[]]`))
	// A path already rendered (by an earlier recordPaths) is kept as it is.
	want := []any{"engine", `tags["kubernetes.io/role"]`, "rules[0].port", "not-a-path"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("replacePaths = %#v, want %#v", got, want)
	}
	if replacePaths("nope") != nil {
		t.Error("replacePaths of a non-list is not nil")
	}
}

func TestRecordPaths(t *testing.T) {
	c := decode(t, `{
		"before":{"engine":"mysql","password":"old-never-posted","token":"becomes-sensitive-never-posted"},
		"before_sensitive":{"password":true},
		"after":{"engine":"postgres","password":"new-never-posted","token":"t-never-posted"},
		"after_sensitive":{"password":true,"token":true},
		"replace_paths":[["engine"]]
	}`).(map[string]any)
	change := map[string]any{}
	recordPaths(change, c)
	blob, _ := json.Marshal(change)
	if strings.Contains(string(blob), "never-posted") {
		t.Fatalf("recordPaths kept a sensitive value: %s", blob)
	}
	want := map[string]any{
		"before":          map[string]any{"engine": "mysql"},
		"sensitive_paths": []any{"password", "token"},
		"changed_paths":   []any{"engine", "password", "token"},
		"replace_paths":   []any{"engine"},
	}
	if !reflect.DeepEqual(change, want) {
		t.Fatalf("recordPaths = %#v\nwant %#v", change, want)
	}
	// Recording its own output again changes nothing, though the sensitive values it would need to
	// compute the lists again are gone.
	again := map[string]any{}
	recordPaths(again, decode(t, string(blob)).(map[string]any))
	if !reflect.DeepEqual(again, want) {
		t.Fatalf("recordPaths of its own output = %#v\nwant %#v", again, want)
	}
	// A change without prior values gets no changed_paths: nothing to compare.
	none := map[string]any{}
	recordPaths(none, map[string]any{"after": map[string]any{"a": 1}})
	if _, ok := none["changed_paths"]; ok {
		t.Errorf("a change without before got changed_paths: %#v", none)
	}
	// A mask whose shape does not fit drops the before value; a create's null before is kept out;
	// a cut list says so.
	many := map[string]any{}
	for i := 0; i < maxRecordedPaths+1; i++ {
		many[fmt.Sprintf("k%04d", i)] = i
	}
	change = map[string]any{}
	recordPaths(change, map[string]any{"before": map[string]any{"a": 1}, "before_sensitive": []any{true}, "after": many})
	if _, ok := change["before"]; ok {
		t.Errorf("a misshapen mask kept before: %#v", change["before"])
	}
	if change["paths_truncated"] != true {
		t.Error("a cut list was not marked")
	}
	change = map[string]any{}
	recordPaths(change, map[string]any{"before": nil, "after": map[string]any{"a": 1}})
	if v, ok := change["before"]; ok && v != nil {
		t.Errorf("a create's before = %#v", v)
	}
	if !reflect.DeepEqual(change["changed_paths"], []any{"a"}) {
		t.Errorf("a create's changed_paths = %#v", change["changed_paths"])
	}
}
