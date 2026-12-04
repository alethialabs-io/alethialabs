// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The CLI wire contract for the enforced SSO policy: the JSON the `/api/cli/sso-policy` routes
// answer and the `alethia` commands decode.
//
// Empty on purpose (EDN-P0, #8649): `lib/validations/cli-contract.ts` re-exports this module and
// spreads the two maps below into its own, so EDN-P-sso-policy (#8657) adds its schemas here and
// never edits the shared contract file. A route imports its response schema from
// `@/lib/validations/cli-contract` (the OpenAPI drift test counts an answer as contracted only
// through that specifier). Import nothing at runtime from cli-contract.ts: it imports this module,
// and the cycle would leave this module's imports undefined while it loads.

/** This feature's entries in `cliContract`, keyed by the Go struct name each one mirrors. */
export const ssoPolicyCliContract = {} as const;

/** The fixture file in packages/core/api/testdata/ that each entry above is generated into. */
export const ssoPolicyCliFixtures: Record<keyof typeof ssoPolicyCliContract, string> = {};
