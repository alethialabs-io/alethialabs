// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Package matrix is the CLI matrix of the product exercise (PX-L3, #9381; management spec
// spec/features/beta-2027-01-31/product-exercise.md §4.2).
//
// Cases are generated, not written. For every runnable command of the tree, Generate reads the
// command's registry examples, its positionals and its flags, and derives the case classes of §4.2:
// valid, missing_arg, bad_flag_value, unknown_flag, no_input, json, not_found, forbidden, interrupt
// and idempotent. Every case runs the command as its own process, with stdin that is not a terminal,
// and Check holds its outcome to one contract:
//
//   - the exit code is in the exit table (pkg/clierr/registry.go), and 2 and 3 only for the two
//     commands that own them (`plan`, `apply`);
//   - exit 1, the unclassified failure, is a violation: a failure the CLI cannot name is a finding;
//   - on failure stdout is empty, and stderr carries the error; under `-o json` exactly one
//     alethia.error/v1 object whose exit_code is the process's and whose class owns that code;
//   - on success under `-o json`, stdout parses as JSON;
//   - nothing waits for a prompt (a case that outlives its deadline is a hang);
//   - `--no-input` with a confirmation absent exits 9; SIGINT exits 130 and leaves no temporary file;
//   - no secret canary (the token, the piped secret) appears on stdout or stderr;
//   - an injection-shaped flag value is never executed.
//
// Two substrates run the same cases. Substrate 1, on every pull request that touches apps/cli, runs
// the package's own test binary as the CLI (apps/cli/cmd/matrix_inprocess_test.go) against Fake, a
// control plane that answers every request the way the case's class needs: an ordinary answer, a
// 404, a 403, a 503, or no answer at all. Substrate 2, nightly
// (.github/workflows/exercise-cli-nightly.yml), runs the built binary against the ephemeral console
// (realbinary_test.go).
//
// A violation that is already a filed finding is listed in known.json, which names the finding in
// test/exercise/cli/findings.jsonl. Reconcile fails on a violation that is not listed and on a listed
// one that no longer happens, so the list can only shrink by a fix and grow by a filed finding.
package matrix
