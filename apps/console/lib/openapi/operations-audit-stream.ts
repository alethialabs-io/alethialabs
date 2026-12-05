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
	auditStreamCreateBody,
	auditStreamEnabledBody,
	auditStreamUpdateBody,
	cliAuditStreamDestinationDeletedResponse,
	cliAuditStreamDestinationResponse,
	cliAuditStreamDestinationsResponse,
	cliAuditStreamStatusResponse,
} from "@/lib/validations/cli-contract";

/** The 402 a write that starts or changes delivery answers when the plan does not include streaming. */
const planRequired: OperationResponse = {
	status: 402,
	description: "Audit-log streaming needs an Enterprise plan. The organization's plan or licence does not include it.",
};

/** What every write states about where its rules come from. */
const SAME_WRITE =
	"The same write the console's audit-stream settings make: the caller needs `member:manage_members` (an owner or admin), and a refusal is the console's, in its words.";

/** What every answer states about the secret. */
const WRITE_ONLY =
	"A destination's secret is write-only: no answer carries it, and `credential_stored` says only whether one is stored.";

/** The permission the status read asks. */
const VIEW: OperationPermission = { action: "view", resource: "member" };

/** The permission the destination list and every write ask. */
const MANAGE: OperationPermission = { action: "manage_members", resource: "member" };

/** The path parameter every destination route takes. */
const DESTINATION_ID = { id: "The destination id (a UUID), from the destination list." };

/**
 * The `/api/cli/audit-stream` operations (#8660): the status and egress addresses, the destinations
 * with their delivery state, and creating, editing, re-validating, pausing, resuming and deleting a
 * destination. The routes call the same server-side code as the console's `audit-stream` page and
 * actions; there is no second implementation. Spread into `OPERATIONS` by lib/openapi/operations.ts.
 */
export const AUDIT_STREAM_OPERATIONS: readonly OpenApiOperation[] = [
	{
		method: "get",
		path: "/api/cli/audit-stream",
		operationId: "getAuditStreamStatus",
		tag: "Access",
		summary: "Get the audit-stream status",
		description:
			"Whether the organization's plan includes audit-log streaming (`entitled`), whether the caller may change destinations (`can_manage`), the destination limit, whether this instance allows private addresses, and the published egress addresses (`egress.published` is false until a set is published).",
		permission: VIEW,
		responses: [ok(cliAuditStreamStatusResponse, "The status."), forbidden, serverError],
	},
	{
		method: "get",
		path: "/api/cli/audit-stream/destinations",
		operationId: "listAuditStreamDestinations",
		tag: "Access",
		summary: "List audit-stream destinations",
		description: `The organization's destinations, oldest first, each with its delivery state, failure count and last error. Only the people who may change destinations see them, because a URL can carry a token. ${WRITE_ONLY}`,
		permission: MANAGE,
		responses: [ok(cliAuditStreamDestinationsResponse, "The destinations."), forbidden, serverError],
	},
	{
		method: "post",
		path: "/api/cli/audit-stream/destinations",
		operationId: "createAuditStreamDestination",
		tag: "Access",
		summary: "Create an audit-stream destination",
		description: `${SAME_WRITE} It also needs the Enterprise entitlement (402 otherwise). A webhook, Splunk HEC or Datadog destination needs its \`secret\`; an S3 destination takes none (it assumes \`role_arn\`). At most three destinations per organization (409), and a URL must be HTTPS on a public address (409). Streaming starts now, with no backfill. ${WRITE_ONLY}`,
		permission: MANAGE,
		body: auditStreamCreateBody,
		responses: [ok(cliAuditStreamDestinationResponse, "Created.", 201), badRequest, planRequired, forbidden, conflict, serverError],
	},
	{
		method: "patch",
		path: "/api/cli/audit-stream/destinations/{id}",
		operationId: "updateAuditStreamDestination",
		tag: "Access",
		summary: "Edit an audit-stream destination",
		description: `${SAME_WRITE} It also needs the Enterprise entitlement (402 otherwise). A field left out is kept, and so is the secret unless a new one is sent. The kind cannot change (409). The edit re-validates the destination: it becomes active and is tried at once. ${WRITE_ONLY}`,
		permission: MANAGE,
		pathParameters: DESTINATION_ID,
		body: auditStreamUpdateBody,
		responses: [ok(cliAuditStreamDestinationResponse, "Edited."), badRequest, planRequired, forbidden, notFound, conflict, serverError],
	},
	{
		method: "delete",
		path: "/api/cli/audit-stream/destinations/{id}",
		operationId: "deleteAuditStreamDestination",
		tag: "Access",
		summary: "Delete an audit-stream destination",
		description: `${SAME_WRITE} It does NOT need the entitlement, so an organization whose plan lapsed can still stop a stream. The destination and its sealed secret are removed.`,
		permission: MANAGE,
		pathParameters: DESTINATION_ID,
		responses: [ok(cliAuditStreamDestinationDeletedResponse, "Deleted."), badRequest, forbidden, notFound, serverError],
	},
	{
		method: "post",
		path: "/api/cli/audit-stream/destinations/{id}/revalidate",
		operationId: "revalidateAuditStreamDestination",
		tag: "Access",
		summary: "Re-validate an audit-stream destination",
		description: `${SAME_WRITE} It also needs the Enterprise entitlement (402 otherwise). The destination's settings are checked again, unchanged, and it is tried at once: a failing or invalid destination becomes active, from where it stopped. ${WRITE_ONLY}`,
		permission: MANAGE,
		pathParameters: DESTINATION_ID,
		responses: [ok(cliAuditStreamDestinationResponse, "Re-validated."), badRequest, planRequired, forbidden, notFound, conflict, serverError],
	},
	{
		method: "put",
		path: "/api/cli/audit-stream/destinations/{id}/enabled",
		operationId: "setAuditStreamDestinationEnabled",
		tag: "Access",
		summary: "Pause or resume an audit-stream destination",
		description: `${SAME_WRITE} \`enabled: false\` pauses the destination and never needs the entitlement; \`enabled: true\` resumes it from where it stopped, for as long as the activity log keeps the events, and needs the Enterprise entitlement (402 otherwise). ${WRITE_ONLY}`,
		permission: MANAGE,
		pathParameters: DESTINATION_ID,
		body: auditStreamEnabledBody,
		responses: [ok(cliAuditStreamDestinationResponse, "Paused or resumed."), badRequest, planRequired, forbidden, notFound, serverError],
	},
];
