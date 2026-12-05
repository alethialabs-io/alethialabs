// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Generates the Go CLI contract fixtures (packages/core/api/testdata/*.json)
// from the Zod wire contract. The contract (lib/validations/cli-contract.ts) is
// the single source of truth: this turns each schema into JSON Schema via
// z.toJSONSchema and deterministically samples one representative value, so the
// fixtures can never silently diverge from the contract. The Go strict-decode
// test (packages/core/api/contract_test.go) then proves the hand-curated Go
// structs match those fixtures. A DB change flows: schema → contract → here →
// fixture diff (CI git-diff) → Go test names the field to add.
//
// Determinism is essential — fixed values, schema property order, no randomness —
// so `git diff` only fires on a real contract change. Run: pnpm -C apps/console run gen:cli-fixtures

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { cliContract, identityCliFixtures, proposalsCliFixtures } from "@/lib/validations/cli-contract";
import { toArray } from "@/lib/coerce";
import { asRecord } from "@/lib/records";
import { typedEntries } from "@/lib/typed-object";

// Fixed sample values (deterministic). The UUID is a valid v4 that also satisfies
// drizzle-zod's strict uuid pattern; the timestamp satisfies z.iso.datetime.
const SAMPLE_UUID = "00000000-0000-4000-8000-000000000000";
const SAMPLE_TS = "2026-01-01T00:00:00.000Z";

type JsonSchema = Record<string, unknown>;

/** Resolves a local $ref against the root document's $defs/definitions. */
function deref(schema: unknown, root: JsonSchema): JsonSchema | undefined {
	if (!schema || typeof schema !== "object") return undefined;
	const s = asRecord(schema);
	if (typeof s.$ref === "string") {
		const segments = s.$ref.replace(/^#\//, "").split("/");
		let cur: unknown = root;
		for (const seg of segments) cur = asRecord(cur)[seg];
		return cur && typeof cur === "object" ? asRecord(cur) : undefined;
	}
	return s;
}

/** Deterministically samples one valid value for a JSON Schema node. */
function sample(node: unknown, root: JsonSchema): unknown {
	const schema = deref(node, root);
	if (!schema) return null;

	// Unions (nullable renders as anyOf:[X, {type:null}]) — take the first non-null branch.
	const union = toArray(schema.anyOf ?? schema.oneOf);
	if (union.length > 0) {
		const nonNull =
			union.find((b) => deref(b, root)?.type !== "null") ?? union[0];
		return sample(nonNull, root);
	}

	if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];

	// z.literal(x) renders as {type, const: x} — the const IS the only valid value,
	// so it must win over the type-based default (e.g. a literal `true` must not
	// sample as the boolean default `false`).
	if ("const" in schema) return schema.const;

	const typeVal = schema.type;
	const type = Array.isArray(typeVal)
		? (typeVal.find((t) => t !== "null") ?? typeVal[0])
		: typeVal;

	switch (type) {
		case "object": {
			const props = asRecord(schema.properties);
			if (Object.keys(props).length > 0) {
				// Emit every property (ignore `required`) so optional/nullable fields
				// the Go struct models are always present — keeps the Go reverse-check green.
				const out: Record<string, unknown> = {};
				for (const [key, child] of Object.entries(props)) out[key] = sample(child, root);
				return out;
			}
			return {}; // open record (z.record / z.unknown)
		}
		case "array":
			return [sample(schema.items ?? {}, root)];
		case "string":
			if (schema.format === "uuid") return SAMPLE_UUID;
			if (schema.format === "date-time") return SAMPLE_TS;
			return "string";
		case "integer":
		case "number": {
			// A BOUND ON THE NUMBER IS PART OF THE CONTRACT, and sampling the type's default of 0
			// ignores it — `z.number().int().positive()` renders as `exclusiveMinimum: 0`, so the
			// fixture came out holding a value the very schema it was generated from rejects. That
			// is not hypothetical: `page_info.json` has carried `"limit": 0` against
			// `pageInfoSchema`'s `.positive()` since #3666, and nothing caught it because the
			// fixture is not in `cli-contract.test.ts`'s list (see the note there).
			//
			// ZERO UNLESS ZERO IS OUT OF RANGE — deliberately not "the schema's minimum". Zod
			// renders every `.int()` with the SAFE-INTEGER bounds as its `minimum`/`maximum`, so
			// reading `minimum` unconditionally replaces every integer in every fixture with
			// -9007199254740991: a number no wire ever carries, in 19 files, to fix two. The bound
			// is consulted only to decide whether the existing placeholder is legal.
			//
			// Only the LOWER bound is consulted, because a field whose maximum excludes zero does
			// not exist in this contract; adding the branch would be code no schema can reach.
			const exclusive = schema.exclusiveMinimum;
			if (typeof exclusive === "number" && exclusive >= 0) return exclusive + 1;
			const minimum = schema.minimum;
			if (typeof minimum === "number" && minimum > 0) return minimum;
			return 0;
		}
		case "boolean":
			return false;
		case "null":
			return null;
		default:
			return null;
	}
}

// contract registry key → fixture filename in packages/core/api/testdata/.
const FIXTURES: Record<keyof typeof cliContract, string> = {
	RunnersResponse: "runners.json",
	ByoChartAttachResponse: "byo_attach.json",
	ByoScanResponse: "byo_scan.json",
	RunnerRegistrationResponse: "runner_registration.json",
	DesignApplyResponse: "design_apply.json",
	ClustersPageResponse: "clusters_page.json",
	ClusterDetailResponse: "cluster_detail.json",
	CloudIdentitiesResponse: "cloud_identities.json",
	JobsPageResponse: "jobs_page.json",
	JobResponse: "job_response.json",
	PageInfo: "page_info.json",
	Job: "job.json",
	JobLogsResponse: "job_logs.json",
	RepositoriesResponse: "repositories.json",
	ProviderStatus: "provider_status.json",
	InitIdentity: "init_identity.json",
	ConnectIdentity: "connect_identity.json",
	DeployRunnerResponse: "deploy_runner.json",
	LatestRelease: "latest_release.json",
	WhoAmI: "whoami.json",
	GitHubAppStatus: "github_app_status.json",
	OrgsResponse: "orgs.json",
	MembersResponse: "members.json",
	TeamsResponse: "teams.json",
	ChannelsResponse: "channels.json",
	ChannelResponse: "channel.json",
	AlertRulesResponse: "alert_rules.json",
	AlertRuleResponse: "alert_rule.json",
	ActivityResponse: "activity.json",
	RolesResponse: "roles.json",
	RoleResponse: "role.json",
	GrantsResponse: "grants.json",
	GrantResponse: "grant.json",
	SsoProvidersResponse: "sso_providers.json",
	SsoProviderResponse: "sso_provider.json",
	BillingResponse: "billing.json",
	UsageResponse: "usage.json",
	FleetPoolsResponse: "fleet_pools.json",
	FleetPoolResponse: "fleet_pool.json",
	ProjectResponse: "project.json",
	ProjectNodeShapeRequest: "create_project_node_shape.json",
	EnvironmentsResponse: "environments.json",
	EnvironmentResponse: "environment.json",
	DestroyTreeResponse: "destroy_tree.json",
	ReleaseResponse: "release.json",
	ProjectDeletePreviewResponse: "project_delete_preview.json",
	ProjectDeleteResponse: "project_delete.json",
	ComponentsResponse: "components.json",
	ComponentResponse: "component.json",
	ComponentConflictResponse: "component_conflict.json",
	DriftResponse: "drift.json",
	CostResponse: "cost.json",
	ProtectionResponse: "protection.json",
	ProjectSwitchesResponse: "project_switches.json",
	ProjectManagementResponse: "project_management.json",
	SyncRetryResponse: "sync_retry.json",
	ProbesResponse: "probes.json",
	AddonsResponse: "addons.json",
	AddonCatalogResponse: "addon_catalog.json",
	ByoChartsResponse: "byo_charts.json",
	IacSourceResponse: "iac_source.json",
	PromotionsResponse: "promotions.json",
	PromotionResponse: "promotion.json",
	StagedChangesResponse: "staged_changes.json",
	ChangePullRequestResponse: "change_pull_request.json",
	CloudInventoryResponse: "cloud_inventory.json",
	OrgSettingsResponse: "org_settings.json",
	AgentsResponse: "agents.json",
	AgentResponse: "agent.json",
	ClassificationDimensionsResponse: "classification_dimensions.json",
	ClassificationAssignmentsResponse: "classification_assignments.json",
	KubeconfigMintRequest: "kubeconfig_mint_request.json",
	KubeconfigMintResponse: "kubeconfig_mint_response.json",
	KubeconfigMintPollResponse: "kubeconfig_mint_poll.json",
	RunnerKubeconfigMintSpec: "runner_kubeconfig_mint_spec.json",
	RunnerKubeconfigMintResult: "runner_kubeconfig_mint_result.json",
	KubeconfigMintCredential: "kubeconfig_mint_credential.json",
	// The identity-governance features (EDN-P0, #8649) name their fixtures beside their schemas.
	...identityCliFixtures,
	// Repository proposals (#8730) name theirs beside their schemas too.
	...proposalsCliFixtures,
};

// The kubeconfig mint channel (#5280) carries base64url keys and ciphertext under a length + pattern
// bound, and its poll / result / credential shapes are discriminated unions. The sampler emits
// "string" for a patterned string and takes a union's FIRST branch, so it would write fixtures the
// contract itself rejects, and would lock only the least informative variant. These are written out
// instead, each the RICHEST variant (the one that carries the sealed blob or the credential).
//
// The key is the RFC 9180 suite vector's recipient key (DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 /
// AES-256-GCM, pkRm) and the blob is that vector's `enc || ct` for sequence 0 — real material of the
// right shape. It does NOT open under a mint's AAD; it is a shape fixture, not a seal test (those live
// in packages/core/kubeaccess/seal_test.go).
const MINT_PUBLIC_KEY = "Qw9LmFlmUUWmsbonQCRIe9ZvA6LdV313U8aNfX0AwAw";
const MINT_SEALED =
	"bJPgmGnfNALXvyMb9UD63TXNVr4U-XF48JVNuUt_wlbl2EzVMc-1gwlufPqWQb0wec86kc2oE8Ut619RK-mTGYCkHeElqSXNrYWdW3o";
const OVERRIDES: Partial<Record<keyof typeof cliContract, unknown>> = {
	// #6927: a release answers one of two shapes, and its digest is a 64-hex pattern the sampler
	// cannot satisfy. The richer variant is written out: `approval_required`, carrying the approval
	// the Go `Approval` struct decodes. The `released` variant is decoded from an inline value in
	// packages/core/api/contract_test.go.
	ReleaseResponse: {
		status: "approval_required",
		bundle_sha256: "a".repeat(64),
		approval: {
			id: SAMPLE_UUID,
			status: "pending",
			operation: "release",
			project_id: SAMPLE_UUID,
			environment_id: SAMPLE_UUID,
			plan_job_id: SAMPLE_UUID,
			digest_prefix: "aaaaaaaa",
			expires_at: SAMPLE_TS,
			decided_at: null,
			consumed_job_id: null,
		},
		approve_path: "/acme/~/approvals?selected=00000000-0000-4000-8000-000000000000",
	},
	// #8877: a project delete answers one of two shapes too. The richer variant is written out:
	// `approval_required`, whose approval names no environment and no job (both null). The `deleted`
	// variant is decoded from an inline value in packages/core/api/contract_test.go.
	ProjectDeleteResponse: {
		status: "approval_required",
		approval: {
			id: SAMPLE_UUID,
			status: "pending",
			operation: "delete_project",
			project_id: SAMPLE_UUID,
			environment_id: null,
			plan_job_id: null,
			digest_prefix: "aaaaaaaa",
			expires_at: SAMPLE_TS,
			decided_at: null,
			consumed_job_id: null,
		},
		approve_path: "/acme/~/approvals?selected=00000000-0000-4000-8000-000000000000",
	},
	KubeconfigMintRequest: {
		tier: "readonly",
		ttl_seconds: 3600,
		shape: "exec",
		client_public_key: MINT_PUBLIC_KEY,
	},
	KubeconfigMintResponse: {
		mint: {
			id: SAMPLE_UUID,
			cluster_id: SAMPLE_UUID,
			job_id: SAMPLE_UUID,
			tier: "readonly",
			shape: "exec",
			ttl_seconds: 3600,
			status: "pending",
			expires_at: SAMPLE_TS,
		},
	},
	KubeconfigMintPollResponse: {
		status: "ready",
		private_endpoint: false,
		sealed: MINT_SEALED,
	},
	RunnerKubeconfigMintSpec: {
		mint_id: SAMPLE_UUID,
		cluster_id: SAMPLE_UUID,
		tier: "readonly",
		shape: "exec",
		ttl_seconds: 3600,
		client_public_key: MINT_PUBLIC_KEY,
	},
	RunnerKubeconfigMintResult: {
		status: "ready",
		mint_id: SAMPLE_UUID,
		sealed: MINT_SEALED,
		private_endpoint: false,
	},
	KubeconfigMintCredential: {
		shape: "exec",
		tier: "readonly",
		server: "https://203.0.113.10:6443",
		certificate_authority_data: "Q0EtREFUQQ==",
		token: "sample-token",
		expires_at: SAMPLE_TS,
	},
};

const testdataDir = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../../packages/core/api/testdata",
);
mkdirSync(testdataDir, { recursive: true });

for (const [key, file] of typedEntries(FIXTURES)) {
	const js = asRecord(z.toJSONSchema(cliContract[key], { target: "draft-7" }));
	const override = OVERRIDES[key];
	const value = override !== undefined
		? override
		: key === "LatestRelease"
			? {
					version: "1.2.3",
					release_notes: "Release notes",
					released_at: SAMPLE_TS,
					github_release_url:
						"https://github.com/alethialabs-io/alethia-cli/releases/tag/v1.2.3",
					min_supported_version: "1.0.0",
			  }
			: sample(js, js);
	writeFileSync(join(testdataDir, file), `${JSON.stringify(value, null, "\t")}\n`);
	console.log(`wrote testdata/${file}`);
}

console.log(`\n${Object.keys(FIXTURES).length} fixtures generated from the CLI contract.`);
