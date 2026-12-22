// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Azure connector permission preflight and script/OpenTofu parity. The drift it closes was real
// (#2262): the two Key Vault crypto roles were added to main.tf's ABAC condition but not to the
// script's, so every KMS-encrypted deploy through a script-made connection 403'd after the plan had
// passed. Parity is read back out of each artifact here, not trusted from the generator.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	AZURE_CONNECTOR_ASSIGNABLE_ROLES,
	AZURE_CONNECTOR_PERMISSIONS_VERSION,
	AZURE_CONNECTOR_REQUIRED_ACTIONS,
	AZURE_CONNECTOR_REQUIRED_DATA_ACTIONS,
	AZURE_CONNECTOR_RESOURCE_GROUP_NOT_ACTIONS,
	AZURE_CONNECTOR_ROLE_NAME,
	AZURE_CONNECTOR_VERSION_MARKER,
} from "@/lib/cloud-providers/generated/azure-connector-permissions";
import {
	type AzureArmPort,
	type AzurePermissionEntry,
	assignableRolesMissing,
	azureActionsNotGranted,
	AZURE_FEDERATED_CREDENTIAL_WRITE,
	azureConfinementBreach,
	azureConfinementRefusal,
	AZURE_SELF_TRUST_FINDING,
	azureConnectorRoleName,
	azureIdentityCandidates,
	azureRequiredActions,
	azureSelfTrustFinding,
	identityIdFromToken,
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
		identityClientId: vi.fn(async () => null),
		lockLevels: vi.fn(async () => []),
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
		const v = await checkAzureConnectorPermissions({ subscriptionId: SUB }, OID, port);
		expect(v).toMatchObject({ status: "current", evidence: "tag" });
		expect(port.permissions).not.toHaveBeenCalled();
		expect(port.roleDescription).toHaveBeenCalledWith(`/subscriptions/${SUB}`, AZURE_CONNECTOR_ROLE_NAME);
	});

	it("refuses a pre-#2262 script-made connection: the role is right, the condition lacks the crypto roles", async () => {
		const port = fakePort();
		const v = await checkAzureConnectorPermissions({ subscriptionId: SUB }, OID, port);
		expect(port.assignmentConditions).toHaveBeenCalledWith(`/subscriptions/${SUB}`, OID);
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
		expect((await checkAzureConnectorPermissions({ subscriptionId: SUB }, OID, port)).status).toBe("current");
	});

	it("answers unknown — never a refusal — when ARM cannot be read", async () => {
		const fail = vi.fn(async () => {
			throw new Error("HTTP 403");
		});
		const v = await checkAzureConnectorPermissions({ subscriptionId: SUB }, OID, fakePort({ roleDescription: fail, permissions: fail }));
		expect(v.status).toBe("unknown");
	});
});

// The resource-group scope: the role is assigned on one group, named for it, and subtracts the actions
// that would reach the group itself or the subscription. The checks are made at the group, which a
// group-scoped identity can read; at the subscription they would 403 and prove nothing.
describe("checkAzureConnectorPermissions — resource-group scope", () => {
	const GROUP = { subscriptionId: SUB, resourceGroup: "team-payments" };
	const SCOPE = `/subscriptions/${SUB}/resourceGroups/team-payments`;
	const ROLE = `${AZURE_CONNECTOR_ROLE_NAME} - team-payments (00000000)`;

	/** The effective permissions of the group-scoped role: the full set minus the group subtractions. */
	function groupRole(): AzurePermissionEntry {
		return { ...currentRole(), notActions: [...AZURE_CONNECTOR_RESOURCE_GROUP_NOT_ACTIONS] };
	}

	it("reads the group-named role at the group", async () => {
		const port = fakePort({
			roleDescription: vi.fn(async () => `${SOURCE.description} (${AZURE_CONNECTOR_VERSION_MARKER}=${AZURE_CONNECTOR_PERMISSIONS_VERSION})`),
		});
		expect((await checkAzureConnectorPermissions(GROUP, OID, port)).status).toBe("current");
		expect(port.roleDescription).toHaveBeenCalledWith(SCOPE, ROLE);
		expect(azureConnectorRoleName(GROUP)).toBe(ROLE);
	});

	it("does not require the actions the group scope subtracts", async () => {
		const port = fakePort({
			roleDescription: vi.fn(async () => null),
			permissions: vi.fn(async () => [groupRole()]),
			assignmentConditions: vi.fn(async () => [`{${AZURE_CONNECTOR_ASSIGNABLE_ROLES.map((r) => r.id).join(", ")}}`]),
		});
		const v = await checkAzureConnectorPermissions(GROUP, OID, port);
		expect(v.status).toBe("current");
		expect(port.permissions).toHaveBeenCalledWith(SCOPE);
		expect(port.assignmentConditions).toHaveBeenCalledWith(SCOPE, OID);
		expect(azureRequiredActions(GROUP)).not.toContain("Microsoft.Resources/subscriptions/resourceGroups/delete");
		expect(azureRequiredActions({ subscriptionId: SUB })).toContain("Microsoft.Resources/subscriptions/resourceGroups/delete");
	});

	it("the same role at the subscription is stale: the subscription scope needs what the group scope subtracts", async () => {
		const port = fakePort({
			roleDescription: vi.fn(async () => null),
			permissions: vi.fn(async () => [groupRole()]),
			assignmentConditions: vi.fn(async () => [`{${AZURE_CONNECTOR_ASSIGNABLE_ROLES.map((r) => r.id).join(", ")}}`]),
		});
		const v = await checkAzureConnectorPermissions({ subscriptionId: SUB }, OID, port);
		expect(v.status).toBe("stale");
		expect(v.missing).toContain("Microsoft.Resources/subscriptions/resourceGroups/delete");
	});

	it("the script and the module build the same group-scoped role name and scope", () => {
		expect(script).toContain('ROLE_NAME="${ROLE_BASE_NAME} - ${SCOPE_RG} (${SUBSCRIPTION_ID:0:8})"');
		expect(script).toContain('ROLE_SCOPE="/subscriptions/${SUBSCRIPTION_ID}/resourceGroups/${SCOPE_RG}"');
		expect(tofu).toContain(
			'"${local.provisioner_base_role_name} - ${var.resource_group_scope} (${substr(var.subscription_id, 0, 8)})"',
		);
		expect(tofu).toContain("assignable_scopes = [local.provisioner_role_scope]");
		expect(tofu).toMatch(/resource "azurerm_role_assignment" "alethia_provisioner" \{\n\s+scope\s+= local\.provisioner_role_scope/);
	});

	it("the script and the module subtract the same actions in the group scope", () => {
		const fromScript = [...(script.match(/^RESOURCE_GROUP_NOT_ACTIONS='([^']*)'$/m)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
		const block = tofu.match(/resource_group_scope_not_actions = \[([\s\S]*?)\]/)?.[1] ?? "";
		const fromModule = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
		expect(fromScript).toEqual([...AZURE_CONNECTOR_RESOURCE_GROUP_NOT_ACTIONS]);
		expect(fromModule).toEqual([...AZURE_CONNECTOR_RESOURCE_GROUP_NOT_ACTIONS]);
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

// The script RUN, not read: a stub `az` records every call and the role JSON the script writes, so
// the two scopes are proven by what the script actually asks Azure for.
describe("alethia-azure-setup.sh, executed against a recording az", () => {
	const SUB_ID = "11111111-2222-3333-4444-555555555555";
	const SUBJECT = "alethia:connector:org:12345678-1234-1234-1234-123456789012";

	/** Runs the script with a stub az; returns the az call log and the script's output. */
	function run(
		env: Record<string, string>,
		cases: string[] = [],
		onStderr?: (stderr: string) => void,
	): { log: string; out: string } {
		const dir = mkdtempSync(join(tmpdir(), "azstub-"));
		const log = join(dir, "az.log");
		writeFileSync(
			join(dir, "az"),
			[
				"#!/usr/bin/env bash",
				'echo "az $*" >> "$AZLOG"',
				'case "$*" in',
				...cases,
				'  "account show"*) echo "aaaaaaaa-0000-0000-0000-000000000000";;',
				'  "group show"*"--query location"*) echo "westeurope";;',
				'  "identity show"*"--resource-group team-payments -o none"*) exit 3;;',
				'  "identity show"*clientId*) echo "cccccccc-0000-0000-0000-000000000000";;',
				'  "identity show"*principalId*) echo "dddddddd-0000-0000-0000-000000000000";;',
				'  "identity federated-credential show"*) exit 1;;',
				'  "provider show"*) echo "Registered";;',
				'  "role definition create"*) f=$(echo "$*" | sed "s/.*--role-definition \\([^ ]*\\).*/\\1/"); { echo "ROLE-JSON-BEGIN"; cat "$f"; echo "ROLE-JSON-END"; } >> "$AZLOG";;',
				"esac",
				"exit 0",
			].join("\n"),
		);
		chmodSync(join(dir, "az"), 0o755);
		const r = spawnSync("bash", [repo("infra/connector/azure/alethia-azure-setup.sh"), SUB_ID], {
			env: {
				...process.env,
				PATH: `${dir}:${process.env.PATH ?? ""}`,
				AZLOG: log,
				ALETHIA_CONNECTOR_SUBJECT: SUBJECT,
				ALETHIA_AZURE_PROPAGATION_WAIT: "0",
				...env,
			},
			encoding: "utf8",
		});
		if (r.status !== 0) throw new Error(`the setup exited ${r.status}: ${r.stderr}`);
		onStderr?.(r.stderr);
		return { log: readFileSync(log, "utf8"), out: r.stdout };
	}

	/** run(), also returning what the script wrote to stderr (its warnings). */
	function runWithStderr(env: Record<string, string>, cases: string[] = []): { log: string; err: string } {
		let err = "";
		const { log } = run(env, cases, (e) => {
			err = e;
		});
		return { log, err };
	}

	/** The role definitions the script created, parsed. */
	function roles(log: string): { Name: string; Actions: string[]; NotActions: string[]; AssignableScopes: string[] }[] {
		return [...log.matchAll(/ROLE-JSON-BEGIN\n([\s\S]*?)\nROLE-JSON-END/g)].map((m) => JSON.parse(m[1]));
	}

	it("the subscription scope creates and assigns the role on the subscription, as before", () => {
		const { log, out } = run({});
		const [role, ...rest] = roles(log);
		expect(rest).toHaveLength(0);
		expect(role.Name).toBe(AZURE_CONNECTOR_ROLE_NAME);
		expect(role.Actions).toEqual(SOURCE.actions.flatMap((g) => g.actions));
		expect(role.NotActions).toEqual([]);
		expect(role.AssignableScopes).toEqual([`/subscriptions/${SUB_ID}`]);
		expect(log).toMatch(new RegExp(`role assignment create .*--scope /subscriptions/${SUB_ID} --condition`));
		expect(log).toContain("identity create --name alethia-provisioner --resource-group alethia-connector");
		expect(out).not.toContain("resource_group=");
	});

	it("the resource-group scope creates and assigns a group-named role on the group only", () => {
		const { log, out } = run({ ALETHIA_AZURE_RESOURCE_GROUP: "team-payments" });
		const [role, catalog] = roles(log);
		const group = `/subscriptions/${SUB_ID}/resourceGroups/team-payments`;
		expect(role.Name).toBe(azureConnectorRoleName({ subscriptionId: SUB_ID, resourceGroup: "team-payments" }));
		expect(role.NotActions).toEqual([...AZURE_CONNECTOR_RESOURCE_GROUP_NOT_ACTIONS]);
		expect(role.AssignableScopes).toEqual([group]);
		expect(log).toMatch(new RegExp(`role assignment create .*--scope ${group} --condition`));
		// The identity lives in its own group, which the role is never assigned on.
		expect(log).toContain("identity create --name alethia-provisioner --resource-group alethia-connector");
		expect(log).not.toMatch(/role assignment create .*--role Alethia Provisioner.*--scope \/subscriptions\/[^ ]+\/resourceGroups\/alethia-connector/);
		// Nothing but the read-only catalog role reaches the subscription.
		expect(catalog.AssignableScopes).toEqual([`/subscriptions/${SUB_ID}`]);
		expect(catalog.Actions.every((a) => a.endsWith("/read"))).toBe(true);
		expect(out).toContain("resource_group=team-payments");
	});

	// The identity cannot change itself: a ReadOnly lock on it, after its trust and its Reader-on-self
	// are written, and lifted first on a re-run so the update is not refused by it.
	it.each([
		["subscription", {}],
		["resource group", { ALETHIA_AZURE_RESOURCE_GROUP: "team-payments" }],
	])("the %s scope locks the identity after writing its trust", (_scope, env) => {
		const { log } = run(env);
		const lines = log.split("\n");
		const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
		const lift = at(/^az lock delete --name alethia-identity-readonly .*--resource-name alethia-provisioner/);
		const create = at(/^az identity create /);
		const trust = at(/^az identity federated-credential create /);
		const reader = at(/^az role assignment create .*--role acdd72a7-3385-48ef-bd42-f606fba81ae7 --scope \/subscriptions\/[^ ]+\/resourceGroups\/alethia-connector\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/alethia-provisioner/);
		const lock = at(/^az lock create --name alethia-identity-readonly --lock-type ReadOnly .*--resource-name alethia-provisioner/);
		expect([lift, create, trust, reader, lock].every((i) => i >= 0)).toBe(true);
		expect(lift).toBeLessThan(create);
		expect(trust).toBeLessThan(lock);
		expect(reader).toBeLessThan(lock);
	});

	it("refuses an identity group that is the scoped group", () => {
		expect(() =>
			run({ ALETHIA_AZURE_RESOURCE_GROUP: "team-payments", ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP: "team-payments" }),
		).toThrow();
	});

	// An identity an earlier setup put in the scoped group keeps working (same client id), is locked, and
	// the output says how to move it.
	it("keeps an earlier identity in the scoped group, locks it, and says how to move it", () => {
		const { log } = run({ ALETHIA_AZURE_RESOURCE_GROUP: "team-payments" }, [
			`  "identity show"*"--resource-group team-payments -o none"*) exit 0;;`,
		]);
		expect(log).toContain("identity create --name alethia-provisioner --resource-group team-payments");
		expect(log).toMatch(/lock create --name alethia-identity-readonly --lock-type ReadOnly --resource-group team-payments/);
	});

	// Switching an identity from the subscription scope to a group: its subscription-wide Provisioner
	// assignment is removed (or the connection is not confined at all); a role this setup did not make
	// is named with the command to remove it; the group's own role and the catalog reader are kept.
	it("confines a re-used identity: removes its Provisioner assignments outside the group, names others", () => {
		const sub = "/subscriptions/11111111-2222-3333-4444-555555555555";
		const rows = [
			[`${sub}/providers/Microsoft.Authorization/roleAssignments/old`, sub, "Alethia Provisioner"],
			[`${sub}/providers/Microsoft.Authorization/roleAssignments/cat`, sub, "Alethia Catalog Reader (11111111)"],
			[`${sub}/resourceGroups/team-payments/providers/Microsoft.Authorization/roleAssignments/rg`, `${sub}/resourceGroups/Team-Payments`, "Alethia Provisioner - team-payments (11111111)"],
			[`${sub}/providers/Microsoft.Authorization/roleAssignments/contrib`, sub, "Contributor"],
		];
		const printf = rows.map((r) => r.join("\\t")).join("\\n");
		const { log, err } = runWithStderr({ ALETHIA_AZURE_RESOURCE_GROUP: "team-payments" }, [
			`  "role assignment list"*"--all"*) printf '${printf}\\n';;`,
		]);
		expect(log).toContain(`role assignment delete --ids ${sub}/providers/Microsoft.Authorization/roleAssignments/old`);
		expect(log).not.toMatch(/role assignment delete --ids \S*\/(cat|rg|contrib)\b/);
		expect(err).toContain(`az role assignment delete --ids ${sub}/providers/Microsoft.Authorization/roleAssignments/contrib`);
	});

	it("the catalog reader can be skipped", () => {
		const { log } = run({ ALETHIA_AZURE_RESOURCE_GROUP: "team-payments", ALETHIA_AZURE_CATALOG_READER: "0" });
		expect(roles(log)).toHaveLength(1);
	});
});

// The identity must not be able to add a trust to itself. RBAC cannot say "the templates' identities
// but not this one", so the setups lock it; this finding is what says when the lock is missing.
describe("azureSelfTrustFinding", () => {
	const CLIENT = "cccccccc-0000-0000-0000-000000000000";
	const ID = `/subscriptions/${SUB}/resourceGroups/alethia-connector/providers/Microsoft.ManagedIdentity/userAssignedIdentities/alethia-provisioner`;
	const canWrite: AzurePermissionEntry = { actions: ["Microsoft.ManagedIdentity/userAssignedIdentities/*"], notActions: [], dataActions: [], notDataActions: [] };
	const reader: AzurePermissionEntry = { actions: ["*/read"], notActions: [], dataActions: [], notDataActions: [] };

	it("flags an identity whose role covers its own trust and that nothing locks (every pre-lock connection)", async () => {
		const port = fakePort({ identityClientId: vi.fn(async () => CLIENT), permissions: vi.fn(async () => [canWrite]) });
		expect(await azureSelfTrustFinding([ID], CLIENT, port)).toBe(AZURE_SELF_TRUST_FINDING);
		expect(port.permissions).toHaveBeenCalledWith(ID);
	});

	it("an unreadable lock is no evidence of a lock", async () => {
		const port = fakePort({
			identityClientId: vi.fn(async () => CLIENT),
			permissions: vi.fn(async () => [canWrite]),
			lockLevels: vi.fn(async () => {
				throw new Error("HTTP 403");
			}),
		});
		expect(await azureSelfTrustFinding([ID], CLIENT, port)).toBe(AZURE_SELF_TRUST_FINDING);
	});

	it("a ReadOnly lock on the identity clears it, whatever the role says", async () => {
		const port = fakePort({
			identityClientId: vi.fn(async () => CLIENT),
			permissions: vi.fn(async () => [canWrite]),
			lockLevels: vi.fn(async () => ["ReadOnly"]),
		});
		expect(await azureSelfTrustFinding([ID], CLIENT, port)).toBeNull();
	});

	it("an identity in a group the role does not reach is clean", async () => {
		const port = fakePort({ identityClientId: vi.fn(async () => CLIENT), permissions: vi.fn(async () => [reader]) });
		expect(await azureSelfTrustFinding([ID], CLIENT, port)).toBeNull();
		expect(azureActionsNotGranted([AZURE_FEDERATED_CREDENTIAL_WRITE], [reader], "control")).toHaveLength(1);
	});

	// Nothing is concluded about an identity that is not this connection's.
	it("skips a candidate whose client id is another identity's, and finds nothing without one", async () => {
		const port = fakePort({ identityClientId: vi.fn(async () => "another-client"), permissions: vi.fn(async () => [canWrite]) });
		expect(await azureSelfTrustFinding([ID], CLIENT, port)).toBeNull();
		expect(port.permissions).not.toHaveBeenCalled();
	});

	it("looks first where the token says, then the setups' own group, then the scoped group", () => {
		const fromToken = `/subscriptions/${SUB}/resourceGroups/elsewhere/providers/Microsoft.ManagedIdentity/userAssignedIdentities/mine`;
		expect(azureIdentityCandidates({ subscriptionId: SUB, resourceGroup: "team-payments" }, fromToken)).toEqual([
			fromToken,
			ID,
			`/subscriptions/${SUB}/resourceGroups/team-payments/providers/Microsoft.ManagedIdentity/userAssignedIdentities/alethia-provisioner`,
		]);
		const payload = Buffer.from(JSON.stringify({ xms_mirid: fromToken })).toString("base64url");
		expect(identityIdFromToken(`h.${payload}.s`)).toBe(fromToken);
		expect(identityIdFromToken("not-a-jwt")).toBeNull();
	});
});

// The module protects the identity the same way the script does.
describe("the connector module locks its identity", () => {
	it("locks the identity ReadOnly after its trust, and gives it Reader on itself", () => {
		expect(tofu).toMatch(/resource "azurerm_management_lock" "identity" \{[\s\S]*?lock_level = "ReadOnly"[\s\S]*?azurerm_federated_identity_credential\.alethia/);
		expect(tofu).toMatch(/resource "azurerm_role_assignment" "identity_self_reader" \{\n\s+scope\s+= azurerm_user_assigned_identity\.alethia\.id/);
		expect(script).toContain('LOCK_NAME="alethia-identity-readonly"');
		expect(tofu).toContain('name       = "alethia-identity-readonly"');
	});
});

// A connection scoped to one group must not be able to write outside it: that is the guarantee the
// scope makes (beta run 2026-12-22: an identity re-used from a subscription-scoped setup kept its
// subscription-wide role, and a deploy created a group of its own). Refused, not advisory.
describe("azureConfinementBreach", () => {
	const GROUP = { subscriptionId: SUB, resourceGroup: "team-payments" };
	const catalog: AzurePermissionEntry = {
		actions: ["Microsoft.Resources/subscriptions/locations/read", "Microsoft.Compute/skus/read"],
		notActions: [],
		dataActions: [],
		notDataActions: [],
	};

	it("is confined with only reads above the group", async () => {
		const port = fakePort({ permissions: vi.fn(async () => [catalog]) });
		expect(await azureConfinementBreach(GROUP, port)).toEqual([]);
		expect(port.permissions).toHaveBeenCalledWith(`/subscriptions/${SUB}`);
	});

	it("names every write above the group, an entry's subtractions applying to it alone", async () => {
		const provisioner = currentRole();
		const port = fakePort({ permissions: vi.fn(async () => [catalog, provisioner]) });
		const writes = await azureConfinementBreach(GROUP, port);
		expect(writes).toContain("Microsoft.ContainerService/managedClusters/*");
		expect(writes).toContain("Microsoft.KeyVault/vaults/secrets/*");
		expect(writes?.every((a) => !a.endsWith("/read"))).toBe(true);
		const msg = azureConfinementRefusal("team-payments", "client-id", writes ?? []);
		expect(msg).toContain("scoped to resource group team-payments");
		expect(msg).toContain("refused");
	});

	it("does not apply to a subscription-scoped connection, and says nothing it cannot read", async () => {
		const port = fakePort({ permissions: vi.fn(async () => [currentRole()]) });
		expect(await azureConfinementBreach({ subscriptionId: SUB }, port)).toBeNull();
		const failing = fakePort({
			permissions: vi.fn(async () => {
				throw new Error("HTTP 503");
			}),
		});
		expect(await azureConfinementBreach(GROUP, failing)).toBeNull();
	});
});
