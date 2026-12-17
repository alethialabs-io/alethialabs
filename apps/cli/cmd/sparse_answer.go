// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
)

// errAnswerLacks is the refusal for a success answer that did not carry the record the command
// reads: the control plane said 200 and the body had no `what` in it (#9464).
//
// It is a server fault, so it is classed unavailable (exit 11) rather than left to a nil pointer
// dereference — a panic writes no error object and exits outside the exit table — or to the
// unclassified exit 1, which says "the CLI does not know what happened" when it does. hint names
// the command that shows whether a write landed anyway; empty for a read, which can simply be run
// again.
func errAnswerLacks(what, hint string) error {
	return refusal(clierr.CodeServiceUnavailable, hint,
		"the control plane answered without the %s; try again shortly, and --debug shows the answer", what)
}

// orElse returns s, or fallback when s is empty: a field a sparse answer left out is rendered from
// what the caller asked for rather than as a blank.
func orElse(s, fallback string) string {
	if s == "" {
		return fallback
	}
	return s
}
