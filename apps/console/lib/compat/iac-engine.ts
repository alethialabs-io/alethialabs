// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The engine version a new project stores when nobody pins one (#9054).
//
// The console used to hard-code "1.11.4" in five places. That engine never ran: the runner applies
// the OpenTofu it bakes. The default now comes from the engine catalog in the compat matrix
// (`engines[opentofu].default`, IAC-P2b, docs/design/iac-engine-selection.md §1), which the Go
// loader and the couplings drift test hold equal to the `tofu` static coupling (Go const
// packages/core/tofu/tofu.go ↔ apps/runner/Dockerfile.base `TOFU_VERSION`). The stored value is
// therefore the engine that actually applies, and it moves with the runner instead of drifting.
//
// The value a project stores is what was REQUESTED; the engine that RAN is recorded per job in
// `execution_metadata.iac_engine` (#9068). This only makes the request truthful by default.
//
// `apps/console/tests/lib/compat/iac-engine-default.test.ts` fails if a console source file
// hard-codes an engine version as a default again.

import { MATRIX, type Matrix } from "./generated/matrix";

/** The catalog id of the one engine family founder ruling Q1 admits. */
const OPENTOFU_ENGINE_ID = "opentofu";

/**
 * Return the default OpenTofu release from a matrix's engine catalog. Throws if the catalog has no
 * `opentofu` entry with a default, so a matrix edit that drops it fails at module load (and in the
 * tests) rather than silently storing an empty version.
 */
export function defaultTofuVersion(matrix: Pick<Matrix, "engines">): string {
	const engine = matrix.engines.find((e) => e.id === OPENTOFU_ENGINE_ID);
	if (!engine?.default) {
		throw new Error(`compat matrix has no "${OPENTOFU_ENGINE_ID}" engine catalog with a default`);
	}
	return engine.default;
}

/** The engine version a new project stores when the caller does not pin one. */
export const DEFAULT_IAC_VERSION: string = defaultTofuVersion(MATRIX);
