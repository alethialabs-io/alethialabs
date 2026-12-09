// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The engine version a new project stores when nobody pins one (#9054).
//
// The console used to hard-code "1.11.4" in five places. That engine never ran: the runner applies
// the OpenTofu it bakes, which the compat matrix records as the `tofu` static coupling (Go const
// packages/core/tofu/tofu.go ↔ apps/runner/Dockerfile.base `TOFU_VERSION`). Reading the default
// from that coupling makes the stored value the engine that actually applies, and moves it with the
// runner instead of drifting from it.
//
// The value a project stores is what was REQUESTED; the engine that RAN is recorded per job in
// `execution_metadata.iac_engine` (#9068). This only makes the request truthful by default.
//
// `apps/console/tests/lib/compat/iac-engine-default.test.ts` fails if a console source file
// hard-codes an engine version as a default again.

import { MATRIX, type Matrix } from "./generated/matrix";

/** The matrix id of the OpenTofu coupling the runner bakes. */
const TOFU_COUPLING_ID = "tofu";

/**
 * Return the OpenTofu version the runner applies, from a matrix's `tofu` coupling. Throws if the
 * matrix has no such coupling, so a matrix edit that drops it fails at module load (and in the
 * tests) rather than silently storing an empty version.
 */
export function runnerTofuVersion(matrix: Pick<Matrix, "static_couplings">): string {
	const coupling = matrix.static_couplings.find((c) => c.id === TOFU_COUPLING_ID);
	if (!coupling?.value) {
		throw new Error(`compat matrix has no "${TOFU_COUPLING_ID}" static coupling with a value`);
	}
	return coupling.value;
}

/** The engine version a new project stores when the caller does not pin one. */
export const DEFAULT_IAC_VERSION: string = runnerTofuVersion(MATRIX);
