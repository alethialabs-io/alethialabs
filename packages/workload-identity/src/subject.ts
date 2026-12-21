// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The workload subject a customer cloud's federation trust pins for a cloud connector. It is scoped
// to ONE Alethia organization: every assertion the control plane mints for a connector carries the
// `sub` of the organization the work belongs to, and the customer's trust (IAM role condition, WIF
// attribute condition and principal, Azure federated credential, Alibaba RAM role condition) names
// exactly that value. This is the shape every OIDC workload-identity provider uses — GitHub Actions'
// `repo:<owner>/<repo>:…`, Terraform Cloud's `organization:<org>:…`, Spacelift's `space:<id>:…` —
// so a trust written for one tenant is never satisfied by an assertion minted for another.
//
// The subject also names its PURPOSE (`connector`), in the same `alethia:<purpose>:org:<id>` form
// as the audit stream's (`alethia:audit-stream:org:<id>`), so a role trusted for one purpose is not
// satisfied by an assertion minted for another.
//
// Pure and dependency-free so the console's server, its connect sheet and the tests share it.

/** The prefix every connector workload subject starts with; the organization id follows it. */
export const CONNECTOR_SUBJECT_PREFIX = "alethia:connector:org:";

/** A lower-case RFC 4122-shaped UUID — the shape of an Alethia organization id. */
const UUID_SOURCE =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID = new RegExp(`^${UUID_SOURCE}$`);

/** Matches a connector workload subject exactly (`alethia:connector:org:<uuid>`). */
export const CONNECTOR_SUBJECT_PATTERN = new RegExp(
  `^alethia:connector:org:${UUID_SOURCE}$`,
);

/**
 * Matches any organization-scoped subject this control plane mints: `alethia:<purpose>:org:<uuid>`
 * (the connector's, the audit stream's). The issuer refuses to sign anything else.
 */
export const ORGANIZATION_SCOPED_SUBJECT_PATTERN = new RegExp(
  `^alethia:[a-z][a-z-]*:org:${UUID_SOURCE}$`,
);

/**
 * Returns the connector workload subject for one organization: `alethia:connector:org:<id>`.
 *
 * Throws on anything that is not a UUID — an empty, absent or malformed id must never produce a
 * subject, because a subject shared by more than one caller is exactly what this value exists to
 * rule out. The id is lower-cased first, so two spellings of one id cannot make two subjects.
 */
export function connectorWorkloadSubject(organizationId: string): string {
  const id = organizationId.trim().toLowerCase();
  if (!UUID.test(id)) {
    throw new Error("A workload subject needs a valid organization id.");
  }
  return `${CONNECTOR_SUBJECT_PREFIX}${id}`;
}

/** Whether `subject` is a connector workload subject. */
export function isConnectorWorkloadSubject(subject: string): boolean {
  return CONNECTOR_SUBJECT_PATTERN.test(subject);
}

/** Whether `subject` names exactly one organization (any purpose). */
export function isOrganizationScopedSubject(subject: string): boolean {
  return ORGANIZATION_SCOPED_SUBJECT_PATTERN.test(subject);
}
