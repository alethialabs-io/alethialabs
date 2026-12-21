// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Azure connector permission preflight and script/OpenTofu parity. The drift it closes was real
// (#2262): the two Key Vault crypto roles were added to main.tf's ABAC condition but not to the
// script's, so every KMS-encrypted deploy through a script-made connection 403'd after the plan had
// passed. Parity is read back out of each artifact here, not trusted from the generator.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	AZURE_CONNECTOR_ASSIGNABLE_ROLES,
	AZURE_CONNECTOR_PERMISSIONS_VERSION,
	AZURE_CONNECTOR_REQUIRED_ACTIONS,
	AZURE_CONNECTOR_REQUIRED_DATA_ACTIONS,
	AZURE_CONNECTOR_ROLE_NAME,
	AZURE_CONNECTOR_VERSION_MARKER,
} from "@/lib/cloud-providers/generated/azure-connector-permissions";
import {
	type AzureArmPort,
	type AzurePermissionEntry,
	assignableRolesMissing,
	azureActionsNotGranted,
	checkAzureConnectorPermissions,
	principalIdFromToken,
} from "@/lib/cloud-providers/permissions/azure";
import { connectorPermissionRefusal } from "@/lib/cloud-providers/permissions/evaluate";

const repo = (...p: string[]) => resolve(__dirname, "../../../../..", ...p);
const script = readFileSync(repo("infra/connector/azure/alethia-azure-setup.sh"), "utf8");
const tofu = readFileSync(repo("infra/connector/azure/main.tf"), "utf8");

interface Source {
	version: number;
	versionMarker: string;
	roleName: string;
	description: string;
	actions: { actions: string[] }[];
	dataActions: string[];
	notDataActions: string[];
	assignableRoles: { var: string; id: string }[];
}

/** Narrows the parsed source to what these assertions read. */
function isSource(v: unknown): v is Source {
	return typeof v === "object" && v !== null && "assignableRoles" in v && "actions" in v;
}
const parsed: unknown = JSON.parse(readFileSync(repo("infra/connector/azure/permissions.json"), "utf8"));
if (!isSource(parsed)) throw new Error("azure permissions.json lost its shape");
const SOURCE = parsed;

const SUB = "00000000-0000-0000-0000-000000000001";
const OID = "11111111-2222-3333-4444-555555555555";

/** The effective permissions of an identity holding exactly the current custom role. */
function currentRole(): AzurePermissionEntry {
	return {
		actions: [...AZURE_CONNECTOR_REQUIRED_ACTIONS],
		notActions: [],
		dataActions: [...AZURE_CONNECTOR_REQUIRED_DATA_ACTIONS],
		notDataActions: SOURCE.notDataActions,
	};
}

/** The ABAC condition a pre-#2262 script wrote: no Key Vault crypto roles. */
function preCryptoCondition(): string {
	const ids = AZURE_CONNECTOR_ASSIGNABLE_ROLES.filter((r) => !r.name.includes("Crypto")).map((r) => r.id);
	return `(@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${ids.join(", ")}})`;
}

/** A fake ARM answering from fixed data. */
function fakePort(over: Partial<AzureArmPort> = {}): AzureArmPort {
	return {
		roleDescription: vi.fn(async () => SOURCE.description),
		permissions: vi.fn(async () => [currentRole()]),
		assignmentConditions: vi.fn(async () => [preCryptoCondition()]),
		...over,
	};
}

describe("Azure preflight helpers", () => {
	it("reads the principal object id out of an ARM token", () => {
		const payload = Buffer.from(JSON.stringify({ oid: OID, aud: "https://management.azure.com" })).toString("base64url");
		expect(principalIdFromToken(`h.${payload}.s`)).toBe(OID);
		expect(principalIdFromToken("not-a-jwt")).toBeNull();
	});

	it("treats a broader grant as covering a narrower pattern, and an entry's subtraction as its own", () => {
		const contributorish: AzurePermissionEntry = {
			actions: ["*"],
			notActions: ["Microsoft.Authorization/*/Write"],
			dataActions: [],
			notDataActions: [],
		};
		const missing = azureActionsNotGranted(
			["Microsoft.Network/virtualNetworks/*", "Microsoft.Authorization/roleAssignments/write"],
			[contributorish],
			"control",
		);
		expect(missing).toEqual(["Microsoft.Authorization/roleAssignments/write"]);
		const plusUaa: AzurePermissionEntry = {
			actions: ["Microsoft.Authorization/*"],
			notActions: [],
			dataActions: [],
			notDataActions: [],
		};
		expect(
			azureActionsNotGranted(["Microsoft.Authorization/roleAssignments/write"], [contributorish, plusUaa], "control"),
		).toEqual([]);
	});

	it("names the roles a condition cannot assign, and an unconditioned assignment constrains nothing", () => {
		expect(assignableRolesMissing([preCryptoCondition()], AZURE_CONNECTOR_ASSIGNABLE_ROLES)).toEqual(
			AZURE_CONNECTOR_ASSIGNABLE_ROLES.filter((r) => r.name.includes("Crypto")).map(
				(r) => `Microsoft.Authorization/roleAssignments/write for ${r.name} (${r.id})`,
			),
		);
		expect(assignableRolesMissing([preCryptoCondition(), null], AZURE_CONNECTOR_ASSIGNABLE_ROLES)).toEqual([]);
	});
});

describe("checkAzureConnectorPermissions", () => {
	it("stops at a current version in the role description", async () => {
		const port = fakePort({
			roleDescription: vi.fn(async () => `${SOURCE.description} (${AZURE_CONNECTOR_VERSION_MARKER}=${AZURE_CONNECTOR_PERMISSIONS_VERSION})`),
		});
		const v = await checkAzureConnectorPermissions(SUB, OID, port);
		expect(v).toMatchObject({ status: "current", evidence: "tag" });
		expect(port.permissions).not.toHaveBeenCalled();
		expect(port.roleDescription).toHaveBeenCalledWith(SUB, AZURE_CONNECTOR_ROLE_NAME);
	});

	it("refuses a pre-#2262 script-made connection: the role is right, the condition lacks the crypto roles", async () => {
		const port = fakePort();
		const v = await checkAzureConnectorPermissions(SUB, OID, port);
		expect(port.assignmentConditions).toHaveBeenCalledWith(SUB, OID);
		expect(v.status).toBe("stale");
		expect(v.missing).toHaveLength(2);
		expect(v.missing.join(" ")).toContain("Key Vault Crypto Officer");
		const msg = connectorPermissionRefusal(v, { cloud: "Azure", principal: "client-id", noun: "managed identity" });
		expect(msg).toContain("The Azure connection's managed identity (client-id) is missing 2 permissions");
	});

	it("reads a current-shaped, untagged connection as current", async () => {
		const port = fakePort({
			assignmentConditions: vi.fn(async () => [
				`{${AZURE_CONNECTOR_ASSIGNABLE_ROLES.map((r) => r.id).join(", ")}}`,
			]),
		});
		expect((await checkAzureConnectorPermissions(SUB, OID, port)).status).toBe("current");
	});

	it("answers unknown — never a refusal — when ARM cannot be read", async () => {
		const fail = vi.fn(async () => {
			throw new Error("HTTP 403");
		});
		const v = await checkAzureConnectorPermissions(SUB, OID, fakePort({ roleDescription: fail, permissions: fail }));
		expect(v.status).toBe("unknown");
	});
});

describe("Azure connector permission set parity", () => {
	const allActions = SOURCE.actions.flatMap((g) => g.actions);
	const quoted = (text: string | undefined) => [...(text ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);

	it("the script's role JSON carries every list and the stamped description", () => {
		const role = script.match(/cat > "\$\{ROLE_JSON\}" <<JSON\n([\s\S]*?)\nJSON\n/)?.[1] ?? "";
		expect(quoted(role.match(/"Actions": \[([\s\S]*?)\]/)?.[1])).toEqual(allActions);
		expect(quoted(role.match(/"DataActions": \[([\s\S]*?)\]/)?.[1])).toEqual(SOURCE.dataActions);
		expect(quoted(role.match(/"NotDataActions": \[([\s\S]*?)\]/)?.[1])).toEqual(SOURCE.notDataActions);
		expect(role).toContain(`(${SOURCE.versionMarker}=${SOURCE.version})`);
	});

	it("the module's role carries the same lists and the same stamped description", () => {
		const body = (tofu.match(/permissions \{([\s\S]*?)\n {2}\}\n/)?.[1] ?? "").replace(/#.*/g, "");
		expect(quoted(body.match(/\n\s+actions = \[([\s\S]*?)\]/)?.[1])).toEqual(allActions);
		expect(quoted(body.match(/data_actions = \[([\s\S]*?)\]/)?.[1])).toEqual(SOURCE.dataActions);
		expect(quoted(body.match(/not_data_actions = \[([\s\S]*?)\]/)?.[1])).toEqual(SOURCE.notDataActions);
		expect(tofu).toContain(
			`connector_role_description    = ${JSON.stringify(`${SOURCE.description} (${SOURCE.versionMarker}=${SOURCE.version})`)}`,
		);
		expect(tofu).toContain("description = local.connector_role_description");
	});

	it("both let the provisioner assign exactly the same built-in roles", () => {
		const vars = new Map([...script.matchAll(/^([A-Z_]+)="([0-9a-f-]{36})"$/gm)].map((m) => [m[1], m[2]]));
		const list = script.match(/^ASSIGNABLE_ROLES="([^"]*)"$/m)?.[1] ?? "";
		const fromScript = [...list.matchAll(/\$\{([A-Z_]+)\}/g)].map((m) => vars.get(m[1]));
		const ids = SOURCE.assignableRoles.map((r) => r.id);
		expect(fromScript).toEqual(ids);
		const block = tofu.match(/provisioner_assignable_role_ids = join\(", ", \[([\s\S]*?)\]\)/)?.[1] ?? "";
		expect([...block.matchAll(/"([0-9a-f-]{36})"/g)].map((m) => m[1])).toEqual(ids);
		expect(AZURE_CONNECTOR_ASSIGNABLE_ROLES.map((r) => r.id)).toEqual(ids);
	});

	it("a re-run upgrades: the role is updated and the assignment re-created with the current condition", () => {
		expect(script).toContain('az role definition update --role-definition "${ROLE_JSON}"');
		expect(script).toContain('az role assignment delete --ids "${EXISTING_ROLE}"');
		expect(AZURE_CONNECTOR_PERMISSIONS_VERSION).toBe(SOURCE.version);
		expect([...AZURE_CONNECTOR_REQUIRED_ACTIONS]).toEqual(allActions);
	});
});
