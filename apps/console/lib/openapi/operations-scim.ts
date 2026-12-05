// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import {
	badRequest,
	conflict,
	forbidden,
	notFound,
	type OpenApiOperation,
	type OperationPermission,
	type OperationResponse,
	ok,
	serverError,
} from "@/lib/openapi/operation-kit";
import {
	cliScimConnectionDecommissionedResponse,
	cliScimConnectionsResponse,
	cliScimCredentialIssuedResponse,
	cliScimCredentialRevokedResponse,
	cliScimEventsResponse,
	cliScimStatusResponse,
	scimConnectBody,
	scimCredentialBody,
} from "@/lib/validations/cli-contract";

/** The 402 an issuing write answers when the organization's plan or licence does not include SCIM. */
const planRequired: OperationResponse = {
	status: 402,
	description:
		"SCIM provisioning needs an Enterprise plan, or this instance does not serve SCIM. The organization's plan or licence does not include it.",
};

/** The 402 a revoke or disconnect answers only when this instance does not serve SCIM at all. */
const instanceWithoutScim: OperationResponse = {
	status: 402,
	description: "This Alethia instance does not serve SCIM. A lapsed plan or licence is NOT refused here.",
};

/** What every write states about where its rules come from. */
const SAME_WRITE =
	"The same write the console's SCIM settings make: the caller needs `member:manage_members` (an owner or admin), and a refusal is the console's, in its words.";

/** What an issuing write states about the token it answers. */
const SHOWN_ONCE =
	"The answer carries the new credential's `token` — the bearer token, and the OAuth client secret whose client id is the connection id — once: it is stored only as a digest and can never be read again. The answer is sent with `Cache-Control: no-store`.";

/** The permission every read asks. */
const VIEW: OperationPermission = { action: "view", resource: "member" };

/** The permission every write asks. */
const MANAGE: OperationPermission = { action: "manage_members", resource: "member" };

/** The path parameter every connection route takes. */
const CONNECTION_ID = { id: "The connection id (`ba_scim_connection_…`), which is also its OAuth client id." };

/**
 * The `/api/cli/scim` operations: SCIM connections and credentials — the status and URLs, the
 * connections and their credentials' metadata, a connection's events, connecting (with a first
 * credential), rotating, revoking and disconnecting. The routes call the same server-side code as the
 * console's `scim` page and actions; there is no second implementation. Spread into `OPERATIONS` by
 * lib/openapi/operations.ts.
 */
export const SCIM_OPERATIONS: readonly OpenApiOperation[] = [
	{
		method: "get",
		path: "/api/cli/scim",
		operationId: "getScimStatus",
		tag: "Access",
		summary: "Get the SCIM status",
		description:
			"Whether the organization's plan includes SCIM provisioning (`entitled`), whether this instance serves it (`available`), whether the caller may manage it (`can_manage`), and the SCIM base URL and OAuth token URL an identity provider is configured with.",
		permission: VIEW,
		responses: [ok(cliScimStatusResponse, "The status."), forbidden, serverError],
	},
	{
		method: "get",
		path: "/api/cli/scim/connections",
		operationId: "listScimConnections",
		tag: "Access",
		summary: "List SCIM connections",
		description:
			"The organization's SCIM connections that are not decommissioned, oldest first, each with its credentials newest first. A credential is listed by its metadata only: never its token.",
		permission: VIEW,
		responses: [ok(cliScimConnectionsResponse, "The connections."), forbidden, serverError],
	},
	{
		method: "post",
		path: "/api/cli/scim/connections",
		operationId: "createScimConnection",
		tag: "Access",
		summary: "Connect an identity provider over SCIM",
		description: `${SAME_WRITE} It also needs the Enterprise SCIM entitlement (402 otherwise). A new connection named \`name\` (1 to 80 characters), set up for \`auth_mode\` (\`bearer\`, the default, or \`oauth\` for the Microsoft Entra ID gallery app), with its first credential: \`expires_in_days\` from 1 to 365 (a year when left out) and \`scopes\` (all four when left out). ${SHOWN_ONCE}`,
		permission: MANAGE,
		body: scimConnectBody,
		responses: [ok(cliScimCredentialIssuedResponse, "Connected; the credential, with its token, once.", 201), badRequest, planRequired, forbidden, conflict, serverError],
	},
	{
		method: "get",
		path: "/api/cli/scim/connections/{id}/events",
		operationId: "listScimConnectionEvents",
		tag: "Access",
		summary: "List a SCIM connection's events",
		description:
			"The newest events of one of the organization's connections: created, credential issued, rotated, revoked, decommissioned. A connection of another organization answers as an unknown one does, with no events.",
		permission: VIEW,
		pathParameters: CONNECTION_ID,
		responses: [ok(cliScimEventsResponse, "The events, newest first."), forbidden, serverError],
	},
	{
		method: "post",
		path: "/api/cli/scim/connections/{id}/credentials",
		operationId: "issueScimCredential",
		tag: "Access",
		summary: "Issue another SCIM credential (rotate)",
		description: `${SAME_WRITE} It also needs the Enterprise SCIM entitlement (402 otherwise). Rotation: give the identity provider the new credential, then revoke the old one. A connection already holding two live credentials is refused with 409. ${SHOWN_ONCE}`,
		permission: MANAGE,
		pathParameters: CONNECTION_ID,
		body: scimCredentialBody,
		responses: [ok(cliScimCredentialIssuedResponse, "Issued; the credential, with its token, once.", 201), badRequest, planRequired, forbidden, notFound, conflict, serverError],
	},
	{
		method: "delete",
		path: "/api/cli/scim/connections/{id}/credentials/{credentialId}",
		operationId: "revokeScimCredential",
		tag: "Access",
		summary: "Revoke a SCIM credential",
		description: `${SAME_WRITE} It does NOT need the entitlement, so an organization whose plan or licence lapsed can still shut off what it set up. The credential stops working at once, for bearer use and for every OAuth token issued from it.`,
		permission: MANAGE,
		pathParameters: { ...CONNECTION_ID, credentialId: "The credential id (`ba_scim_credential_…`)." },
		responses: [ok(cliScimCredentialRevokedResponse, "Revoked."), badRequest, instanceWithoutScim, forbidden, notFound, conflict, serverError],
	},
	{
		method: "delete",
		path: "/api/cli/scim/connections/{id}",
		operationId: "decommissionScimConnection",
		tag: "Access",
		summary: "Disconnect a SCIM connection",
		description: `${SAME_WRITE} It does NOT need the entitlement, so an organization whose plan or licence lapsed can still shut off what it set up. The connection and every credential of it stop working; the members it provisioned stay members, managed by hand from then on.`,
		permission: MANAGE,
		pathParameters: CONNECTION_ID,
		responses: [ok(cliScimConnectionDecommissionedResponse, "Disconnected."), badRequest, instanceWithoutScim, forbidden, notFound, conflict, serverError],
	},
];
