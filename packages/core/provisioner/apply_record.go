// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"context"
	"io"

	"github.com/alethialabs-io/alethialabs/packages/core/jobctl"
	"github.com/alethialabs-io/alethialabs/packages/core/tofu"
)

// applyRecorded applies a saved plan with -json, so its sentences still reach the log and each
// resource's progress becomes the apply record the console's Changes tab reads (Jobs S8,
// jobctl.TofuStream). `planned` seeds the record with every resource the plan changes (nil for a
// plan this side did not read: the resources then arrive with their events). `progress` receives
// the record while the apply runs and once when it ends; nil records and sends nothing.
func applyRecorded(ctx context.Context, tf *tofu.TofuCLI, planFile string, log io.Writer, planned []jobctl.Planned, progress func([]byte)) error {
	stream := jobctl.NewTofuStream(log, jobctl.NewRecorder(planned, progress))
	tf.SetApplyStream(stream)
	err := tf.Apply(ctx, planFile)
	tf.SetApplyStream(nil)
	stream.Finish(jobctl.Outcome(ctx, err))
	return err
}
