// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"fmt"
	"math"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The AWS dead-letter queue (service ledger D8).
//
// infra/templates/project/aws/modules/sqs-sns builds a dead-letter queue, its redrive policy and its
// redrive-allow policy for every `sqs_queues` entry with `dlq_enable = true`. Until this file,
// buildSQSQueues wrote `dlq_enable = false` into every entry AND reserved the key, so no surface could
// turn it on: the template's whole dead-letter path was unreachable. Two queue settings now carry it,
// read from the queue's provider_config and checked here before anything is provisioned:
//
//   - `dlq_enable` (bool): build the dead-letter queue. Off when unset.
//   - `dlq_max_receive_count` (whole number, 1 to 1000): receives before SQS moves a message to the
//     dead-letter queue. The template default (10) applies when unset; 1 to 1000 is the range
//     SQS accepts for a redrive policy's maxReceiveCount.
//
// Both keys stay reserved in the generic merge: they are consumed here, and a value this file refuses
// must not be re-injected raw by the passthrough.
const (
	sqsDLQEnableKey          = "dlq_enable"
	sqsDLQMaxReceiveCountKey = "dlq_max_receive_count"
	sqsMaxReceiveCountMin    = 1
	sqsMaxReceiveCountMax    = 1000
)

// sqsDLQEnabled reports whether the queue asks for a dead-letter queue. A value that is not a bool is
// refused by validateSQSDeadLetterQueues; on the paths that skip validation (destroy, drift) it reads
// as off, the value every entry carried before.
func sqsDLQEnabled(q types.ProjectQueueConfig) bool {
	b, ok := q.ProviderConfig[sqsDLQEnableKey].(bool)
	return ok && b
}

// sqsDLQMaxReceiveCount returns the queue's receive count when it is a whole number in SQS's range.
func sqsDLQMaxReceiveCount(q types.ProjectQueueConfig) (int, bool) {
	f, ok := wholeNumber(q.ProviderConfig[sqsDLQMaxReceiveCountKey])
	if !ok || f < sqsMaxReceiveCountMin || f > sqsMaxReceiveCountMax {
		return 0, false
	}
	return int(f), true
}

// wholeNumber reads a JSON number (float64 after decoding, or an int from Go callers) that has no
// fractional part.
func wholeNumber(v any) (float64, bool) {
	switch n := v.(type) {
	case int:
		return float64(n), true
	case float64:
		if n != math.Trunc(n) || math.IsInf(n, 0) {
			return 0, false
		}
		return n, true
	}
	return 0, false
}

// validateSQSDeadLetterQueues refuses a queue's dead-letter settings that the template cannot take,
// naming the queue and the field.
func validateSQSDeadLetterQueues(config *types.ProjectConfig) error {
	for _, q := range config.Queues {
		if v, set := q.ProviderConfig[sqsDLQEnableKey]; set {
			if _, ok := v.(bool); !ok {
				return configError(fmt.Sprintf("queue %q's provider_config.%s", q.Name, sqsDLQEnableKey), v,
					"it must be true or false")
			}
		}
		if v, set := q.ProviderConfig[sqsDLQMaxReceiveCountKey]; set {
			if _, ok := sqsDLQMaxReceiveCount(q); !ok {
				return configError(fmt.Sprintf("queue %q's provider_config.%s", q.Name, sqsDLQMaxReceiveCountKey), v,
					fmt.Sprintf("SQS moves a message to the dead-letter queue after %d to %d receives, so it "+
						"must be a whole number in that range", sqsMaxReceiveCountMin, sqsMaxReceiveCountMax))
			}
		}
	}
	return nil
}
