// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for the sign-in, second-factor and session policy: the JSON the
// `/api/cli/sign-in-policy` routes answer and the `alethia` commands decode.
//
// Empty on purpose (EDN-P0, #8649): `lib/validations/cli-contract.ts` re-exports this module and
// spreads the two maps below into its own, so EDN-P-sign-in-policy (#8661) adds its schemas here
// and never edits the shared contract file. A route imports its response schema from
// `@/lib/validations/cli-contract` (the OpenAPI drift test counts an answer as contracted only
// through that specifier). Import nothing at runtime from cli-contract.ts: it imports this module,
// and the cycle would leave this module's imports undefined while it loads.

/** This feature's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const signInPolicyCliContract = {} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const signInPolicyCliFixtures: Record<keyof typeof signInPolicyCliContract, string> = {};
