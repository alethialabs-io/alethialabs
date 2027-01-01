// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Drizzle schema — authored in the target lexicon (projects/runners), each
// pgTable mapped to its current physical SQL name so the physical rename can be a
// trailing migration. Populated in B1.
//
export * from "./enums";
export * from "./agent";
export * from "./artifact-shares";
export * from "./ai-credit-grant";
export * from "./ai-usage";
export * from "./identities";
export * from "./cloud-inventory";
export * from "./cloud-capabilities";
export * from "./projects";
export * from "./project-components";
export * from "./project-environments";
export * from "./project-fabrics";
export * from "./project-preview-config";
export * from "./promotions";
export * from "./drift";
export * from "./fabric-drift";
export * from "./signing";
export * from "./probes";
export * from "./security";
export * from "./runners";
export * from "./runner-bootstrap-tokens";
export * from "./fleet";
export * from "./jobs";
export * from "./tofu-state";
export * from "./cli";
export * from "./cli-service-tokens";
export * from "./agent-surface";
export * from "./access-change";
export * from "./kubeconfig-mints";
export * from "./rate-limit-buckets";
export * from "./connectors";
export * from "./accounts";
export * from "./auth";
export * from "./oauth";
export * from "./authz";
export * from "./organizations";
export * from "./legal";
export * from "./privacy";
export * from "./organization-billing";
export * from "./pending-org-setups";
export * from "./purchase-leases";
export * from "./payment-holds";
export * from "./invoices";
export * from "./billing-provider";
export * from "./paddle-transaction";
export * from "./usage-charge";
export * from "./factura";
export * from "./early-access";
export * from "./plan-gifts";
export * from "./entitlement-grant";
export * from "./entitlement-experiment";
export * from "./enterprise";
export * from "./test-org";
export * from "./teams";
export * from "./sso";
export * from "./scim";
export * from "./enterprise-identity";
export * from "./alerts";
export * from "./connector-health";
export * from "./email";
export * from "./stripe-webhook-event";
export * from "./support";
export * from "./platform";
export * from "./classification";
export * from "./breakglass";
export * from "./widgets";
export * from "./cost";
export * from "./design-proposals";
export * from "./git-app";
export * from "./git-bot-credentials";
export * from "./gitops-credential-bindings";
export * from "./cli-idempotency";
export * from "./inspector";
export * from "./connector-pairings";
export * from "./verify-exceptions";
// The beta golden path's schema modules (#10663): empty until their schema lanes add tables.
export * from "./deployments";
export * from "./upgrades";
export * from "./backups";
export * from "./previews";
// Secret environment variables: references only, never a value (#10684).
export * from "./service-secret-env";
