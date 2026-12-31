// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The `access` MCP tools for SCIM provisioning (#8659): the status and URLs, the connections with
// their credentials' metadata (never a token), a connection's events, and a change request to revoke
// a credential or disconnect a connection.
//
// `lib/ai/mcp/surface.ts` spreads SCIM_TOOLS into the declared surface and
// `lib/ai/mcp/identity/index.ts` dispatches createScimHandlers below. Every tool follows the scope
// rule in ./contract.ts:
//
//   - a read is declared with `kind: "read"`, `scope: ACCESS_READ_SCOPE`, `annotations: ACCESS_READ`,
//     and served with `served` over the same server-side reads the console's SCIM page uses
//     (lib/rpc/procedures/scim.ts), run as the token's actor, so they ask the PDP what the page asks:
//     `member:view`;
//   - the one write, `request_scim_change`, is a change request: served with `servedAccessChange`, it
//     records the change for a person to approve and calls nothing that changes the setting. Its
//     `change` is described in exactly the input the access-change family
//     (lib/approvals/access-change/families/scim.ts) runs through the console's own write when the
//     person approves;
//   - no field of either is named for a secret, and every output names its fields.
//
// NO TOOL ISSUES A CREDENTIAL, and none can return one. Connecting an identity provider and rotating
// a credential mint a token, and contract.ts rule 3 puts that in a person's hands at the console or
// the CLI (`alethia scim connect`, `alethia scim rotate`), which show it once. The outputs below are
// built from the metadata wire schemas only — never `scimIssuedCredentialWire` — and the change
// request offers only the two actions that mint nothing. An agent that needs a new credential is
// told, in `request_scim_change`'s description, to ask a person to run one of those.
//
// Import nothing from surface.ts except types: it imports this module.

import { z } from "zod";
import type { ExternalToolContract } from "@/lib/ai/mcp/surface";
import { type HandledTool, served } from "@/lib/ai/mcp/served";
import type { ScimChange } from "@/lib/approvals/access-change/families/scim";
import { runWithActor } from "@/lib/authz/actor-context";
import {
	scimConnectionEventWire,
	scimConnectionWire,
	scimConnectionWireOf,
	scimEventWireOf,
	scimStatusWire,
	scimStatusWireOf,
} from "@/lib/validations/cli-scim";
import {
	ACCESS_CHANGE_REQUEST,
	ACCESS_CHANGE_SCOPE,
	ACCESS_GROUP,
	ACCESS_READ,
	ACCESS_READ_SCOPE,
	accessChangeInput,
	accessChangeRequestOutput,
} from "./contract";
import { type AccessHandlerDeps, type DescribedChange, servedAccessChange } from "./served";

/** A connection id, as the plugin mints it and the console's own schema takes it. */
const connectionId = z
	.string()
	.regex(/^ba_scim_connection_[A-Za-z0-9_-]{1,200}$/)
	.describe("The connection's id (ba_scim_connection_…), from list_scim_connections.");

/** A credential id, as the plugin mints it and the console's own schema takes it. */
const credentialId = z
	.string()
	.regex(/^ba_scim_credential_[A-Za-z0-9_-]{1,200}$/)
	.describe("The credential's id (ba_scim_credential_…), from list_scim_connections.");

/**
 * The changes `request_scim_change` can ask for, one per action. None of them mints a credential, and
 * each is STRICT: a key it does not name (a `token` an agent tried to hand over) is refused, not
 * silently dropped.
 */
const scimChangeInput = z.discriminatedUnion("action", [
	z
		.strictObject({ action: z.literal("revoke_credential"), connection_id: connectionId, credential_id: credentialId })
		.describe("Revoke one credential at once: bearer use and every OAuth token issued from it stop working."),
	z
		.strictObject({ action: z.literal("decommission_connection"), connection_id: connectionId })
		.describe("Disconnect the identity provider: the connection and every credential of it stop working. Provisioned members stay members."),
]);

/** The declared tools of this feature, in listing order. */
export const SCIM_TOOLS = {
	get_scim_status: {
		title: "Read the SCIM status",
		description:
			"Read whether the organization's plan includes SCIM provisioning, whether this instance serves it, whether the caller may manage it, and the SCIM base URL (Okta's connector base URL, Entra's Tenant URL) and OAuth token URL an identity provider is configured with.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: scimStatusWire,
		replaces: [],
	},
	list_scim_connections: {
		title: "List SCIM connections",
		description:
			"List the organization's SCIM connections that are not decommissioned, each with its credentials' metadata: id, status, whether it is live, scopes, expiry and last use. A connection's id is also its OAuth client id. No credential's token is ever returned.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({}),
		outputSchema: z.object({ connections: z.array(scimConnectionWire) }),
		replaces: [],
	},
	list_scim_connection_events: {
		title: "List a SCIM connection's events",
		description:
			"List the newest events of one of the organization's SCIM connections: created, credential issued, rotated, revoked, decommissioned. A connection of another organization answers with no events.",
		kind: "read",
		scope: ACCESS_READ_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_READ,
		inputSchema: z.object({ connection_id: connectionId }),
		outputSchema: z.object({ events: z.array(scimConnectionEventWire) }),
		replaces: [],
	},
	request_scim_change: {
		title: "Request a SCIM change",
		description:
			"Ask a person to approve revoking a SCIM credential or disconnecting a SCIM connection. Nothing changes until a person approves it in the console; give them approve_url. This tool cannot connect an identity provider or issue a credential: those create a secret that only a person may see, so ask a person to run `alethia scim connect` or `alethia scim rotate`, or use the console's SCIM settings.",
		kind: "write",
		scope: ACCESS_CHANGE_SCOPE,
		group: ACCESS_GROUP,
		annotations: ACCESS_CHANGE_REQUEST,
		inputSchema: accessChangeInput({ change: scimChangeInput }),
		outputSchema: accessChangeRequestOutput,
		replaces: [],
	},
} satisfies Record<string, ExternalToolContract>;

/** The name of one of this feature's tools. */
export type ScimToolName = keyof typeof SCIM_TOOLS;

/** The reads behind the tools, loaded when a tool is called so the declarations stay light. */
const reads = () => import("@/lib/rpc/procedures/scim");

/**
 * The change a person is asked to approve, in the access-change family's input, and the sentence the
 * approval page shows for it.
 */
function describeScimChange(change: z.output<typeof scimChangeInput>): DescribedChange {
	const described = (summary: string, value: ScimChange): DescribedChange => ({ summary, change: value });
	switch (change.action) {
		case "revoke_credential":
			return described(
				`Revoke SCIM credential ${change.credential_id} of connection ${change.connection_id}. It stops working at once.`,
				{ action: "revoke_credential", connectionId: change.connection_id, credentialId: change.credential_id },
			);
		case "decommission_connection":
			return described(
				`Disconnect SCIM connection ${change.connection_id}: it and every credential of it stop working. Provisioned members stay members.`,
				{ action: "decommission_connection", connectionId: change.connection_id },
			);
	}
}

/** The handler of each of this feature's tools, over `deps`. */
export function createScimHandlers(deps: AccessHandlerDeps): Record<ScimToolName, HandledTool> {
	const tools = SCIM_TOOLS;
	return {
		get_scim_status: served(tools.get_scim_status, async (_input, ctx) =>
			scimStatusWireOf(await runWithActor(ctx.actor, async () => (await reads()).readScimBootstrap())),
		),
		list_scim_connections: served(tools.list_scim_connections, async (_input, ctx) => ({
			connections: (await runWithActor(ctx.actor, async () => (await reads()).readScimConnections())).map(scimConnectionWireOf),
		})),
		list_scim_connection_events: served(tools.list_scim_connection_events, async (input, ctx) => ({
			events: (await runWithActor(ctx.actor, async () => (await reads()).readScimConnectionEvents(input.connection_id))).map(
				scimEventWireOf,
			),
		})),
		request_scim_change: servedAccessChange("scim", "request_scim_change", tools.request_scim_change, deps, (input) =>
			describeScimChange(input.change),
		),
	};
}
