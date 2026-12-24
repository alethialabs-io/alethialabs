// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Alibaba connector permission preflight and script/OpenTofu parity. The drift it closes was real:
// the Cloud Shell script's Data policy lacked every KMS key verb main.tf gained in #2262, so a
// script-made connection 403'd on kms:CreateKey at the ACK Secrets-encryption key after a green plan.
// Parity is read back out of each artifact here, not trusted from the generator.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	ALIBABA_ACK_REQUIRED_SERVICE_ROLES,
	ALIBABA_CONNECTOR_PERMISSIONS_VERSION,
	ALIBABA_CONNECTOR_REQUIRED_ACTIONS,
	ALIBABA_CONNECTOR_VERSION_MARKER,
} from "@/lib/cloud-providers/generated/alibaba-connector-permissions";
import {
	type AlibabaRamPort,
	alibabaAckRolesFinding,
	checkAlibabaConnectorPermissions,
	missingAckServiceRoles,
	ramRoleNameFromArn,
} from "@/lib/cloud-providers/permissions/alibaba";
import { connectorPermissionRefusal } from "@/lib/cloud-providers/permissions/evaluate";

const repo = (...p: string[]) => resolve(__dirname, "../../../../..", ...p);
const script = readFileSync(repo("infra/connector/alibaba/alethia-alibaba-setup.sh"), "utf8");
const tofu = readFileSync(repo("infra/connector/alibaba/main.tf"), "utf8");

interface Source {
	version: number;
	versionMarker: string;
	roleDescription: string;
	policies: { key: string; actions: string[] }[];
	serviceLinkedRoles: { statements: { Effect: string; Action: string[]; Resource: string }[] };
	ackAccountSetup: { serviceType: string; serviceRoles: { name: string; service: string; requiredBeforeDeploy: boolean }[] };
}

/** Narrows the parsed source to what these assertions read. */
function isSource(v: unknown): v is Source {
	return typeof v === "object" && v !== null && "policies" in v && "serviceLinkedRoles" in v && "ackAccountSetup" in v;
}
const parsed: unknown = JSON.parse(readFileSync(repo("infra/connector/alibaba/permissions.json"), "utf8"));
if (!isSource(parsed)) throw new Error("alibaba permissions.json lost its shape");
const SOURCE = parsed;

const ROLE = "acs:ram::1234567890123456:role/alethiaprovisioner";

/** The documents of a role holding the current set, optionally without some actions. */
function documents(without: string[] = []): unknown[] {
	const drop = new Set(without);
	return [
		...SOURCE.policies.map((p) => ({
			Version: "1",
			Statement: [{ Effect: "Allow", Action: p.actions.filter((a) => !drop.has(a)), Resource: "*" }],
		})),
		{ Version: "1", Statement: SOURCE.serviceLinkedRoles.statements },
	];
}

/** A fake RAM answering from fixed data. */
function fakePort(over: Partial<AlibabaRamPort> = {}): AlibabaRamPort {
	return {
		roleDescription: vi.fn(async () => SOURCE.roleDescription),
		policyDocuments: vi.fn(async () => documents()),
		roleExists: vi.fn(async () => true),
		...over,
	};
}

describe("checkAlibabaConnectorPermissions", () => {
	it("reads the role name out of a RAM role ARN", () => {
		expect(ramRoleNameFromArn(ROLE)).toBe("alethiaprovisioner");
		expect(ramRoleNameFromArn("arn:aws:iam::123456789012:role/x")).toBeNull();
	});

	it("stops at a current version in the role description", async () => {
		const port = fakePort({
			roleDescription: vi.fn(
				async () => `${SOURCE.roleDescription} (${ALIBABA_CONNECTOR_VERSION_MARKER}=${ALIBABA_CONNECTOR_PERMISSIONS_VERSION})`,
			),
		});
		const v = await checkAlibabaConnectorPermissions(ROLE, port);
		expect(v).toMatchObject({ status: "current", evidence: "tag" });
		expect(port.policyDocuments).not.toHaveBeenCalled();
	});

	it("lists the KMS key verbs a role without the #2262 fix lacks, read back from its own policies", async () => {
		const kms = ["kms:CreateKey", "kms:SetKeyPolicy"];
		const port = fakePort({ policyDocuments: vi.fn(async () => documents(kms)) });
		const v = await checkAlibabaConnectorPermissions(ROLE, port);
		expect(port.policyDocuments).toHaveBeenCalledWith("alethiaprovisioner");
		expect(v).toMatchObject({ status: "stale", evidence: "policies", missing: kms });
		expect(connectorPermissionRefusal(v, { cloud: "Alibaba", principal: ROLE, noun: "RAM role" })).toContain(
			`The Alibaba connection's RAM role (${ROLE}) is missing 2 permissions`,
		);
	});

	it("answers unknown for a role too old to read itself — never a refusal", async () => {
		const denied = vi.fn(async () => {
			throw new Error("Forbidden.NoPermission: ram:GetRole");
		});
		const v = await checkAlibabaConnectorPermissions(ROLE, fakePort({ roleDescription: denied, policyDocuments: denied }));
		expect(v.status).toBe("unknown");
		expect(connectorPermissionRefusal(v, { cloud: "Alibaba", principal: ROLE })).toBeNull();
	});
});

describe("ACK account set-up before a deploy", () => {
	it("refuses nothing when every required ACK service role exists", async () => {
		const port = fakePort();
		expect(await alibabaAckRolesFinding(port)).toBeNull();
		expect(port.roleExists).toHaveBeenCalledTimes(ALIBABA_ACK_REQUIRED_SERVICE_ROLES.length);
	});

	it("names the roles RAM says do not exist, and the two ways to fix it", async () => {
		const absent = new Set(["AliyunCSDefaultRole", "AliyunCSManagedSecurityRole"]);
		const port = fakePort({ roleExists: vi.fn(async (name: string) => !absent.has(name)) });
		expect(await missingAckServiceRoles(port)).toEqual(["AliyunCSDefaultRole", "AliyunCSManagedSecurityRole"]);
		const refusal = await alibabaAckRolesFinding(port);
		expect(refusal).toContain("2 ACK service roles (AliyunCSDefaultRole, AliyunCSManagedSecurityRole)");
		expect(refusal).toContain("Run the Alibaba connection setup again");
		expect(refusal).toContain("https://cs.console.alibabacloud.com");
	});

	it("counts only a definite 'does not exist': an unreadable role refuses nothing", async () => {
		const port = fakePort({
			roleExists: vi.fn(async (name: string) => {
				if (name === "AliyunCSDefaultRole") throw new Error("Throttling");
				return null;
			}),
		});
		expect(await alibabaAckRolesFinding(port)).toBeNull();
	});

	it("requires the KMS role the template's default secrets encryption needs", () => {
		expect(ALIBABA_ACK_REQUIRED_SERVICE_ROLES).toContain("AliyunCSManagedSecurityRole");
		expect(ALIBABA_ACK_REQUIRED_SERVICE_ROLES).toContain("AliyunCSDefaultRole");
		expect([...ALIBABA_ACK_REQUIRED_SERVICE_ROLES]).toEqual(
			SOURCE.ackAccountSetup.serviceRoles.filter((r) => r.requiredBeforeDeploy).map((r) => r.name),
		);
	});
});

describe("Alibaba connector permission set parity", () => {
	it("the script activates ACK and creates every ACK service role the source lists, each trusting its service", () => {
		expect(script).toContain(`ACK_SERVICE_TYPE="${SOURCE.ackAccountSetup.serviceType}"`);
		expect(script).toContain('aliyun cs POST /service/open --type "${ACK_SERVICE_TYPE}"');
		expect(script).toContain("*ORDER.OPEND*");
		const words = script.match(/^ACK_SERVICE_ROLES="([^"]*)"$/m)?.[1]?.split(" ") ?? [];
		expect(words).toEqual(SOURCE.ackAccountSetup.serviceRoles.map((r) => `${r.name}:${r.service}`));
		expect(script).toContain('--PolicyType System --PolicyName "${name}Policy"');
	});

	it("the module activates ACK and checks for the same ACK service roles", () => {
		expect(tofu).toContain(`ack_service_type = "${SOURCE.ackAccountSetup.serviceType}"`);
		expect(tofu).toContain('data "alicloud_ack_service" "ack"');
		const block = tofu.split("  ack_service_roles = {\n")[1]?.split("\n  }")[0] ?? "";
		const pairs = [...block.matchAll(/^\s+(\S+)\s+=\s+"([^"]+)"$/gm)].map((m) => `${m[1]}:${m[2]}`);
		expect(pairs).toEqual(SOURCE.ackAccountSetup.serviceRoles.map((r) => `${r.name}:${r.service}`));
		expect(tofu).toContain('check "ack_service_roles"');
	});

	it("the script writes every policy document, KMS key verbs included", () => {
		for (const p of SOURCE.policies) {
			const doc: unknown = JSON.parse(script.match(new RegExp(`^POLICY_${p.key.toUpperCase()}='([^']*)'$`, "m"))?.[1] ?? "null");
			expect(doc).toEqual({ Version: "1", Statement: [{ Effect: "Allow", Action: p.actions, Resource: "*" }] });
		}
		expect(script).toMatch(/^POLICY_DATA='[^']*"kms:CreateKey"/m);
		const slr: unknown = JSON.parse(script.match(/^SLR_DOC='([^']*)'$/m)?.[1] ?? "null");
		expect(slr).toEqual({ Version: "1", Statement: SOURCE.serviceLinkedRoles.statements });
	});

	it("the module declares the same action lists and the same service-linked-role document", () => {
		const locals = tofu.split("  provisioning_custom_policies = {\n")[1]?.split("\n  }\n}")[0] ?? "";
		for (const p of SOURCE.policies) {
			const block = locals.split(new RegExp(`\\n?    ${p.key} = \\[`))[1]?.split("\n    ]")[0] ?? "";
			expect([...block.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual(p.actions);
		}
		const slr = tofu.match(/resource "alicloud_ram_policy" "service_linked_roles" \{[\s\S]*?<<-JSON\n([\s\S]*?)\n\s*JSON\n/)?.[1];
		expect(JSON.parse(slr ?? "null")).toEqual({ Version: "1", Statement: SOURCE.serviceLinkedRoles.statements });
	});

	it("both stamp the version in the role description, and a re-run upgrades every policy and re-stamps", () => {
		const stamped = `${SOURCE.roleDescription} (${SOURCE.versionMarker}=${SOURCE.version})`;
		expect(script).toContain(`ROLE_DESCRIPTION=${JSON.stringify(stamped)}`);
		expect(script).toContain('aliyun ram UpdateRole --RoleName "${ROLE_NAME}" --NewDescription "${ROLE_DESCRIPTION}"');
		expect(script).toContain('upsert_policy "${SLR_POLICY_NAME}" "${SLR_DOC}"');
		expect(script).not.toMatch(/CreatePolicyVersion[^\n]*\n[^\n]*\|\| true/);
		expect(tofu).toContain(`connector_role_description    = ${JSON.stringify(stamped)}`);
		expect(tofu).toContain("description = local.connector_role_description");
		expect(ALIBABA_CONNECTOR_PERMISSIONS_VERSION).toBe(SOURCE.version);
	});

	it("the console requires the concrete actions, the preflight's own reads included", () => {
		const expected = new Set<string>();
		for (const p of SOURCE.policies) for (const a of p.actions) if (!a.includes("*")) expected.add(a);
		for (const s of SOURCE.serviceLinkedRoles.statements) for (const a of s.Action) expected.add(a);
		expect([...ALIBABA_CONNECTOR_REQUIRED_ACTIONS]).toEqual([...expected].sort());
		expect(ALIBABA_CONNECTOR_REQUIRED_ACTIONS).toContain("ram:ListPoliciesForRole");
	});
});
