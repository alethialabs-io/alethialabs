// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// withQueue returns the realistic config carrying one queue with the given provider_config.
func withQueue(pc map[string]any) *types.ProjectConfig {
	c := realisticConfig()
	c.Queues = []types.ProjectQueueConfig{{Name: "jobs", ProviderConfig: pc}}
	return c
}

// sqsEntry returns the `sqs_queues` entry the AWS provider renders for the queue named "jobs".
func sqsEntry(t *testing.T, cfg *types.ProjectConfig) map[string]interface{} {
	t.Helper()
	queues, ok := (&awsProvider{}).ProviderTfvars(cfg)["sqs_queues"].(map[string]interface{})
	if !ok {
		t.Fatal("sqs_queues is not rendered as a map")
	}
	entry, ok := queues["jobs"].(map[string]interface{})
	if !ok {
		t.Fatalf("sqs_queues has no entry for jobs: %v", queues)
	}
	return entry
}

// TestSQSDeadLetterQueueReachesTheTemplate is ledger D8: a queue that asks for a dead-letter queue
// gets one. Before the fix `dlq_enable` was written false on every entry and reserved, so this test
// fails on the old builder at its first assertion.
func TestSQSDeadLetterQueueReachesTheTemplate(t *testing.T) {
	on := sqsEntry(t, withQueue(map[string]any{"dlq_enable": true, "dlq_max_receive_count": float64(5)}))
	if on["dlq_enable"] != true {
		t.Errorf("dlq_enable = %v with the queue asking for one, want true", on["dlq_enable"])
	}
	if on["dlq_max_receive_count"] != 5 {
		t.Errorf("dlq_max_receive_count = %v, want 5", on["dlq_max_receive_count"])
	}

	// Unset: the entry still says off (a stable tfvars shape), and the receive count is left to the
	// template default.
	off := sqsEntry(t, withQueue(nil))
	if off["dlq_enable"] != false {
		t.Errorf("dlq_enable = %v with nothing set, want false", off["dlq_enable"])
	}
	if _, present := off["dlq_max_receive_count"]; present {
		t.Errorf("dlq_max_receive_count = %v with nothing set, want it absent", off["dlq_max_receive_count"])
	}

	// A malformed value never reaches the template raw, even on a path that skips validation.
	bad := sqsEntry(t, withQueue(map[string]any{"dlq_enable": "yes", "dlq_max_receive_count": "lots"}))
	if bad["dlq_enable"] != false {
		t.Errorf("dlq_enable = %v from a non-bool, want false", bad["dlq_enable"])
	}
	if _, present := bad["dlq_max_receive_count"]; present {
		t.Errorf("dlq_max_receive_count = %v from a non-number, want it absent", bad["dlq_max_receive_count"])
	}
}

// TestSQSDeadLetterQueueValidation pins the refusals: each names the queue and the field, and a valid
// setting (or none) is accepted.
func TestSQSDeadLetterQueueValidation(t *testing.T) {
	p := &awsProvider{}
	accepted := []map[string]any{
		nil,
		{"dlq_enable": false},
		{"dlq_enable": true},
		{"dlq_enable": true, "dlq_max_receive_count": float64(1)},
		{"dlq_enable": true, "dlq_max_receive_count": float64(1000)},
		{"dlq_enable": true, "dlq_max_receive_count": 3},
	}
	for _, pc := range accepted {
		if err := p.ValidateConfig(withQueue(pc)); err != nil {
			t.Errorf("refused %v: %v", pc, err)
		}
	}
	refused := []struct {
		pc    map[string]any
		field string
	}{
		{map[string]any{"dlq_enable": "true"}, "provider_config.dlq_enable"},
		{map[string]any{"dlq_max_receive_count": float64(0)}, "provider_config.dlq_max_receive_count"},
		{map[string]any{"dlq_max_receive_count": float64(1001)}, "provider_config.dlq_max_receive_count"},
		{map[string]any{"dlq_max_receive_count": 2.5}, "provider_config.dlq_max_receive_count"},
		{map[string]any{"dlq_max_receive_count": "10"}, "provider_config.dlq_max_receive_count"},
	}
	for _, tc := range refused {
		err := p.ValidateConfig(withQueue(tc.pc))
		if err == nil {
			t.Errorf("accepted %v", tc.pc)
			continue
		}
		if !strings.Contains(err.Error(), `queue "jobs"`) || !strings.Contains(err.Error(), tc.field) {
			t.Errorf("refusal %q does not name the queue and %s", err, tc.field)
		}
	}
}
