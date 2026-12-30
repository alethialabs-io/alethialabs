// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from "zod";
import { CREATABLE_CHANNEL_TYPES, RETIRED_TYPE_MESSAGE } from "@/lib/alerts/destination-types";
import { AGENT_SCOPES, APPLY_OPERATIONS } from "@/lib/approvals/types";
import { DEFAULT_IAC_VERSION } from "@/lib/compat/iac-engine";
import {
	addonMode,
	alertSeverity,
	environmentLifecycle,
	environmentStage,
	placementMode,
} from "@/lib/db/schema/enums";
import { designBranchSchema, designPathSchema } from "@/lib/management-mode/design-target";
import { isNotReservedTfvarKey, RESERVED_TFVAR_MESSAGE } from "@/lib/validations/byo-iac";
import { DEFAULT_THROTTLE_SECONDS } from "@/lib/validations/alerts";
import { resourceKindSchema } from "@/lib/validations/classification";
import { cliProjectNodeShapeRequest } from "@/lib/validations/cli-contract";
import { environmentNameSchema, namespaceSchema } from "@/lib/validations/names";
import { environmentMatrixSchema } from "@/lib/validations/project-form.schema";
import { projectNameSchema } from "@/lib/validations/project-name";
import { CREATE_STARTS } from "@/lib/projects/create-templates";

/**
 * The request-body validators of the `/api/cli` routes.
 *
 * A Next.js route module may export only its HTTP handlers and route config, so a validator that
 * lives in a route file cannot be imported by anything else. These live here instead, and each
 * route imports its own — as does the public OpenAPI document (lib/openapi), which therefore
 * describes exactly the body the route accepts, from one definition.
 *
 * `tests/lib/openapi/drift.test.ts` holds that arrangement: a documented route that validates its
 * body with a schema it declares itself, rather than one it imports, fails it.
 */

// ── Projects ───────────────────────────────────────────────────────────────────────────────────

/** Body of POST /api/cli/projects — create a project (+ its default environment).
 *
 * `placement_mode` and `environments` were the two fields the CLI never sent, even though
 * `insertProjectWithDefaultFabric` has always accepted and validated them. The consequence was not a
 * missing feature but a cost one: with no matrix, EVERY environment the CLI created came out
 * `dedicated`, which is a cluster each. A four-cloud two-tier demo built from the terminal
 * provisioned eight clusters where the product's own placement story provisions four.
 *
 * `environments` reuses the console form's own validator (`environmentMatrixSchema`) rather than
 * restating it, so the shape the fan-out receives is the shape the fan-out was written against.
 *
 * `instance_type` / `node_size` (#5266) are the node shape, from the wire contract
 * (`cliProjectNodeShapeRequest`, which the Go client is strict-decoded against). They are mutually
 * exclusive: the Go resolver PREFERS `instance_types` over `node_size`, so a row carrying both would
 * provision the machine type and silently ignore the size the caller also asked for. A machine type
 * also needs a cloud, because it names one cloud's SKU — with no linked account there is nothing to
 * say it belongs to. */
export const createProjectBody = z
	.object({
		// The console's name rule (trimmed, 1–100, at least one letter or digit), not a looser one of
		// its own: a name the CLI accepted used to be one the console could not rename to itself.
		project_name: projectNameSchema,
		region: z.string().min(1),
		cloud_identity_id: z.string().uuid().optional(),
		stage: z.enum(environmentStage.enumValues).default("development"),
		iac_version: z.string().min(1).default(DEFAULT_IAC_VERSION),
		placement_mode: z.enum(placementMode.enumValues).optional(),
		environments: environmentMatrixSchema.optional(),
		...cliProjectNodeShapeRequest.shape,
		// The Create project page's shorthand (lib/projects/create-shorthand.ts): a template, or the
		// proposal of finished scans. Each makes the page's project: one production environment.
		template: z.enum(CREATE_STARTS).optional(),
		from_scans: z.array(z.string().min(1)).min(1).max(10).optional(),
	})
	.superRefine((body, ctx) => {
		if (body.template !== undefined || body.from_scans !== undefined) {
			const field = body.template !== undefined ? "template" : "from_scans";
			const shaped =
				body.environments !== undefined ||
				body.placement_mode !== undefined ||
				body.instance_type !== undefined ||
				body.node_size !== undefined;
			if (shaped) {
				ctx.addIssue({
					code: "custom",
					path: [field],
					message:
						"A template or scans make the Create project page's project, so they take no environments, placement, machine type or node size",
				});
			}
			if (body.stage !== "production") {
				ctx.addIssue({
					code: "custom",
					path: [field],
					message: "A template or scans make one production environment: send stage production",
				});
			}
			if (body.template !== undefined && body.from_scans !== undefined) {
				ctx.addIssue({
					code: "custom",
					path: ["template"],
					message: "Start from a template or from scans, not both",
				});
			}
		}
		if (body.instance_type !== undefined && body.node_size !== undefined) {
			ctx.addIssue({
				code: "custom",
				path: ["node_size"],
				message: "instance_type and node_size are mutually exclusive: pass one",
			});
		}
		if (body.instance_type !== undefined && body.cloud_identity_id === undefined) {
			ctx.addIssue({
				code: "custom",
				path: ["instance_type"],
				message:
					"instance_type names one cloud's machine type, so it needs cloud_identity_id; use node_size for a cloud-indifferent size",
			});
		}
	});

/** Body of POST /api/cli/projects/:id/environments — add an environment.
 *
 * `placement_mode` and its companions are the fix for a silent cost bomb. This route inserted with
 * `fabric_id` unset, and `project_environments.placement_mode` defaults to `dedicated` — so
 * `project env add staging` did not fail, it quietly became a WHOLE NEW CLUSTER with its own tofu
 * state key. The isolation ladder the product leads with (namespace → vcluster → dedicated) was
 * unreachable from the CLI, and the cheap rungs are the interesting ones. */
export const addEnvironmentBody = z.object({
	/** Validated AND normalized by the shared rule (lib/validations/names.ts), which is the same
	 *  one `project create --env` and the console's own `addEnvironment` action now use. Parsing
	 *  yields the stored slug, so this route cannot forget the normalization step — and it now
	 *  refuses a name a console route would permanently shadow (`project env add settings` used to
	 *  create an environment whose URL was unreachable forever). */
	name: environmentNameSchema,
	stage: z.enum(environmentStage.enumValues).default("development"),
	region: z.string().min(1).optional(),
	/** Defaults to `namespace`: an environment ADDED to an existing project is the cheap-rung case,
	 *  and the expensive one should be the word you typed rather than the one you got. */
	placement_mode: z.enum(placementMode.enumValues).default("namespace"),
	/** The Fabric to place onto, by name. Ignored for `dedicated` (which owns a new Fabric).
	 *  Defaults to the project's default Fabric — "the second tier is free" only works if a shared
	 *  placement lands on the Fabric that already exists. */
	fabric: z.string().min(1).optional(),
	/** ArgoCD destination namespace for a shared placement. NULL → derived from the env name.
	 *  Kubernetes' own grammar, exactly. The pattern here required a leading letter and constrained
	 *  nothing at the end, so it ACCEPTED `dev-` — which Kubernetes refuses, making the failure
	 *  arrive at apply time naming a namespace rather than a name — and refused `1dev`, which
	 *  Kubernetes accepts. */
	namespace: namespaceSchema.optional(),
	lifecycle: z.enum(environmentLifecycle.enumValues).optional(),
});

/** Body of POST .../addons — enable or reconfigure one catalog add-on.
 *
 * `values` is intentionally an open record at the EDGE and narrowed immediately after: `enableAddon`
 * runs the add-on's own `def.configSchema.safeParse` on it, so each add-on's knobs are validated by
 * the definition that owns them rather than by a second schema here that would drift from the
 * catalog. `values_yaml` is the Advanced raw-Helm escape hatch, parsed and rejected as YAML by the
 * same action.
 *
 * One rule for every optional field (#5545, and #5525 for `version`): ABSENT keeps what is stored.
 * `values_yaml` and `version` are cleared by `null` or `""`; a `values` key is merged over the stored
 * knobs, and a key sent as `null` is reset to the add-on's default; `mode` absent keeps the stored
 * mode. `reconfigure.ts` applies it. A `version` pin is checked by `lib/addons/chart-version.ts`
 * inside `enableAddon` — one definition of a valid pin, refused with the same sentence the console
 * shows. */
export const enableAddonBody = z.object({
	addon_id: z.string().min(1),
	mode: z.enum(addonMode.enumValues).optional(),
	values: z.record(z.string(), z.unknown()).optional(),
	values_yaml: z.string().nullish(),
	version: z.string().nullish(),
});

/** Body of DELETE .../addons — disable one add-on. */
export const disableAddonBody = z.object({ addon_id: z.string().min(1) });

/** Body of POST .../addons/bump. */
export const bumpBody = z.object({
	addon_id: z.string().min(1).max(128),
	again: z.boolean().optional(),
});

/**
 * Body of POST .../byo-charts — attach or update one BYO Helm chart.
 *
 * snake_case on the wire, matching every other CLI route and `byoChartWire`, then mapped to
 * `attachByoChart`'s camelCase input. The mapping is naming only: `byoChartAttachSchema.parse` inside
 * the action is what decides validity — the repo-URL shape, the git-chart-needs-a-path refinement,
 * and the YAML-mapping check — so there is still exactly one definition of a valid chart.
 */
export const attachChartBody = z.object({
	id: z.string().trim().min(1),
	repo_url: z.string().trim().min(1),
	chart_path: z.string().trim().optional(),
	ref: z.string().trim().optional(),
	namespace: z.string().trim().optional(),
	values_yaml: z.string().nullish(),
	git_credential_id: z.string().min(1).nullish(),
	values: z.record(z.string(), z.unknown()).optional(),
});

/** Body of DELETE .../byo-charts — detach one chart by id. */
export const detachChartBody = z.object({ id: z.string().trim().min(1) });

/** Body of POST .../byo-charts/scan — scan one attached chart by id. */
export const scanChartBody = z.object({ id: z.string().trim().min(1) });

/**
 * Body of POST .../byo-iac — attach (or replace) the environment's BYO IaC source.
 *
 * snake_case matches `iacSourceAttachSchema`'s own field names, so this body IS that shape plus
 * nothing. `attachIacSource` re-parses it with that schema, which is what normalises the path
 * ("/foo/" → "foo") and enforces the scalar-only tfvars rule — a nested object or an array in
 * `var_values` is refused there rather than being written and failing at apply.
 */
export const attachIacBody = z.object({
	repo_url: z.string().trim().min(1),
	ref: z.string().trim().min(1).nullish(),
	path: z.string().trim().optional(),
	git_credential_id: z.string().uuid().nullish(),
	// The reserved platform namespace, checked HERE and not only in the action. attachIacSource
	// validates with the throwing `.parse()`, and byoWriteError classifies an escaped ZodError by
	// regex over its message — which for this rule fell through to a 500 carrying a raw Zod dump.
	// A rule the CLI can trip needs a 400 that names the field, not a server fault.
	var_values: z
		.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
		.refine(
			(v) => Object.keys(v).every(isNotReservedTfvarKey),
			RESERVED_TFVAR_MESSAGE,
		)
		.optional(),
});

/** Body of POST .../components/:kind — `fields` is the open `--set` field map, validated
 * server-side against the kind's drizzle-zod insert schema. */
export const addComponentBody = z.object({
	name: z.string().min(1).optional(),
	fields: z.record(z.string(), z.unknown()).default({}),
});

/** Body of PATCH .../components/:kind/:name — the fields to change, and nothing else. `strict` so a
 * `name` (a rename) or any other key is a 400 rather than silently ignored. */
export const updateComponentBody = z
	.object({ fields: z.record(z.string(), z.unknown()) })
	.strict();

/** Body of PATCH /api/cli/projects/:id/settings — the project's switches. Every one is optional, at
 * least one must be sent, and `strict` makes any other key a 400. `pr_plan_environments` (#8483) is
 * `"all"` (every changed environment plans on a pull request, the default) or the names of the
 * environments that do; the route refuses a name the project does not have. */
export const updateProjectSettingsBody = z
	.object({
		rescan_on_push: z.boolean().optional(),
		pr_plan_environments: z
			.union([z.literal("all"), z.array(z.string().trim().min(1).max(253)).min(1).max(200)])
			.optional(),
	})
	.strict()
	.refine((b) => b.rescan_on_push !== undefined || b.pr_plan_environments !== undefined, {
		message: "send at least one setting",
	});

/**
 * Body of POST /api/cli/projects/:id/settings/management — change who writes the project's design
 * (#8485). `switch_to_git` names the repository (`owner/name`, resolved against the org's active
 * installations), branch and path; `switch_to_ui` must carry `confirm: true`; `cancel_switch` takes
 * nothing. `strict` makes any other key a 400. The branch and path rules are the proposal's own.
 */
export const updateProjectManagementBody = z.discriminatedUnion("action", [
	z
		.object({
			action: z.literal("switch_to_git"),
			repository: z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/, "repository must be owner/name"),
			branch: designBranchSchema,
			path: designPathSchema,
		})
		.strict(),
	z.object({ action: z.literal("switch_to_ui"), confirm: z.boolean() }).strict(),
	z.object({ action: z.literal("cancel_switch") }).strict(),
]);

// ── Organization administration ────────────────────────────────────────────────────────────────

/** Body of POST /api/cli/orgs/:id/teams — create a team. */
export const createTeamBody = z.object({ name: z.string().min(1) });

/** The fields both SSO provider bodies share, each optional here; the create body requires its own. */
const ssoProviderFields = {
	/** The email domain the provider is authoritative for. */
	domain: z.string().trim().min(1).max(253),
	/**
	 * OIDC: the issuer URL its discovery document is read from. SAML takes none since #8363: Alethia
	 * sets the SP entity id. A CLI from before #8363 sends the IdP's entity id here for SAML, and it
	 * is read that way.
	 */
	issuer: z.string().trim().min(1).max(2048),
	/** OIDC client id. */
	client_id: z.string().trim().min(1).max(512),
	/** OIDC client secret. Never returned by any route. */
	client_secret: z.string().trim().min(1).max(4096),
	/** SAML sign-on URL. */
	entry_point: z.string().trim().min(1).max(2048),
	/** SAML signing certificate (PEM or bare base64). */
	cert: z.string().trim().min(1).max(20_000),
	/** SAML IdP entity id — the IdP's own id, never Alethia's SP entity id. */
	idp_entity_id: z.string().trim().min(1).max(2048),
	/** SAML: the IdP's metadata URL, read once through the outbound guard; never stored. */
	idp_metadata_url: z.string().trim().min(1).max(2048),
	/** SAML: the IdP's metadata document (the XML of `--idp-metadata-file`); never stored. */
	idp_metadata_xml: z.string().min(1).max(512 * 1024),
	/** The IdP claim that carries the email (the protocol's default when absent). */
	mapping_email: z.string().trim().min(1).max(256),
	/** The IdP claim that carries the name (the protocol's default when absent). */
	mapping_name: z.string().trim().min(1).max(256),
};

/**
 * Body of POST /api/cli/sso — register an identity provider for the active organization. OIDC needs
 * `issuer`, `client_id` and `client_secret`; SAML needs `entry_point` and `cert` (and the IdP entity
 * id), or its IdP metadata as `idp_metadata_url` or `idp_metadata_xml`, which fills all three. A
 * field of the other protocol is refused rather than ignored.
 */
export const createSsoProviderBody = z
	.object({
		type: z.enum(["oidc", "saml"]),
		provider_id: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.regex(/^[a-z0-9-]+$/, "Lowercase letters, numbers and dashes only"),
		domain: ssoProviderFields.domain,
		issuer: ssoProviderFields.issuer.optional(),
		client_id: ssoProviderFields.client_id.optional(),
		client_secret: ssoProviderFields.client_secret.optional(),
		entry_point: ssoProviderFields.entry_point.optional(),
		cert: ssoProviderFields.cert.optional(),
		idp_entity_id: ssoProviderFields.idp_entity_id.optional(),
		idp_metadata_url: ssoProviderFields.idp_metadata_url.optional(),
		idp_metadata_xml: ssoProviderFields.idp_metadata_xml.optional(),
		mapping_email: ssoProviderFields.mapping_email.optional(),
		mapping_name: ssoProviderFields.mapping_name.optional(),
	})
	.superRefine((body, ctx) => {
		// SAML's three IdP values may all come from its metadata instead (#8363).
		const fromMetadata = body.idp_metadata_url !== undefined || body.idp_metadata_xml !== undefined;
		if (body.idp_metadata_url !== undefined && body.idp_metadata_xml !== undefined) {
			ctx.addIssue({ code: "custom", path: ["idp_metadata_xml"], message: "pass the IdP metadata as a URL or a document, not both" });
		}
		if (body.type === "oidc" && body.issuer === undefined) {
			ctx.addIssue({ code: "custom", path: ["issuer"], message: "issuer is required for oidc" });
		}
		const own =
			body.type === "oidc"
				? (["client_id", "client_secret"] as const)
				: fromMetadata
					? ([] as const)
					: (["entry_point", "cert"] as const);
		const other =
			body.type === "oidc"
				? (["entry_point", "cert", "idp_entity_id", "idp_metadata_url", "idp_metadata_xml"] as const)
				: (["client_id", "client_secret"] as const);
		for (const field of own) {
			if (body[field] === undefined) ctx.addIssue({ code: "custom", path: [field], message: `${field} is required for ${body.type}` });
		}
		for (const field of other) {
			if (body[field] !== undefined) ctx.addIssue({ code: "custom", path: [field], message: `${field} does not apply to ${body.type}` });
		}
	});

/**
 * Body of PATCH /api/cli/sso/:id — change an identity provider. Every field is optional and an
 * omitted one keeps its stored value, a secret included. A field of the other protocol is refused by
 * the write path.
 */
export const updateSsoProviderBody = z
	.object({
		domain: ssoProviderFields.domain.optional(),
		issuer: ssoProviderFields.issuer.optional(),
		client_id: ssoProviderFields.client_id.optional(),
		client_secret: ssoProviderFields.client_secret.optional(),
		entry_point: ssoProviderFields.entry_point.optional(),
		cert: ssoProviderFields.cert.optional(),
		idp_entity_id: ssoProviderFields.idp_entity_id.optional(),
		idp_metadata_url: ssoProviderFields.idp_metadata_url.optional(),
		idp_metadata_xml: ssoProviderFields.idp_metadata_xml.optional(),
		mapping_email: ssoProviderFields.mapping_email.optional(),
		mapping_name: ssoProviderFields.mapping_name.optional(),
	})
	.strict()
	.refine((body) => body.idp_metadata_url === undefined || body.idp_metadata_xml === undefined, {
		path: ["idp_metadata_xml"],
		message: "pass the IdP metadata as a URL or a document, not both",
	});

/** Body of POST /api/cli/orgs/:id/teams/:teamId/members — put one person on the team, by USER id
 * (the `user_id` of `alethia members list`, not the member id). */
export const addTeamMemberBody = z.object({ user_id: z.uuid() });

/** Body of POST /api/cli/orgs/:id/members — invite a user by email. */
export const inviteBody = z.object({
	email: z.string().email(),
	role: z.string().min(1),
});

/** Body of POST /api/cli/roles — a named custom role plus its permission keys. */
export const createRoleBody = z.object({
	name: z.string().min(1).max(120),
	permission_keys: z.array(z.string()).default([]),
});

/** Body of PUT /api/cli/roles/:id — a custom role's WHOLE new state, as the console's updateRole
 * takes it: the name, the description and the complete key set. A field left out is not "keep";
 * the CLI reads the role first and sends what it is not changing, so the rewrite is explicit.
 * The bounds are updateRole's own (app/server/actions/roles.ts), so neither surface accepts a role
 * the other would refuse. */
export const updateRoleBody = z.object({
	name: z.string().trim().min(1).max(120),
	description: z.string().max(500).optional(),
	permission_keys: z.array(z.string().max(200)).max(500),
});

/** Body of POST /api/cli/grants — bind a principal to EXACTLY one of a role or a
 * single permission, at a resource scope, as allow or deny. resource_id omitted =
 * org-wide.
 *
 * `resource_type` stays `z.string()` HERE and is parsed by `parseGrantResource` in the handler,
 * not turned into a `z.enum`. A parse failure on this schema answers with a flat "Invalid request
 * body" that names no field, and #4734 turns on the refusal NAMING the accepted set — an admin who
 * wrote `projects` has to be able to see what the kinds are. The org-kind-with-an-id refusal is
 * returned from the same parse, for the same reason. */
export const createGrantBody = z.object({
	principal_type: z.enum(["user", "team"]),
	principal_id: z.uuid(),
	effect: z.enum(["allow", "deny"]).default("allow"),
	role_id: z.uuid().nullable().optional(),
	permission_key: z.string().nullable().optional(),
	resource_type: z.string().min(1).default("org"),
	resource_id: z.uuid().nullable().optional(),
});

/** Body of POST /api/approvals — request a person's approval to deploy or destroy a reviewed plan. */
export const requestApprovalBody = z.object({
	plan_job_id: z.uuid(),
	operation: z.enum(APPLY_OPERATIONS),
	/** The requester's note, untrusted text (lib/approvals/request.ts keeps at most 500 characters). */
	reason: z.string().max(500).nullish(),
});

/**
 * Body of POST /api/cli/projects/:id/release — release one environment (#6927). `env` is required:
 * a release never falls back to the project's default environment. `bundle_sha256` is the digest of
 * the handover bundle the caller downloaded (GET on the same path); the release refuses one that no
 * longer matches the environment's state (`stale_bundle`).
 */
export const releaseEnvironmentBody = z.object({
	env: z.string().trim().min(1),
	/** The typed `project/environment`. */
	confirm: z.string().trim().min(1),
	/** Why, recorded in Activity. */
	reason: z.string().trim().min(1).max(500),
	bundle_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/**
 * Body of POST /api/cli/projects/:id/delete — delete a project (#8877). `confirm` is the typed
 * `org/project` the preview (GET on the same path) names; `reason` is optional, and shown to the person
 * who approves an agent's or a service token's request as untrusted text.
 */
export const deleteProjectBody = z.object({
	confirm: z.string().trim().min(1),
	reason: z.string().trim().max(500).optional(),
});

/** Body of POST /api/cli/tokens — mint a service token. */
export const createTokenSchema = z.object({
	name: z.string().trim().min(1, "a token needs a name").max(120),
	/** Days until expiry. Omitted ⇒ non-expiring, which the caller chooses explicitly. */
	expires_in_days: z.number().int().positive().max(3650).optional(),
	/** The verbs the token may use. Omitted ⇒ every scope. An unknown scope is a 400. */
	scopes: z.array(z.enum(AGENT_SCOPES)).min(1).optional(),
	/** The projects the token may touch. Omitted ⇒ every project of the org. */
	project_ids: z.array(z.uuid()).min(1).optional(),
});

/** Body of POST /api/cli/classification/assignments — assign one classification value to a
 * resource, addressed by dimension key and value slug. */
export const assignBody = z.object({
	kind: resourceKindSchema,
	id: z.string().uuid(),
	dimension_key: z.string().min(1),
	value_slug: z.string().min(1),
});

// ── Alerts ─────────────────────────────────────────────────────────────────────────────────────

/** Body of POST /api/cli/alerts — bind a set of event-key patterns to channels. */
export const createAlertBody = z.object({
	name: z.string().min(1).max(120),
	event_patterns: z.array(z.string().min(1)).min(1),
	channel_ids: z.array(z.uuid()).min(1),
	severity: z.enum(alertSeverity.enumValues).default("warning"),
	// The re-alert window; the same default as the console form (lib/validations/alerts.ts).
	throttle_seconds: z.number().int().min(0).max(604_800).default(DEFAULT_THROTTLE_SECONDS),
});

/** Body of POST /api/cli/channels — `config` carries email recipients and/or the
 * transport's destination (URL / PagerDuty routing key). Only the creatable types are accepted; a
 * webhook's signing secret is generated by Alethia and returned once in the response, never sent. */
export const createChannelBody = z.object({
	name: z.string().min(1).max(120),
	type: z.enum(CREATABLE_CHANNEL_TYPES, { error: RETIRED_TYPE_MESSAGE }),
	config: z
		.object({
			recipients: z.array(z.string().email()).optional(),
			url: z.string().url().optional(),
			routing_key: z.string().min(1).optional(),
		})
		.default({}),
});

// ── Runners and fleet ──────────────────────────────────────────────────────────────────────────

/**
 * Body of POST /api/cli/runners/register.
 *
 * `metadata` is deliberately NOT accepted. `runners.metadata` is
 * `jsonb().$type<RunnerMetadata>()` — a known shape whose fields (`deploy_config`,
 * `cloud_instance_id`) are server-managed: the fleet scaler correlates a DB runner to its VM
 * through `cloud_instance_id`, and `deploy_config` records what a DEPLOY_RUNNER job was given.
 * Accepting it would let a caller write arbitrary JSON into a typed field the fleet controller
 * reads, and no client has ever sent it.
 */
export const registerRunnerBody = z.object({
	name: z.string().min(1).max(120),
	cloud_identity_id: z.string().uuid().optional(),
});

/** Body of PUT /api/cli/fleet/:provider — the editable subset of a pool's config. A
 * pinned `version` and a release `channel` are mutually exclusive (a version pin wins). */
export const updateFleetBody = z.object({
	warm_min: z.number().int().min(0).optional(),
	max: z.number().int().min(0).optional(),
	slots_per_runner: z.number().int().min(1).optional(),
	enabled: z.boolean().optional(),
	channel: z.string().min(1).nullable().optional(),
	version: z.string().min(1).nullable().optional(),
});
