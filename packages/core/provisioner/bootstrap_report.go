// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"fmt"
	"strings"
)

// bootstrapReport classifies the outcomes of the post-apply cluster bootstrap — the steps that run
// against the new cluster after ArgoCD and its infra Applications are applied (the external-secrets
// store, the cert-manager issuer, the Karpenter node class, the stale-object reapers) — into what
// the deploy's RESULT must say about them (#9661).
//
// Before it, every one of these steps logged `Warning: …` and the deploy went on to print
// "Deployment completed successfully." and end SUCCESS — including when Karpenter was left with no
// NodePool, so the cluster could never add a node. A job status that is SUCCESS whatever the
// bootstrap did is not a status. Two classes, decided per step by the caller:
//
//   - REQUIRED: the cluster does not do what the design asked for without it. A required step that
//     failed fails the job, with every such failure named in one error.
//   - OPTIONAL: the cluster works without it and the next deploy reconciles it. A failure becomes a
//     deploy WARNING — the list the console's job page and Deploy tab show — not only a log line.
//
// The zero value is ready to use.
type bootstrapReport struct {
	required []string
	warnings []string
}

// record files one step's outcome. A nil err records nothing: a step that worked has nothing to say
// on the result. step is a short human name ("Karpenter node class"), used as the sentence's subject.
func (r *bootstrapReport) record(step string, required bool, err error) {
	if err == nil {
		return
	}
	msg := fmt.Sprintf("%s: %v", step, err)
	if required {
		r.required = append(r.required, msg)
		return
	}
	r.warnings = append(r.warnings, msg)
}

// warn files a sentence that is already a complete warning (the reapers return their own).
func (r *bootstrapReport) warn(msgs ...string) {
	for _, m := range msgs {
		if strings.TrimSpace(m) != "" {
			r.warnings = append(r.warnings, m)
		}
	}
}

// Warnings are the OPTIONAL failures, in the order they happened, for the deploy's warning list.
// The REQUIRED failures are in it too, so a console reading only the warnings of a failed deploy
// still shows why it failed.
func (r *bootstrapReport) Warnings() []string {
	out := make([]string, 0, len(r.required)+len(r.warnings))
	out = append(out, r.required...)
	return append(out, r.warnings...)
}

// Err is nil when no REQUIRED step failed, and otherwise one error naming every one that did.
func (r *bootstrapReport) Err() error {
	if len(r.required) == 0 {
		return nil
	}
	return fmt.Errorf("the cluster was provisioned, but %d required bootstrap step(s) failed, so it does not do what its design asks: %s",
		len(r.required), strings.Join(r.required, "; "))
}
