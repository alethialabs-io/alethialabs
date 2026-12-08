// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package verify

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
)

// The canonical receipt form (#9069) — what a receipt signature and its Rekor anchor digest are
// computed over. It has to be reproducible by a verifier that is OLDER than the signer, from a
// receipt that has been through Postgres jsonb (which keeps no key order) and through a CLI that
// re-encodes it from a map (which sorts keys). Neither keeps the original bytes, so the rule is a
// re-canonicalization that does not depend on the verifier knowing every field:
//
//  1. Each object of a receipt-1 type (receipt1Order) emits the receipt-1 keys it carries first,
//     in their receipt-1 declaration order. This is exactly what encoding/json produced for every
//     receipt signed before this rule, so those receipts keep their bytes.
//  2. Every OTHER key of that object — a field added after receipt-1, known to this build or not —
//     follows, sorted by key (bytewise). Objects of any other type sort all of their keys.
//  3. Values are encoding/json's: strings with its escaping (HTML-safe), numbers as written.
//
// The signer goes through the same function (Receipt.MarshalJSON), so where a new field is
// declared in the struct cannot change what is signed, and an old verifier can place a field it
// has never heard of. A field this build does not know is carried from the decoded document
// (Receipt.wire) and is covered by the signature like any other: tampering with it, removing it
// or adding one breaks verification.

// receipt1Order is the frozen key order of every object type in an elench-receipt-1 receipt.
// It is NOT the struct's current field list: never edit an entry. A new field goes in the struct
// only, and rule 2 places it.
var receipt1Order = map[reflect.Type][]string{
	reflect.TypeFor[Receipt](): {
		"version", "plan_sha256", "tofu_version", "provider_versions", "catalog_version",
		"provider", "verdict", "report", "exception", "runner", "evaluated_at",
	},
	reflect.TypeFor[RecordedException](): {"controls", "reason", "by", "expiry"},
	reflect.TypeFor[Report]():            {"verdict", "catalog_version", "provider", "controls", "summary"},
	reflect.TypeFor[ControlResult](): {
		"id", "title", "severity", "status", "frameworks", "provider", "findings", "coverage",
	},
	reflect.TypeFor[Finding](): {"address", "message"},
	reflect.TypeFor[Summary](): {"pass", "fail", "warn", "not_evaluable"},
}

// MarshalJSON encodes a receipt in its canonical form (see the rule above), including any field
// the receipt was decoded with that this build does not model. It is what Sign, Verify,
// AnchorDigest and VerifyAnchor hash and sign, through canonicalBytes.
func (r Receipt) MarshalJSON() ([]byte, error) {
	out, _, err := r.canonical()
	return out, err
}

// UnmarshalJSON decodes a receipt and, when the document carries fields this build does not
// model, keeps the document so those fields stay part of the canonical bytes. A receipt with
// only known fields keeps no copy, so it compares equal to one built in memory.
func (r *Receipt) UnmarshalJSON(b []byte) error {
	if bytes.Equal(bytes.TrimSpace(b), []byte("null")) {
		return nil // encoding/json's convention: null leaves the value alone
	}
	type plain Receipt
	var p plain
	if err := json.Unmarshal(b, &p); err != nil {
		return err
	}
	*r = Receipt(p)
	r.wire = append(json.RawMessage(nil), b...)
	if len(r.UnknownFields()) == 0 {
		r.wire = nil
	}
	return nil
}

// UnknownFields lists, as dotted paths ("tofu_version_note", "report.controls[0].x"), the
// fields the receipt was decoded with that this build does not model. They are verified with
// the rest of the receipt but not rendered by anything that reads the typed fields.
func (r Receipt) UnknownFields() []string {
	_, unknown, _ := r.canonical()
	return unknown
}

// canonical merges the receipt's typed encoding with the fields of its decoded document that
// the Receipt type does not model, orders the result by the canonical rule, and returns the bytes
// plus the paths of the unmodelled fields. Known values always come from the typed fields, so a
// field changed after decoding is what gets signed or verified, never the stale decoded copy.
func (r Receipt) canonical() ([]byte, []string, error) {
	type plain Receipt // drops the methods, so this does not recurse
	known, err := json.Marshal(plain(r))
	if err != nil {
		return nil, nil, err
	}
	// Both inputs are valid JSON: `known` is encoding/json's output, and `wire` is only ever set
	// from a document json.Unmarshal accepted.
	var wire *jnode
	if len(r.wire) > 0 {
		wire = parseJSON(r.wire)
	}
	var unknown []string
	out := mergeNode(reflect.TypeFor[Receipt](), parseJSON(known), wire, "", &unknown)
	var buf bytes.Buffer
	out.encode(&buf)
	slices.Sort(unknown)
	return buf.Bytes(), unknown, nil
}

// mergeNode walks the typed encoding `k` of a value of type t beside its decoded-document twin
// `w` (nil when there is none), appends the object keys t does not model, and orders each object.
func mergeNode(t reflect.Type, k, w *jnode, path string, unknown *[]string) *jnode {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch {
	case t.Kind() == reflect.Struct && k.kind == kindObject:
		fields := jsonFieldTypes(t)
		var wobj *jnode
		if w != nil && w.kind == kindObject {
			wobj = w
		}
		out := &jnode{kind: kindObject}
		for i, key := range k.keys {
			out.set(key, mergeNode(fields[key], k.vals[i], wobj.get(key), joinPath(path, key), unknown))
		}
		for i, key := range wobj.objKeys() {
			if !isModelled(fields, key) {
				out.set(key, sortedNode(wobj.vals[i]))
				*unknown = append(*unknown, joinPath(path, key))
			}
		}
		out.order(receipt1Order[t])
		return out
	case (t.Kind() == reflect.Slice || t.Kind() == reflect.Array) && k.kind == kindArray:
		out := &jnode{kind: kindArray, elems: make([]*jnode, len(k.elems))}
		for i, e := range k.elems {
			var we *jnode
			if w != nil && w.kind == kindArray && len(w.elems) == len(k.elems) {
				we = w.elems[i]
			}
			out.elems[i] = mergeNode(t.Elem(), e, we, fmt.Sprintf("%s[%d]", path, i), unknown)
		}
		return out
	default:
		// Scalars, nulls and maps: encoding/json's own bytes (it already sorts map keys).
		return k
	}
}

// joinPath appends an object key to a dotted path.
func joinPath(path, key string) string {
	if path == "" {
		return key
	}
	return path + "." + key
}

// isModelled reports whether encoding/json would decode `key` into one of the struct's fields —
// an exact match, or the case-insensitive match it also accepts. Such a key is part of the typed
// view, not an unknown field.
func isModelled(fields map[string]reflect.Type, key string) bool {
	for name := range fields {
		if strings.EqualFold(name, key) {
			return true
		}
	}
	return false
}

// jsonFieldTypes maps each JSON key a struct (de)serializes under to its field type. The receipt
// types tag every exported field with a name and embed nothing (TestReceiptTypesTagEveryField
// holds them to that), so this needs only the tag's name.
func jsonFieldTypes(t reflect.Type) map[string]reflect.Type {
	out := make(map[string]reflect.Type, t.NumField())
	for i := range t.NumField() {
		if f := t.Field(i); f.IsExported() {
			name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
			out[name] = f.Type
		}
	}
	return out
}

// sortedNode re-encodes a value from the decoded document canonically: object keys sorted at
// every level, strings with encoding/json's escaping, every other literal as written.
func sortedNode(n *jnode) *jnode {
	switch n.kind {
	case kindObject:
		out := &jnode{kind: kindObject}
		for i, key := range n.keys {
			out.set(key, sortedNode(n.vals[i]))
		}
		out.order(nil)
		return out
	case kindArray:
		out := &jnode{kind: kindArray, elems: make([]*jnode, len(n.elems))}
		for i, e := range n.elems {
			out.elems[i] = sortedNode(e)
		}
		return out
	default:
		if n.lit[0] == '"' {
			return &jnode{kind: kindScalar, lit: quote(unquote(n.lit))}
		}
		return n
	}
}

// quote encodes a string the way encoding/json does (HTML-safe escaping). It cannot fail.
func quote(s string) []byte {
	b, _ := json.Marshal(s)
	return b
}

// unquote decodes a JSON string literal the parser has already delimited in valid JSON.
func unquote(lit []byte) string {
	var s string
	_ = json.Unmarshal(lit, &s)
	return s
}

// ── a minimal order-preserving JSON tree ────────────────────────────────────────────────────
//
// encoding/json decodes objects into maps, which lose key order; the canonical form needs it.
// The parser trusts its input to be valid JSON (see canonical), so it has no error paths.

const (
	kindScalar = iota
	kindObject
	kindArray
)

// jnode is one JSON value: an object (ordered keys), an array, or a scalar kept as its literal.
type jnode struct {
	kind  int
	keys  []string
	vals  []*jnode
	elems []*jnode
	lit   []byte
}

// get returns the value of an object key — the last one, as encoding/json decodes duplicates —
// or nil (also for a nil node).
func (n *jnode) get(key string) *jnode {
	var v *jnode
	for i, k := range n.objKeys() {
		if k == key {
			v = n.vals[i]
		}
	}
	return v
}

// objKeys returns an object's keys, or none for a nil node.
func (n *jnode) objKeys() []string {
	if n == nil {
		return nil
	}
	return n.keys
}

// set adds an object key, replacing an earlier one of the same name (a later duplicate wins).
func (n *jnode) set(key string, v *jnode) {
	if i := slices.Index(n.keys, key); i >= 0 {
		n.vals[i] = v
		return
	}
	n.keys = append(n.keys, key)
	n.vals = append(n.vals, v)
}

// order sorts an object's (distinct) keys: those in `first` lead, in that order; the rest follow
// sorted bytewise.
func (n *jnode) order(first []string) {
	var idx []int
	for _, f := range first {
		if i := slices.Index(n.keys, f); i >= 0 {
			idx = append(idx, i)
		}
	}
	var rest []int
	for i, k := range n.keys {
		if !slices.Contains(first, k) {
			rest = append(rest, i)
		}
	}
	slices.SortFunc(rest, func(a, b int) int { return strings.Compare(n.keys[a], n.keys[b]) })
	idx = append(idx, rest...)
	keys := make([]string, len(idx))
	vals := make([]*jnode, len(idx))
	for i, j := range idx {
		keys[i], vals[i] = n.keys[j], n.vals[j]
	}
	n.keys, n.vals = keys, vals
}

// encode writes the node as compact JSON, keys escaped the way encoding/json escapes them.
func (n *jnode) encode(buf *bytes.Buffer) {
	switch n.kind {
	case kindObject:
		buf.WriteByte('{')
		for i, key := range n.keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			buf.Write(quote(key))
			buf.WriteByte(':')
			n.vals[i].encode(buf)
		}
		buf.WriteByte('}')
	case kindArray:
		buf.WriteByte('[')
		for i, e := range n.elems {
			if i > 0 {
				buf.WriteByte(',')
			}
			e.encode(buf)
		}
		buf.WriteByte(']')
	default:
		buf.Write(n.lit)
	}
}

// parseJSON parses one valid JSON document into an order-preserving tree.
func parseJSON(b []byte) *jnode {
	p := &jparser{b: b}
	return p.value()
}

// jparser is a recursive-descent reader over valid JSON.
type jparser struct {
	b []byte
	i int
}

// ws skips JSON whitespace.
func (p *jparser) ws() {
	for p.i < len(p.b) && bytes.IndexByte([]byte(" \t\n\r"), p.b[p.i]) >= 0 {
		p.i++
	}
}

// next skips whitespace and consumes one structural byte, returning it.
func (p *jparser) next() byte {
	p.ws()
	c := p.b[p.i]
	p.i++
	return c
}

// peek skips whitespace and returns the next byte without consuming it.
func (p *jparser) peek() byte {
	p.ws()
	return p.b[p.i]
}

// value reads any JSON value.
func (p *jparser) value() *jnode {
	switch p.peek() {
	case '{':
		p.i++
		n := &jnode{kind: kindObject}
		if p.peek() == '}' {
			p.i++
			return n
		}
		for {
			p.ws()
			key := unquote(p.scalar())
			p.next() // ':'
			n.keys = append(n.keys, key)
			n.vals = append(n.vals, p.value())
			if p.next() == '}' {
				return n
			}
		}
	case '[':
		p.i++
		n := &jnode{kind: kindArray}
		if p.peek() == ']' {
			p.i++
			return n
		}
		for {
			n.elems = append(n.elems, p.value())
			if p.next() == ']' {
				return n
			}
		}
	default:
		p.ws()
		return &jnode{kind: kindScalar, lit: p.scalar()}
	}
}

// scalar reads a string, number, true, false or null and returns its literal bytes.
func (p *jparser) scalar() []byte {
	start := p.i
	if p.b[p.i] == '"' {
		for p.i++; p.b[p.i] != '"'; p.i++ {
			if p.b[p.i] == '\\' {
				p.i++
			}
		}
		p.i++
		return p.b[start:p.i]
	}
	for p.i < len(p.b) && bytes.IndexByte([]byte(",]}: \t\n\r"), p.b[p.i]) < 0 {
		p.i++
	}
	return p.b[start:p.i]
}
