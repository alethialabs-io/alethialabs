// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package drift

import (
	"strings"
	"testing"

	tfjson "github.com/hashicorp/terraform-json"
)

// The shape measured on prod 2026-12-21 (beta run 3, AWS "Cluster only"): the karpenter submodule's
// interruption queue, created with no policy, then given one by a separate aws_sqs_queue_policy.
const (
	sqsMod      = "module.karpenter[0]"
	sqsQueue    = "module.karpenter[0].aws_sqs_queue.this[0]"
	sqsPolicy   = "module.karpenter[0].aws_sqs_queue_policy.this[0]"
	sqsURL      = "https://sqs.eu-west-1.amazonaws.com/111122223333/Karpenter-beta"
	sqsARN      = "arn:aws:sqs:eu-west-1:111122223333:Karpenter-beta"
	sqsRedrive  = "module.sqs[0].aws_sqs_queue_redrive_policy.sqs_redrive_policy[\"jobs\"]"
	sqsModRedri = "module.sqs[0]"
)

// policyAsWritten is the document the attachment states: data.aws_iam_policy_document's rendering
// (indented, Sid first, single action as a string).
func policyAsWritten() string {
	return `{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SqsWrite",
      "Effect": "Allow",
      "Action": "sqs:SendMessage",
      "Resource": "` + sqsARN + `",
      "Principal": {"Service": ["sqs.amazonaws.com", "events.amazonaws.com"]}
    },
    {
      "Sid": "DenyHTTP",
      "Effect": "Deny",
      "Action": "sqs:*",
      "Resource": "` + sqsARN + `",
      "Principal": {"AWS": "*"},
      "Condition": {"StringEquals": {"aws:SecureTransport": ["false"]}}
    }
  ]
}`
}

// policyAsRead is the same document as the queue's Read reports it: compact, keys sorted, the
// statements in another order, the action as a one-element list and the principal list reordered.
func policyAsRead() string {
	return `{"Statement":[{"Action":"sqs:*","Condition":{"StringEquals":{"aws:SecureTransport":"false"}},"Effect":"Deny","Principal":{"AWS":"*"},"Resource":"` + sqsARN + `","Sid":"DenyHTTP"},` +
		`{"Action":["sqs:SendMessage"],"Effect":"Allow","Principal":{"Service":["events.amazonaws.com","sqs.amazonaws.com"]},"Resource":"` + sqsARN + `","Sid":"SqsWrite"}],"Version":"2012-10-17"}`
}

// sqsPlan builds a refresh-only plan whose only drift is the queue gaining queuePolicyNow, with an
// aws_sqs_queue_policy in state stating attached.
func sqsPlan(queuePolicyBefore, queuePolicyNow, attached string) *tfjson.Plan {
	queue := func(policy string) map[string]any {
		return map[string]any{"id": sqsURL, "url": sqsURL, "arn": sqsARN, "name": "Karpenter-beta", "policy": policy}
	}
	return &tfjson.Plan{
		PriorState: &tfjson.State{Values: &tfjson.StateValues{RootModule: &tfjson.StateModule{
			ChildModules: []*tfjson.StateModule{{
				Address: sqsMod,
				Resources: []*tfjson.StateResource{
					{Address: sqsQueue, Mode: tfjson.ManagedResourceMode, Type: "aws_sqs_queue", ProviderName: awsProv, AttributeValues: queue(queuePolicyNow)},
					{Address: sqsPolicy, Mode: tfjson.ManagedResourceMode, Type: "aws_sqs_queue_policy", ProviderName: awsProv, AttributeValues: map[string]any{
						"id": sqsURL, "queue_url": sqsURL, "policy": attached,
					}},
				},
			}},
		}}},
		ResourceDrift: []*tfjson.ResourceChange{{
			Address: sqsQueue, ModuleAddress: sqsMod, Mode: tfjson.ManagedResourceMode, Type: "aws_sqs_queue", ProviderName: awsProv,
			Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionUpdate}, Before: queue(queuePolicyBefore), After: queue(queuePolicyNow)},
		}},
	}
}

// TestSQSQueuePolicyAttachmentIsNotDrift is the prod false positive: the queue reports the policy its
// own aws_sqs_queue_policy attached, in the provider's spelling rather than the attachment's.
func TestSQSQueuePolicyAttachmentIsNotDrift(t *testing.T) {
	assertDrift(t, Analyze(sqsPlan("", policyAsRead(), policyAsWritten())), false, ReasonAssignmentBackReference)
	// A null recorded policy is the same empty container.
	p := sqsPlan("", policyAsRead(), policyAsWritten())
	p.ResourceDrift[0].Change.Before.(map[string]any)["policy"] = nil
	assertDrift(t, Analyze(p), false, ReasonAssignmentBackReference)
}

// TestSQSQueuePolicyNarrowings: every way an out-of-band policy could look like the attachment's.
func TestSQSQueuePolicyNarrowings(t *testing.T) {
	widened := strings.Replace(policyAsRead(), `"Principal":{"Service":["events.amazonaws.com","sqs.amazonaws.com"]}`, `"Principal":"*"`, 1)
	extraStmt := strings.Replace(policyAsRead(), `"Statement":[`, `"Statement":[{"Action":"sqs:ReceiveMessage","Effect":"Allow","Principal":"*","Resource":"*"},`, 1)
	lostDeny := `{"Statement":[{"Action":"sqs:SendMessage","Effect":"Allow","Principal":{"Service":["events.amazonaws.com","sqs.amazonaws.com"]},"Resource":"` + sqsARN + `","Sid":"SqsWrite"}],"Version":"2012-10-17"}`
	otherCond := strings.Replace(policyAsRead(), `"aws:SecureTransport":"false"`, `"aws:SecureTransport":"true"`, 1)

	cases := map[string]*tfjson.Plan{
		"a principal widened to *":                     sqsPlan("", widened, policyAsWritten()),
		"an extra statement":                           sqsPlan("", extraStmt, policyAsWritten()),
		"a statement removed":                          sqsPlan("", lostDeny, policyAsWritten()),
		"a condition value changed":                    sqsPlan("", otherCond, policyAsWritten()),
		"the queue already HELD a policy (an edit)":    sqsPlan(policyAsRead(), widened, policyAsWritten()),
		"the queue already held one, now the attached": sqsPlan(lostDeny, policyAsRead(), policyAsWritten()),
		"a policy that is not JSON":                    sqsPlan("", "not json", "not json"),
		"a JSON array, not a document":                 sqsPlan("", `["a"]`, `["a"]`),
	}
	otherQueue := sqsPlan("", policyAsRead(), policyAsWritten())
	otherQueue.PriorState.Values.RootModule.ChildModules[0].Resources[1].AttributeValues["queue_url"] = sqsURL + "-other"
	cases["the attachment is for ANOTHER queue"] = otherQueue

	otherModule := sqsPlan("", policyAsRead(), policyAsWritten())
	mods := otherModule.PriorState.Values.RootModule
	attachment := mods.ChildModules[0].Resources[1]
	attachment.Address = "module.other.aws_sqs_queue_policy.this[0]"
	mods.ChildModules[0].Resources = mods.ChildModules[0].Resources[:1]
	mods.ChildModules = append(mods.ChildModules, &tfjson.StateModule{Address: "module.other", Resources: []*tfjson.StateResource{attachment}})
	cases["the attachment sits in ANOTHER module instance"] = otherModule

	noAttachment := sqsPlan("", policyAsRead(), policyAsWritten())
	noAttachment.PriorState.Values.RootModule.ChildModules[0].Resources = noAttachment.PriorState.Values.RootModule.ChildModules[0].Resources[:1]
	cases["no attachment in state"] = noAttachment

	for name, plan := range cases {
		t.Run(name, func(t *testing.T) {
			assertDrift(t, Analyze(plan), true, "")
		})
	}
}

// TestSQSRedrivePolicyAttachment covers the template's own modules/sqs-sns, whose queues get their
// redrive policy from aws_sqs_queue_redrive_policy. SQS stores maxReceiveCount as a string.
func TestSQSRedrivePolicyAttachment(t *testing.T) {
	dlq := "arn:aws:sqs:eu-west-1:111122223333:jobs-dlq"
	written := `{"deadLetterTargetArn":"` + dlq + `","maxReceiveCount":5}`
	read := `{"maxReceiveCount":"5","deadLetterTargetArn":"` + dlq + `"}`
	st := sameViews(map[string]stateObject{
		sqsRedrive: awsObj("aws_sqs_queue_redrive_policy", sqsModRedri, map[string]any{"queue_url": sqsURL, "redrive_policy": written}),
	})
	sib := siblingScope{st: st, provider: awsProv, module: sqsModRedri}
	b := map[string]any{"id": sqsURL, "redrive_policy": ""}
	if got := awsSQSQueueAttachments(b, map[string]any{"id": sqsURL, "redrive_policy": read}, sib); strings.Join(got, ",") != "redrive_policy" {
		t.Fatalf("the attached redrive policy was not dismissed: %v", got)
	}
	other := `{"maxReceiveCount":"50","deadLetterTargetArn":"` + dlq + `"}`
	if got := awsSQSQueueAttachments(b, map[string]any{"id": sqsURL, "redrive_policy": other}, sib); got != nil {
		t.Fatalf("a redrive policy the attachment does not state was dismissed: %v", got)
	}
	if got := awsSQSQueueAttachments(map[string]any{"id": sqsURL}, map[string]any{"id": sqsURL + "x", "redrive_policy": read}, sib); got != nil {
		t.Fatalf("a changed queue id: %v", got)
	}
	if got := awsSQSQueueAttachments(b, map[string]any{"id": sqsURL, "redrive_policy": 5.0}, sib); got != nil {
		t.Fatalf("a non-string redrive policy: %v", got)
	}
	// An attachment whose own document is unreadable vouches for nothing.
	for name, doc := range map[string]any{"not a string": 5.0, "null": nil, "not JSON": "{", "not an object": `["x"]`} {
		bad := sameViews(map[string]stateObject{
			sqsRedrive: awsObj("aws_sqs_queue_redrive_policy", sqsModRedri, map[string]any{"queue_url": sqsURL, "redrive_policy": doc}),
		})
		if got := awsSQSQueueAttachments(b, map[string]any{"id": sqsURL, "redrive_policy": read}, siblingScope{st: bad, provider: awsProv, module: sqsModRedri}); got != nil {
			t.Errorf("an attachment with a %s document vouched for the queue: %v", name, got)
		}
	}
}

// TestSQSDocKeyEquivalence pins what the canonical form treats as the same document, and what not.
func TestSQSDocKeyEquivalence(t *testing.T) {
	same := [][2]string{
		{`{"a":"x"}`, `{"a":["x"]}`},
		{`{"a":["x","y"]}`, `{"a":["y","x","x"]}`},
		{`{"a":5}`, `{"a":"5"}`},
		{`{"a":true}`, `{"a":"true"}`},
		{`{"S":{"k":"v"}}`, `{"S":[{"k":"v"}]}`},
		{`{"b":1,"a":2}`, `{"a":2,"b":1}`},
	}
	for _, c := range same {
		a, okA := sqsDocKey(c[0])
		b, okB := sqsDocKey(c[1])
		if !okA || !okB || a != b {
			t.Errorf("%s and %s should be one document: %q vs %q", c[0], c[1], a, b)
		}
	}
	differ := [][2]string{
		{`{"a":"x"}`, `{"a":"y"}`},
		{`{"a":["x"]}`, `{"a":["x","y"]}`},
		{`{"a":"*"}`, `{"a":{"AWS":"*"}}`},
		{`{"a":null}`, `{"a":"null"}`},
		{`{"a":"x"}`, `{"b":"x"}`},
		{`{"a":[["x"]]}`, `{"a":["x"]}`},
	}
	for _, c := range differ {
		a, _ := sqsDocKey(c[0])
		b, _ := sqsDocKey(c[1])
		if a == b {
			t.Errorf("%s and %s must not be one document (%q)", c[0], c[1], a)
		}
	}
	for _, bad := range []string{"", "x", `[1]`, `"s"`, `{"a":1} trailing`, `{"a":1}{"b":2}`} {
		if _, ok := sqsDocKey(bad); ok {
			t.Errorf("sqsDocKey accepted %q", bad)
		}
	}
}
