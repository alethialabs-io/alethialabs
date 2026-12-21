// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package drift

import (
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"
)

// The SQS half of the aws ASSIGNMENT BACK-REFERENCE tier.
//
// Measured on prod 2026-12-21 (beta run 3, AWS "Cluster only", eu-west-1): the automatic drift check
// minutes after a clean deploy reported module.karpenter[0].aws_sqs_queue.this[0] "modified". The
// karpenter submodule of terraform-aws-modules/eks (v21.30.2, modules/karpenter/main.tf) creates the
// interruption queue with no `policy`, then attaches one with a SEPARATE aws_sqs_queue_policy. The
// queue is recorded with policy "", the attachment is made afterwards, and the queue's Read (policy
// is Optional+Computed) reports the attached document on the next refresh. The template's own
// modules/sqs-sns does the same for its queues' policies, and for their redrive and redrive-allow
// policies through aws_sqs_queue_redrive_policy and aws_sqs_queue_redrive_allow_policy. It is the
// aws_route_table / aws_route mechanism with a different pair of types, and the provider documents
// the queue argument and the attachment resource as conflicting, so the fix belongs here rather than
// in a third-party module.
//
// Each attribute is dismissed only when:
//   - the queue recorded it EMPTY ("" or null) — an out-of-band edit of a policy the queue already
//     held is never dismissed;
//   - the refreshed value is a JSON document that is EQUIVALENT (sqsDocKey) to the document an
//     attachment of the named type, in the same module instance and provider, states for this queue
//     URL in BOTH the recorded and the refreshed state. A policy written through the console or the
//     API, or one that differs from the attachment's by a single statement, principal, action,
//     resource or condition value, is not equivalent and stays drift.

// sqsAttachments maps each aws_sqs_queue attribute that a separate resource writes to that
// resource's type and its own attribute holding the same document.
var sqsAttachments = []struct{ queueAttr, typ, attr string }{
	{"policy", "aws_sqs_queue_policy", "policy"},
	{"redrive_policy", "aws_sqs_queue_redrive_policy", "redrive_policy"},
	{"redrive_allow_policy", "aws_sqs_queue_redrive_allow_policy", "redrive_allow_policy"},
}

// awsSQSQueueAttachments returns the queue attributes whose whole delta is the document a managed
// attachment in scope wrote, or nil.
func awsSQSQueueAttachments(before, after map[string]any, sib siblingScope) []string {
	url, ok := sameNonEmpty(before, after, "id")
	if !ok {
		return nil
	}
	var roots []string
	for _, a := range sqsAttachments {
		prior, ok := stringOrNull(before[a.queueAttr])
		if !ok || prior != "" {
			continue
		}
		now, ok := stringOrNull(after[a.queueAttr])
		if !ok || now == "" {
			continue
		}
		key, ok := sqsDocKey(now)
		if !ok {
			continue
		}
		declared := sib.declared(a.typ, func(v map[string]any) []string {
			if q, _ := v["queue_url"].(string); q != url {
				return nil
			}
			doc, ok := v[a.attr].(string)
			if !ok {
				return nil
			}
			k, ok := sqsDocKey(doc)
			if !ok {
				return nil
			}
			return []string{k}
		})
		if _, ok := declared[key]; ok {
			roots = append(roots, a.queueAttr)
		}
	}
	return roots
}

// sqsDocKey renders a JSON document (an IAM policy, a redrive policy) in a canonical form under
// which two documents are equal exactly when they grant and say the same thing, ignoring only what
// carries no meaning in these documents:
//   - object key order;
//   - the order of, and duplicates in, an array (every array in an IAM policy is a set: Statement,
//     Action, Resource, a principal list, a condition's values; so are sourceQueueArns);
//   - a lone value versus a one-element array of it ("sqs:SendMessage" ≡ ["sqs:SendMessage"]), the
//     two spellings IAM and SQS accept interchangeably and write back either way;
//   - a scalar's JSON type (5 ≡ "5", true ≡ "true"), because SQS stores redrive policies and IAM
//     condition values as strings and returns them so.
//
// Anything that is not a JSON object at the top refuses.
func sqsDocKey(doc string) (string, bool) {
	var v any
	dec := json.NewDecoder(strings.NewReader(doc))
	dec.UseNumber()
	if err := dec.Decode(&v); err != nil {
		return "", false
	}
	// One document and nothing after it: a decoder stops at the first value, so trailing text
	// would otherwise be ignored rather than refused.
	if _, err := dec.Token(); err != io.EOF {
		return "", false
	}
	obj, ok := v.(map[string]any)
	if !ok {
		return "", false
	}
	return canonicalDoc(obj), true
}

// canonicalDoc encodes an object under the equivalence sqsDocKey describes: its keys sorted, and
// each value through canonicalValue.
func canonicalDoc(obj map[string]any) string {
	keys := make([]string, 0, len(obj))
	for k := range obj {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteByte('{')
	for i, k := range keys {
		if i > 0 {
			b.WriteByte(',')
		}
		kb, _ := json.Marshal(k)
		b.Write(kb)
		b.WriteByte(':')
		b.WriteString(canonicalValue(obj[k]))
	}
	b.WriteByte('}')
	return b.String()
}

// canonicalValue encodes any value as a sorted, de-duplicated set of members: an array is the set
// of its elements, and anything else (an object, a scalar) is the one-element set of itself. So
// "Statement": {…} and "Statement": [{…}] encode alike, as do "Action": "a" and "Action": ["a"].
func canonicalValue(v any) string {
	set := map[string]struct{}{}
	if list, ok := v.([]any); ok {
		for _, e := range list {
			set[canonicalMember(e)] = struct{}{}
		}
	} else {
		set[canonicalMember(v)] = struct{}{}
	}
	members := make([]string, 0, len(set))
	for m := range set {
		members = append(members, m)
	}
	sort.Strings(members)
	return "[" + strings.Join(members, ",") + "]"
}

// canonicalMember is one member of a set: an object by its canonical encoding, a nested array as a
// set, a scalar by its quoted string form (so 5 and "5" are one member), null as null.
func canonicalMember(v any) string {
	switch t := v.(type) {
	case map[string]any:
		return canonicalDoc(t)
	case []any:
		return canonicalValue(t)
	case nil:
		return "null"
	case string:
		b, _ := json.Marshal(t)
		return string(b)
	default:
		b, _ := json.Marshal(fmt.Sprint(t))
		return string(b)
	}
}
