// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"context"
	"fmt"
)

// Refusing is the backend a runner gets when the isolation it is required to provide cannot be
// built: a hosted runner whose container engine is missing, a passthrough request on a runner that
// may not run work in-process, an unknown backend name. It never calls the job — every Run returns
// Reason — so a runner that cannot isolate a job never runs it at all, rather than running it with
// less isolation than its configuration promised.
//
// It is a separate type, not a Passthrough with a flag, so that nothing about its zero value or a
// later field can turn it into one that runs work.
type Refusing struct {
	// Reason says why this runner cannot isolate a job and what to change. It names settings,
	// never their values.
	Reason string
}

// Run refuses the job with Reason and never calls it.
func (r Refusing) Run(_ context.Context, spec Spec, _ Job) error {
	return fmt.Errorf("refusing to run %q job %s: %s", spec.Kind, spec.JobID, r.Reason)
}

var _ Sandbox = Refusing{}
