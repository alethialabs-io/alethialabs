// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE FIXTURE REGISTRY'S ONE LIST (#8859): every feature file in this directory, exported under its
// router namespace, one line each, kept sorted. ../registry.ts composes them sorted by these names
// (whatever the order of the lines), and the suite fails when a file here is missing from this list
// or an export name differs from its feature's namespace.

export * as account from "./account";
export * as activity from "./activity";
export * as agents from "./agents";
export * as alerts from "./alerts";
export * as approvals from "./approvals";
export * as auditStream from "./audit-stream";
export * as billing from "./billing";
export * as canvas from "./canvas";
export * as classification from "./classification";
export * as clusters from "./clusters";
export * as connectors from "./connectors";
export * as deletion from "./deletion";
export * as environments from "./environments";
export * as evidence from "./evidence";
export * as gifts from "./gifts";
export * as jobs from "./jobs";
export * as members from "./members";
export * as notifications from "./notifications";
export * as overview from "./overview";
export * as projects from "./projects";
export * as proposals from "./proposals";
export * as runners from "./runners";
export * as scim from "./scim";
export * as settings from "./settings";
export * as signInPolicy from "./sign-in-policy";
export * as sso from "./sso";
export * as ssoEnforcement from "./sso-enforcement";
export * as ssoGroupMapping from "./sso-group-mapping";
export * as support from "./support";
export * as usage from "./usage";
export * as workspace from "./workspace";
