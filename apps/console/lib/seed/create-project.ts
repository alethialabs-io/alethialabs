// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The demo org's Create project states: a GitHub app installation with six repositories, and three
// scans of them, one finished with its proposal, one running and one stopped. Seed data only: the
// create page reads these rows through its usual reads, and nothing here is a path the product
// runs. Each scan opens by hand at `/{slug}/~/new?scan=<job id>`, which the seed prints.
//
// The installation belongs to the deployment's hosted GitHub App (`registration_id` null). The
// picker lists an org's installed repositories only once the instance has SOME GitHub App, so on an
// instance with none (a sandbox box) the seed also registers a placeholder App: a row with a fresh
// throwaway key that no GitHub App answers to. Nothing reaches GitHub through it; it only lets the
// picker read the seeded rows. It is never written where an App already exists, and it is shared by
// every demo org on the instance, so a teardown leaves it.

import { generateKeyPairSync } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { encryptSecret } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db";
import { designProposals, gitAppRegistrations, gitInstallationRepos, gitInstallations, jobs } from "@/lib/db/schema";
import { signedJob } from "@/lib/db/signed-job";
import { GITHUB_API_BASE_URL, GITHUB_WEB_HOST, hostedAppCredentials } from "@/lib/git/github-app/credentials";
import type { ProposalEvidence } from "@/lib/proposals/contract";
import { dockerfilePath, materialiseChangeset } from "@/lib/proposals/materialise";
import { digestFiles, locateSignal, verifyEvidence } from "@/lib/scanner/evidence";
import type { InferredStack } from "@/lib/scanner/schema";
import type { DesignProposalInference, DesignProposalSource, RepoDigest } from "@/types/jsonb.types";

/** What the create-project seed needs of the demo seed's context. */
export interface CreateProjectSeedCtx {
	db: Db;
	orgId: string;
	ownerId: string;
	now: Date;
	id: (name: string) => string;
}

/** The GitHub account the demo app is installed on. */
const ACCOUNT = "acme";

/** The repositories the app can see, most recently pushed first, as the create mockup lists them. */
const REPOS: readonly { name: string; private: boolean; pushedHoursAgo: number }[] = [
	{ name: "checkout", private: true, pushedHoursAgo: 2 },
	{ name: "payments-api", private: true, pushedHoursAgo: 26 },
	{ name: "web-storefront", private: true, pushedHoursAgo: 74 },
	{ name: "platform", private: true, pushedHoursAgo: 98 },
	{ name: "infra", private: true, pushedHoursAgo: 170 },
	{ name: "docs-site", private: false, pushedHoursAgo: 340 },
];

/** The finished scan's repository as the scanner's digest holds it: the files its evidence cites. */
const CHECKOUT_DIGEST: Omit<RepoDigest, "scanned_at"> = {
	repo_url: `https://github.com/${ACCOUNT}/checkout`,
	ref: "main",
	file_count: 84,
	languages: { TypeScript: 71, Dockerfile: 1, JSON: 6 },
	manifests: [
		{
			path: "package.json",
			content:
				'{\n  "name": "checkout",\n  "dependencies": {\n    "express": "^4.21.0",\n    "pg": "^8.13.0",\n    "ioredis": "^5.4.1"\n  }\n}\n',
		},
	],
	dockerfiles: [
		{
			path: "Dockerfile",
			content: [
				"FROM node:22-alpine",
				"WORKDIR /app",
				"COPY package.json package-lock.json ./",
				"RUN npm ci --omit=dev",
				"COPY . .",
				"RUN npm run build",
				"ENV NODE_ENV=production",
				"USER node",
				"ENV PORT=8080",
				"EXPOSE 8080",
				'CMD ["node", "dist/server.js"]',
				"",
			].join("\n"),
		},
	],
	env_examples: [{ path: ".env.example", content: "PORT=8080\nDATABASE_URL=\nREDIS_URL=\n" }],
	signals: ["postgres", "redis"],
	services: [
		{
			path: "",
			name: "checkout",
			hasDockerfile: true,
			runtime: "node",
			port: 8080,
			needs: ["postgres", "redis"],
			env: ["DATABASE_URL", "REDIS_URL"],
		},
	],
};

/** What the model read from that digest, stored as its answer, so the demo never calls a model. */
const CHECKOUT_STACK: InferredStack = {
	runtime: "node",
	framework: "express",
	summary: "An Express checkout API with a Postgres database and a Redis cache for carts.",
	scale: "small",
	container: { dockerfile: true, port: 8080 },
	needs: [
		{
			kind: "database",
			engine: "postgresql",
			sizeHint: "medium",
			name: "checkout-db",
			confidence: 0.95,
			rationale: "DATABASE_URL and the pg client.",
			evidence: [{ path: ".env.example", signal: "DATABASE_URL=" }],
		},
		{
			kind: "cache",
			engine: "redis",
			sizeHint: "small",
			name: "carts",
			confidence: 0.9,
			rationale: "REDIS_URL and the ioredis client.",
			evidence: [{ path: ".env.example", signal: "REDIS_URL=" }],
		},
	],
};

/** The three scans' job ids. */
export interface SeededScans {
	/** Whether the seed registered the placeholder GitHub App (the console had none). */
	readonly placeholderApp: boolean;
	readonly done: string;
	readonly running: string;
	readonly stopped: string;
}

/** A stable numeric GitHub id for this demo slug's installation, so two demo slugs never collide. */
function installationNumber(id: (name: string) => string): string {
	return String(Number.parseInt(id("git:installation").replace(/-/g, "").slice(0, 8), 16));
}

/** The evidence the server stores for the finished scan: each need's claim checked, and the FROM line. */
function checkoutEvidence(digest: RepoDigest): ProposalEvidence[] {
	const files = digestFiles(digest);
	const evidence = CHECKOUT_STACK.needs.flatMap((need) => verifyEvidence(digest.repo_url, files, need.evidence ?? []));
	const path = dockerfilePath("");
	const content = files.get(path);
	const from = content?.split("\n").find((l) => l.startsWith("FROM "));
	const line = content === undefined || from === undefined ? null : locateSignal(content, from);
	if (from !== undefined && line !== null) evidence.push({ repo_url: digest.repo_url, path, line, signal: from, verified: true });
	return evidence;
}

/** The finished scan's digest, as of `scannedAt`. */
function checkoutDigest(scannedAt: Date): RepoDigest {
	return { ...CHECKOUT_DIGEST, scanned_at: scannedAt.toISOString() };
}

/**
 * The finished scan's proposal as the server materialises one: its source, the stored inference, the
 * checked evidence and the changeset, placed on `placementIdentity` (AWS) in eu-west-1 on the built-in
 * rates. Pure, so a unit test reads what the demo shows.
 */
export function checkoutProposal(input: {
	proposalId: string;
	scanJobId: string;
	placementIdentity: string;
	scannedAt: Date;
}) {
	const digest = checkoutDigest(input.scannedAt);
	const sources: DesignProposalSource[] = [
		{ repo_url: digest.repo_url, ref: "main", sha: null, scan_path: "", installation_repo_id: null, scan_job_id: input.scanJobId },
	];
	const inference: DesignProposalInference = {
		repo_url: digest.repo_url,
		scan_path: "",
		stack: CHECKOUT_STACK,
		services: digest.services ?? [],
	};
	const evidence = checkoutEvidence(digest);
	const changeset = materialiseChangeset({
		proposalId: input.proposalId,
		revision: 1,
		baseDesignRevision: null,
		inferences: [inference],
		sources,
		evidence,
		placement: { identity_id: input.placementIdentity, provider: "aws", region: "eu-west-1" },
		shapeProvider: "aws",
		prices: null,
	});
	return { sources, inference, evidence, changeset };
}

/** True when this console already has a GitHub App: a registration row, or the hosted App's env. */
async function hasGitHubApp(db: Db): Promise<boolean> {
	const [row] = await db.select({ id: gitAppRegistrations.id }).from(gitAppRegistrations).where(eq(gitAppRegistrations.host, GITHUB_WEB_HOST)).limit(1);
	if (row) return true;
	try {
		return hostedAppCredentials() !== null;
	} catch {
		return true; // partly configured: someone is setting a real App up, so leave it to them
	}
}

/** Registers the placeholder App described at the top of this file, when the console has none. */
async function ensurePlaceholderApp(ctx: CreateProjectSeedCtx): Promise<boolean> {
	if (await hasGitHubApp(ctx.db)) return false;
	const { privateKey } = generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});
	await ctx.db
		.insert(gitAppRegistrations)
		.values({
			host: GITHUB_WEB_HOST,
			api_base_url: GITHUB_API_BASE_URL,
			app_id: "0",
			slug: "alethia-demo-seed",
			client_id: "demo-seed",
			secrets: encryptSecret({ private_key: privateKey, webhook_secret: "demo-seed", client_secret: "demo-seed" }),
			name: "Demo seed (no GitHub App)",
			created_by: ctx.ownerId,
		})
		.onConflictDoNothing();
	return true;
}

/**
 * Seeds the installation, its repositories and the three scans, and returns the scans' job ids. The
 * finished scan's proposal is stored ready, placed on `placementIdentity` (the AWS production
 * account) in eu-west-1 on the built-in rates; the page prices it again for the account chosen.
 */
export async function seedCreateProject(ctx: CreateProjectSeedCtx, placementIdentity: string): Promise<SeededScans> {
	const { db, orgId, ownerId, now, id } = ctx;
	const placeholderApp = await ensurePlaceholderApp(ctx);
	const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
	const secondsAgo = (s: number) => new Date(now.getTime() - s * 1000);

	const installationId = id("git:installation");
	const number = installationNumber(id);
	await db
		.insert(gitInstallations)
		.values({
			id: installationId,
			installation_id: number,
			account_id: number,
			account_login: ACCOUNT,
			account_type: "organization",
			repository_selection: "selected",
			org_id: orgId,
			installed_by: ownerId,
			status: "active",
			permissions: { contents: "read", metadata: "read" },
		})
		.onConflictDoNothing();
	for (const [i, repo] of REPOS.entries()) {
		await db
			.insert(gitInstallationRepos)
			.values({
				git_installation_id: installationId,
				provider_repo_id: String(Number(number) + 100 + i),
				full_name: `${ACCOUNT}/${repo.name}`,
				default_branch: "main",
				private: repo.private,
				pushed_at: hoursAgo(repo.pushedHoursAgo),
			})
			.onConflictDoNothing();
	}

	const scans: SeededScans = {
		placeholderApp,
		done: id("scan:checkout"),
		running: id("scan:platform"),
		stopped: id("scan:web-storefront"),
	};
	/** The columns every scan shares: the owner's ANALYZE_REPO job of one repository's main. */
	const scanOf = (repo: string): Pick<typeof jobs.$inferInsert, "org_id" | "user_id" | "job_type" | "initiated_by" | "config_snapshot"> => ({
		org_id: orgId,
		user_id: ownerId,
		job_type: "ANALYZE_REPO",
		initiated_by: "user",
		config_snapshot: { repo_url: `https://github.com/${ACCOUNT}/${repo}`, ref: "main" },
	});
	const digest = checkoutDigest(secondsAgo(600));
	await db
		.insert(jobs)
		.values(
			signedJob({
				...scanOf("checkout"),
				id: scans.done,
				status: "SUCCESS",
				created_at: secondsAgo(640),
				started_at: secondsAgo(638),
				completed_at: secondsAgo(600),
				execution_metadata: { repo_digest: digest },
			}),
		)
		.onConflictDoNothing();
	await db
		.insert(jobs)
		.values(
			signedJob({
				...scanOf("platform"),
				id: scans.running,
				status: "PROCESSING",
				created_at: secondsAgo(24),
				started_at: secondsAgo(24),
			}),
		)
		.onConflictDoNothing();
	await db
		.insert(jobs)
		.values(
			signedJob({
				...scanOf("web-storefront"),
				id: scans.stopped,
				status: "FAILED",
				created_at: secondsAgo(900),
				started_at: secondsAgo(898),
				completed_at: secondsAgo(880),
				error_message: "The runner could not clone the repository (403 from GitHub).",
			}),
		)
		.onConflictDoNothing();

	// The finished scan's proposal, stored as the create page's own read stores one: by its author,
	// for exactly that scan, ready.
	const proposalId = id("proposal:checkout");
	const { sources, inference, evidence, changeset } = checkoutProposal({
		proposalId,
		scanJobId: scans.done,
		placementIdentity,
		scannedAt: secondsAgo(600),
	});
	await db
		.insert(designProposals)
		.values({
			id: proposalId,
			org_id: orgId,
			origin: "scan",
			status: "ready",
			scan_job_ids: [scans.done],
			sources,
			inferred_stacks: [inference],
			evidence,
			changeset,
			revision: changeset.revision,
			created_by: ownerId,
		})
		.onConflictDoNothing();

	return scans;
}

/** Deletes what {@link seedCreateProject} wrote for `orgId`; its scans go with the org's jobs. */
export async function teardownCreateProject(db: Db, orgId: string): Promise<void> {
	await db.delete(designProposals).where(and(eq(designProposals.org_id, orgId), eq(designProposals.origin, "scan")));
	await db.delete(gitInstallations).where(eq(gitInstallations.org_id, orgId)); // cascades its repositories
}
