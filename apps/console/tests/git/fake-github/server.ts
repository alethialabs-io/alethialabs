// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A STATEFUL, IN-PROCESS FAKE OF THE GITHUB REST SURFACE THE PULL-REQUEST LOOP USES (GIT-G13, #6888).
//
// It answers through the `fetch` seam every GitHub call in lib/git/** goes through
// (lib/git/github-app/api.ts `githubRequest`, which falls back to the global `fetch`), so a test either
// passes `fake.fetch` where a function takes a `fetchImpl`, or installs it as the global `fetch` to drive
// the production code paths that pass none. Nothing here touches a network.
//
// WHAT IT HOLDS. One App, one installation, and repositories with a real object model: blobs addressed
// by their git blob id, commits with a tree and parents, branches, pull requests that can be opened,
// pushed to and merged, check runs, issue comments, Deployments with their statuses, and the
// protection flag of each branch. A test drives GitHub's side (`commit`, `openPullRequest`, `push`,
// `merge`) and reads back what the console did (`checkRuns`, `comments`, `deployments`, `requests`).
//
// WHAT IT ENFORCES, because a fake that answers anything proves nothing about the token rule
// (lib/git/github-app/app-client.ts):
//   - `/app/**` takes only an App JWT, verified against the App's key, issued by its client id (or its
//     App id, which GitHub also accepts) and living at most ten minutes;
//   - an installation token is minted only for repositories of the installation and only for
//     permissions the installation was granted, and its answer lists exactly those;
//   - every repository call takes an installation token that covers THAT repository and holds the
//     permission the endpoint needs (`Resource not accessible by integration`, 403, otherwise).
// So a loop path that used a check-scoped token to open a pull request, or a deploy-scoped token to
// read a file, fails here the way it would fail against GitHub.
//
// Webhook deliveries are built and signed in webhooks.ts; this file only produces the facts they carry.

import { createHash, createPublicKey, type KeyObject, randomBytes } from "node:crypto";
import { jwtVerify } from "jose";
import type { FetchLike } from "@/lib/git/github-app/api";
import type { GitHubAppCredentials } from "@/lib/git/github-app/credentials";

/** A GitHub permission level. */
export type PermissionLevel = "read" | "write";

/** A GitHub account as a payload carries it. */
export interface FakeAccount {
	id: number;
	login: string;
	type: "User" | "Organization" | "Bot";
}

/** One commit: its tree (path → blob id) and parents. */
export interface FakeCommit {
	sha: string;
	tree: ReadonlyMap<string, string>;
	parents: readonly string[];
	message: string;
}

/** One pull request, as the fake keeps it. */
export interface FakePullRequest {
	number: number;
	title: string;
	body: string;
	state: "open" | "closed";
	merged: boolean;
	mergedAt: string | null;
	mergeCommitSha: string | null;
	mergedBy: FakeAccount | null;
	user: FakeAccount;
	headRef: string;
	headSha: string;
	/** The repository the head lives in: this repository's id, or a fork's. */
	headRepo: { id: number; owner: string; name: string };
	baseRef: string;
	/** The base commit the head was cut from, for the merge's three-way overlay. */
	forkPoint: string;
}

/** One check run. */
export interface FakeCheckRun {
	id: number;
	name: string;
	headSha: string;
	status: "queued" | "in_progress" | "completed";
	conclusion: string | null;
	title: string;
	summary: string;
	externalId: string | null;
	detailsUrl: string | null;
	/** Every body the console sent for this check, create then updates, in order. */
	history: Array<Record<string, unknown>>;
}

/** One issue comment. */
export interface FakeComment {
	id: number;
	issueNumber: number;
	body: string;
	user: FakeAccount;
}

/** One status of a Deployment. */
export interface FakeDeploymentStatus {
	state: string;
	description: string;
}

/** One Deployment. */
export interface FakeDeployment {
	id: number;
	ref: string;
	sha: string;
	environment: string;
	description: string;
	payload: unknown;
	productionEnvironment: boolean;
	statuses: FakeDeploymentStatus[];
}

/** One repository with its whole state. */
export interface FakeRepository {
	id: number;
	owner: string;
	name: string;
	fullName: string;
	defaultBranch: string;
	private: boolean;
	blobs: Map<string, string>;
	commits: Map<string, FakeCommit>;
	branches: Map<string, string>;
	protectedBranches: Set<string>;
	pulls: Map<number, FakePullRequest>;
	checkRuns: FakeCheckRun[];
	comments: FakeComment[];
	deployments: FakeDeployment[];
	/** The next issue/pull request number: GitHub shares one sequence between the two. */
	nextNumber: number;
}

/** One request the fake answered, for assertions on what the console asked for. */
export interface FakeRequest {
	method: string;
	host: string;
	path: string;
	query: string;
	/** Who the request authenticated as. */
	auth: "app" | "installation" | "none" | "invalid";
	/** The permissions of the installation token used, when one was. */
	tokenPermissions: Readonly<Record<string, PermissionLevel>> | null;
	body: Record<string, unknown> | null;
	status: number;
}

/** A minted installation token. */
interface MintedToken {
	installationId: number;
	repositoryIds: ReadonlySet<number>;
	permissions: Readonly<Record<string, PermissionLevel>>;
	expiresAt: number;
}

/** A failure a test arranges for the next matching request. */
interface ArrangedFailure {
	method: string;
	path: RegExp;
	status: number;
}

/** What the fake is built from. */
export interface FakeGitHubOptions {
	/** The App: its client id signs the JWT the fake verifies, its key is checked, its slug names the bot. */
	app: GitHubAppCredentials;
	installationId: number;
	account: FakeAccount;
	/** What the installation was granted. Defaults to what the console's App asks for at install. */
	installationPermissions?: Record<string, PermissionLevel>;
	/** The API host requests are answered for. Defaults to the App's `apiBaseUrl` host. */
	apiHost?: string;
}

/** The permissions an Alethia installation holds by default (spec §4.5's list, at their levels). */
export const DEFAULT_INSTALLATION_PERMISSIONS: Readonly<Record<string, PermissionLevel>> = {
	metadata: "read",
	contents: "write",
	checks: "write",
	pull_requests: "write",
	deployments: "write",
};

/** The rank of a level, so `write` satisfies a `read` requirement. */
const RANK: Record<PermissionLevel, number> = { read: 1, write: 2 };

/** The git blob id of `content`: what `git hash-object` prints. */
export function gitBlobSha(content: string): string {
	const bytes = Buffer.from(content, "utf8");
	return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** Narrows a parsed JSON value to a plain object. */
function asObject(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	return Object.fromEntries(Object.entries(value));
}

/** A string field of a body, or null. */
function str(body: Record<string, unknown> | null, key: string): string | null {
	const v = body?.[key];
	return typeof v === "string" ? v : null;
}

/** A JSON answer. */
function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** GitHub's base64 for contents: wrapped at 60 characters, as the API returns it. */
function wrappedBase64(content: string): string {
	const raw = Buffer.from(content, "utf8").toString("base64");
	return raw.replace(/(.{60})/g, "$1\n");
}

/** Decodes each `/`-separated segment of a URL path tail. */
function decodeTail(tail: string): string {
	return tail.split("/").map(decodeURIComponent).join("/");
}

/** The ISO time now, to the second, as GitHub writes timestamps. */
function isoNow(): string {
	return `${new Date().toISOString().slice(0, 19)}Z`;
}

/**
 * The fake. Build one per test (or per file), seed repositories with {@link FakeGitHub.addRepository},
 * and hand `fake.fetch` to the code under test.
 */
export class FakeGitHub {
	readonly app: GitHubAppCredentials;
	readonly installationId: number;
	readonly account: FakeAccount;
	readonly installationPermissions: Readonly<Record<string, PermissionLevel>>;
	readonly apiHost: string;
	/** The App's bot account: what a comment the App posts is authored by. */
	readonly bot: FakeAccount;
	/** Every request answered, in order. */
	readonly requests: FakeRequest[] = [];
	/** False once {@link FakeGitHub.suspend} ran: every installation call is then refused. */
	installationActive = true;

	private readonly repos = new Map<string, FakeRepository>();
	private readonly tokens = new Map<string, MintedToken>();
	private readonly failures: ArrangedFailure[] = [];
	private readonly appPublicKey: KeyObject;
	private nextId = 1000;
	private commitCounter = 0;

	constructor(options: FakeGitHubOptions) {
		this.app = options.app;
		this.installationId = options.installationId;
		this.account = options.account;
		this.installationPermissions = options.installationPermissions ?? DEFAULT_INSTALLATION_PERMISSIONS;
		this.apiHost = options.apiHost ?? new URL(options.app.apiBaseUrl).host;
		this.bot = { id: 41_000_000 + options.installationId, login: `${options.app.slug}[bot]`, type: "Bot" };
		this.appPublicKey = createPublicKey(options.app.privateKey);
	}

	/** The fetch to hand to the code under test. Bound, so it can be passed around on its own. */
	readonly fetch: FetchLike = async (input, init) => this.handle(new URL(input), init);

	// ── seeding and driving GitHub's side ───────────────────────────────────────────────────────

	/**
	 * Adds a repository of the installation with `files` committed to its default branch, and returns
	 * it. `protectedBranches` are the branches GitHub reports `protected: true` for.
	 */
	addRepository(seed: {
		id: number;
		owner: string;
		name: string;
		defaultBranch?: string;
		private?: boolean;
		files?: Record<string, string>;
		protectedBranches?: readonly string[];
	}): FakeRepository {
		const defaultBranch = seed.defaultBranch ?? "main";
		const repo: FakeRepository = {
			id: seed.id,
			owner: seed.owner,
			name: seed.name,
			fullName: `${seed.owner}/${seed.name}`,
			defaultBranch,
			private: seed.private ?? true,
			blobs: new Map(),
			commits: new Map(),
			branches: new Map(),
			protectedBranches: new Set(seed.protectedBranches ?? []),
			pulls: new Map(),
			checkRuns: [],
			comments: [],
			deployments: [],
			nextNumber: 1,
		};
		this.repos.set(repo.fullName.toLowerCase(), repo);
		const root = this.writeCommit(repo, null, seed.files ?? {}, "Initial commit");
		repo.branches.set(defaultBranch, root);
		return repo;
	}

	/** The repository `fullName` (`owner/name`); throws when the fake holds none. */
	repository(fullName: string): FakeRepository {
		const repo = this.repos.get(fullName.toLowerCase());
		if (!repo) throw new Error(`the fake holds no repository ${fullName}`);
		return repo;
	}

	/**
	 * Commits `files` onto `branch` (created from the default branch when it does not exist) and returns
	 * the new commit id. A `null` content deletes the path.
	 */
	commit(fullName: string, branch: string, files: Record<string, string | null>, message = "Update files"): string {
		const repo = this.repository(fullName);
		const parent = repo.branches.get(branch) ?? repo.branches.get(repo.defaultBranch) ?? null;
		const sha = this.writeCommit(repo, parent, files, message);
		repo.branches.set(branch, sha);
		return sha;
	}

	/** Sets whether GitHub reports `branch` protected. */
	protectBranch(fullName: string, branch: string, on = true): void {
		const repo = this.repository(fullName);
		if (on) repo.protectedBranches.add(branch);
		else repo.protectedBranches.delete(branch);
	}

	/** The content of `path` at `ref` (a branch or a commit id), or null. */
	fileAt(fullName: string, ref: string, path: string): string | null {
		const repo = this.repository(fullName);
		const commit = this.resolve(repo, ref);
		const blob = commit?.tree.get(path);
		return blob === undefined ? null : (repo.blobs.get(blob) ?? null);
	}

	/** The blob id of `path` at `ref`, or null. */
	blobAt(fullName: string, ref: string, path: string): string | null {
		const commit = this.resolve(this.repository(fullName), ref);
		return commit?.tree.get(path) ?? null;
	}

	/** The commit `branch` points at; throws when there is no such branch. */
	head(fullName: string, branch: string): string {
		const sha = this.repository(fullName).branches.get(branch);
		if (!sha) throw new Error(`${fullName} has no branch ${branch}`);
		return sha;
	}

	/**
	 * Opens a pull request from `head` into `base` (default: the default branch), as `user`. With
	 * `files`, the head branch is first created from the base and those files committed to it. With
	 * `fork`, the head lives in another repository: its commit is stored here, as GitHub stores a fork's
	 * head under the pull request's ref, but the payload names the fork as the head repository.
	 */
	openPullRequest(
		fullName: string,
		input: {
			head: string;
			base?: string;
			title?: string;
			body?: string;
			user: FakeAccount;
			files?: Record<string, string | null>;
			fork?: { id: number; owner: string };
		},
	): FakePullRequest {
		const repo = this.repository(fullName);
		const base = input.base ?? repo.defaultBranch;
		const baseSha = repo.branches.get(base);
		if (!baseSha) throw new Error(`${fullName} has no base branch ${base}`);
		let headSha: string;
		if (input.files) {
			const from = input.fork ? baseSha : (repo.branches.get(input.head) ?? baseSha);
			headSha = this.writeCommit(repo, from, input.files, input.title ?? "Change");
			if (!input.fork) repo.branches.set(input.head, headSha);
		} else {
			const existing = repo.branches.get(input.head);
			if (!existing) throw new Error(`${fullName} has no head branch ${input.head}`);
			headSha = existing;
		}
		const number = repo.nextNumber++;
		const pull: FakePullRequest = {
			number,
			title: input.title ?? `Pull request ${number}`,
			body: input.body ?? "",
			state: "open",
			merged: false,
			mergedAt: null,
			mergeCommitSha: null,
			mergedBy: null,
			user: input.user,
			headRef: input.head,
			headSha,
			headRepo: input.fork
				? { id: input.fork.id, owner: input.fork.owner, name: repo.name }
				: { id: repo.id, owner: repo.owner, name: repo.name },
			baseRef: base,
			forkPoint: baseSha,
		};
		repo.pulls.set(number, pull);
		return pull;
	}

	/** The pull request `number`; throws when there is none. */
	pull(fullName: string, number: number): FakePullRequest {
		const pull = this.repository(fullName).pulls.get(number);
		if (!pull) throw new Error(`${fullName} has no pull request #${number}`);
		return pull;
	}

	/** Pushes `files` onto an open pull request's head and returns the new head commit. */
	push(fullName: string, number: number, files: Record<string, string | null>, message = "Push"): string {
		const repo = this.repository(fullName);
		const pull = this.pull(fullName, number);
		if (pull.state !== "open") throw new Error(`#${number} is not open`);
		const sha = this.writeCommit(repo, pull.headSha, files, message);
		pull.headSha = sha;
		if (pull.headRepo.id === repo.id) repo.branches.set(pull.headRef, sha);
		return sha;
	}

	/**
	 * Merges an open pull request as `mergedBy`: a merge commit on the base whose tree is the base's
	 * with every path the head changed since its fork point laid over it. Returns the merge commit.
	 */
	merge(fullName: string, number: number, mergedBy: FakeAccount): string {
		const repo = this.repository(fullName);
		const pull = this.pull(fullName, number);
		if (pull.state !== "open") throw new Error(`#${number} is not open`);
		const baseSha = this.head(fullName, pull.baseRef);
		const changes = this.changedFiles(repo, pull.forkPoint, pull.headSha);
		const merged = this.writeCommit(repo, baseSha, changes, `Merge pull request #${number}`, [pull.headSha]);
		repo.branches.set(pull.baseRef, merged);
		pull.state = "closed";
		pull.merged = true;
		pull.mergedAt = isoNow();
		pull.mergeCommitSha = merged;
		pull.mergedBy = mergedBy;
		return merged;
	}

	/** Closes an open pull request without merging it. */
	close(fullName: string, number: number): void {
		this.pull(fullName, number).state = "closed";
	}

	/** Suspends the installation: every token mint and installation call is then refused. */
	suspend(): void {
		this.installationActive = false;
	}

	/**
	 * Makes the next request matching `method` and `path` answer `status` (once). For a test of how the
	 * console reports a GitHub failure.
	 */
	failNext(method: string, path: RegExp, status: number): void {
		this.failures.push({ method, path, status });
	}

	// ── reading back what the console did ───────────────────────────────────────────────────────

	/** The check runs of `fullName`, oldest first; only those on `headSha` when given. */
	checkRuns(fullName: string, headSha?: string): FakeCheckRun[] {
		const runs = this.repository(fullName).checkRuns;
		return headSha === undefined ? [...runs] : runs.filter((r) => r.headSha === headSha);
	}

	/** The comments on issue or pull request `number`, oldest first. */
	comments(fullName: string, number: number): FakeComment[] {
		return this.repository(fullName).comments.filter((c) => c.issueNumber === number);
	}

	/** The Deployments of `fullName`, oldest first. */
	deployments(fullName: string): FakeDeployment[] {
		return [...this.repository(fullName).deployments];
	}

	/** The open pull requests of `fullName`, by number. */
	openPulls(fullName: string): FakePullRequest[] {
		return [...this.repository(fullName).pulls.values()].filter((p) => p.state === "open");
	}

	// ── the object model ─────────────────────────────────────────────────────────────────────────

	/** The commit `ref` names: a branch, else a full commit id; null when neither. */
	private resolve(repo: FakeRepository, ref: string): FakeCommit | null {
		const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
		const sha = repo.branches.get(name) ?? name;
		return repo.commits.get(sha) ?? null;
	}

	/** Writes a commit over `parent`'s tree with `files` applied, and returns its id. */
	private writeCommit(
		repo: FakeRepository,
		parent: string | null,
		files: Record<string, string | null>,
		message: string,
		extraParents: readonly string[] = [],
	): string {
		const tree = new Map(parent ? (repo.commits.get(parent)?.tree ?? []) : []);
		for (const [path, content] of Object.entries(files)) {
			if (content === null) {
				tree.delete(path);
				continue;
			}
			const blob = gitBlobSha(content);
			repo.blobs.set(blob, content);
			tree.set(path, blob);
		}
		this.commitCounter += 1;
		const parents = [...(parent ? [parent] : []), ...extraParents];
		const sha = createHash("sha1")
			.update(`commit ${this.commitCounter}\0${repo.fullName}\0${parents.join(",")}\0${message}\0${[...tree].join(";")}`)
			.digest("hex");
		repo.commits.set(sha, { sha, tree, parents, message });
		return sha;
	}

	/** The paths `to` changed relative to `from`, with their content in `to` (null = deleted). */
	private changedFiles(repo: FakeRepository, from: string, to: string): Record<string, string | null> {
		const a = repo.commits.get(from)?.tree ?? new Map<string, string>();
		const b = repo.commits.get(to)?.tree ?? new Map<string, string>();
		const out: Record<string, string | null> = {};
		for (const [path, blob] of b) if (a.get(path) !== blob) out[path] = repo.blobs.get(blob) ?? "";
		for (const path of a.keys()) if (!b.has(path)) out[path] = null;
		return out;
	}

	/** A fresh numeric id for a check run, comment or Deployment. */
	private id(): number {
		this.nextId += 1;
		return this.nextId;
	}

	// ── the REST surface ─────────────────────────────────────────────────────────────────────────

	/** Answers one request and records it. */
	private async handle(url: URL, init: RequestInit): Promise<Response> {
		const method = (init.method ?? "GET").toUpperCase();
		const raw = typeof init.body === "string" ? init.body : null;
		const body = raw === null ? null : asObject(JSON.parse(raw));
		const headers = new Headers(init.headers);
		const bearer = headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
		const record: FakeRequest = {
			method,
			host: url.host,
			path: url.pathname,
			query: url.search,
			auth: bearer ? "invalid" : "none",
			tokenPermissions: null,
			body,
			status: 0,
		};
		this.requests.push(record);
		const res = await this.route(url, method, body, bearer, record);
		record.status = res.status;
		return res;
	}

	/** Routes one request. */
	private async route(
		url: URL,
		method: string,
		body: Record<string, unknown> | null,
		bearer: string | null,
		record: FakeRequest,
	): Promise<Response> {
		if (url.host !== this.apiHost) return json(502, { message: `the fake does not answer for ${url.host}` });
		const failure = this.failures.findIndex((f) => f.method === method && f.path.test(url.pathname));
		if (failure >= 0) {
			const [f] = this.failures.splice(failure, 1);
			return json(f?.status ?? 500, { message: "arranged failure" });
		}
		const path = url.pathname;

		if (path.startsWith("/app/")) {
			if (!bearer || !(await this.verifyAppJwt(bearer))) return json(401, { message: "A JSON web token could not be decoded" });
			record.auth = "app";
			return this.appRoute(path, method, body);
		}

		const token = bearer ? this.tokens.get(bearer) : undefined;
		if (!token || token.expiresAt < Date.now()) return json(401, { message: "Bad credentials" });
		record.auth = "installation";
		record.tokenPermissions = token.permissions;
		if (!this.installationActive) return json(403, { message: "This installation has been suspended" });

		if (path === "/installation/repositories" && method === "GET") {
			if (!this.allows(token, "metadata", "read")) return this.notAccessible();
			const all = [...this.repos.values()].filter((r) => token.repositoryIds.size === 0 || token.repositoryIds.has(r.id));
			const perPage = Number(url.searchParams.get("per_page") ?? "30");
			const page = Number(url.searchParams.get("page") ?? "1");
			const slice = all.slice((page - 1) * perPage, page * perPage);
			return json(200, {
				total_count: all.length,
				repositories: slice.map((r) => ({ id: r.id, full_name: r.fullName, default_branch: r.defaultBranch, private: r.private })),
			});
		}

		const m = path.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
		if (!m) return json(404, { message: "Not Found" });
		const repo = this.repos.get(`${decodeURIComponent(m[1] ?? "")}/${decodeURIComponent(m[2] ?? "")}`.toLowerCase());
		if (!repo || !(token.repositoryIds.size === 0 || token.repositoryIds.has(repo.id))) {
			return json(404, { message: "Not Found" });
		}
		return this.repoRoute(repo, m[3] ?? "", url, method, body, token);
	}

	/** True when `token` holds `permission` at `level` or above. */
	private allows(token: MintedToken, permission: string, level: PermissionLevel): boolean {
		const held = token.permissions[permission];
		return held !== undefined && RANK[held] >= RANK[level];
	}

	/** GitHub's answer to a token without the permission an endpoint needs. */
	private notAccessible(): Response {
		return json(403, { message: "Resource not accessible by integration" });
	}

	/** Verifies an App JWT: RS256 under the App's key, issued by its client id or App id. */
	private async verifyAppJwt(token: string): Promise<boolean> {
		try {
			const { payload } = await jwtVerify(token, this.appPublicKey, { algorithms: ["RS256"] });
			if (payload.iss !== this.app.clientId && payload.iss !== this.app.appId) return false;
			const iat = payload.iat ?? 0;
			const exp = payload.exp ?? 0;
			return exp - iat <= 600;
		} catch {
			return false;
		}
	}

	/** The `/app/**` endpoints. */
	private appRoute(path: string, method: string, body: Record<string, unknown> | null): Response {
		const installation = path.match(/^\/app\/installations\/(\d+)(\/access_tokens)?$/);
		if (!installation || Number(installation[1]) !== this.installationId) return json(404, { message: "Not Found" });
		if (!installation[2] && method === "GET") {
			return json(200, {
				id: this.installationId,
				account: this.account,
				repository_selection: "selected",
				permissions: this.installationPermissions,
				suspended_at: this.installationActive ? null : isoNow(),
			});
		}
		if (installation[2] && method === "POST") {
			if (!this.installationActive) return json(403, { message: "This installation has been suspended" });
			const asked = asObject(body?.permissions) ?? {};
			const permissions: Record<string, PermissionLevel> = {};
			for (const [name, level] of Object.entries(asked)) {
				if (level !== "read" && level !== "write") return json(422, { message: `invalid level for ${name}` });
				const granted = this.installationPermissions[name];
				if (granted === undefined || RANK[granted] < RANK[level]) {
					return json(422, { message: `The permissions requested are not granted to this installation.` });
				}
				permissions[name] = level;
			}
			const askedIds = Array.isArray(body?.repository_ids) ? body.repository_ids : null;
			const ids = new Set<number>();
			for (const id of askedIds ?? []) {
				if (typeof id !== "number" || ![...this.repos.values()].some((r) => r.id === id)) {
					return json(422, { message: "There is at least one repository that does not exist or is not accessible" });
				}
				ids.add(id);
			}
			const token = `ghs_fake_${randomBytes(12).toString("hex")}`;
			const expiresAt = Date.now() + 3_600_000;
			this.tokens.set(token, { installationId: this.installationId, repositoryIds: ids, permissions, expiresAt });
			return json(201, {
				token,
				expires_at: new Date(expiresAt).toISOString(),
				permissions,
				repository_selection: ids.size > 0 ? "selected" : "all",
				...(ids.size > 0 ? { repositories: [...ids].map((id) => ({ id })) } : {}),
			});
		}
		return json(404, { message: "Not Found" });
	}

	/** The `/repos/{owner}/{repo}/**` endpoints. */
	private repoRoute(
		repo: FakeRepository,
		sub: string,
		url: URL,
		method: string,
		body: Record<string, unknown> | null,
		token: MintedToken,
	): Response {
		const need = (permission: string, level: PermissionLevel): Response | null =>
			this.allows(token, permission, level) ? null : this.notAccessible();

		// contents
		const contents = sub.match(/^\/contents\/(.+)$/);
		if (contents) {
			const path = decodeTail(contents[1] ?? "");
			if (method === "GET") return need("contents", "read") ?? this.getContents(repo, path, url.searchParams.get("ref"));
			if (method === "PUT") return need("contents", "write") ?? this.putContents(repo, path, body);
		}

		// refs
		const getRef = sub.match(/^\/git\/ref\/heads\/(.+)$/);
		if (getRef && method === "GET") {
			const denied = need("contents", "read");
			if (denied) return denied;
			const branch = decodeTail(getRef[1] ?? "");
			const sha = repo.branches.get(branch);
			return sha
				? json(200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } })
				: json(404, { message: "Not Found" });
		}
		if (sub === "/git/refs" && method === "POST") {
			const denied = need("contents", "write");
			if (denied) return denied;
			const ref = str(body, "ref") ?? "";
			const sha = str(body, "sha") ?? "";
			if (!ref.startsWith("refs/heads/")) return json(422, { message: "Reference name is invalid" });
			const branch = ref.slice("refs/heads/".length);
			if (repo.branches.has(branch)) return json(422, { message: "Reference already exists" });
			if (!repo.commits.has(sha)) return json(422, { message: "Object does not exist" });
			repo.branches.set(branch, sha);
			return json(201, { ref, object: { sha, type: "commit" } });
		}
		const patchRef = sub.match(/^\/git\/refs\/heads\/(.+)$/);
		if (patchRef && method === "PATCH") {
			const denied = need("contents", "write");
			if (denied) return denied;
			const branch = decodeTail(patchRef[1] ?? "");
			const current = repo.branches.get(branch);
			const sha = str(body, "sha") ?? "";
			if (!current) return json(422, { message: "Reference does not exist" });
			if (!repo.commits.has(sha)) return json(422, { message: "Object does not exist" });
			if (body?.force !== true && !this.isAncestor(repo, current, sha)) {
				return json(422, { message: "Update is not a fast forward" });
			}
			repo.branches.set(branch, sha);
			return json(200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
		}

		// branches
		const branch = sub.match(/^\/branches\/(.+)$/);
		if (branch && method === "GET") {
			const denied = need("metadata", "read");
			if (denied) return denied;
			const name = decodeTail(branch[1] ?? "");
			const sha = repo.branches.get(name);
			if (!sha) return json(404, { message: "Branch not found" });
			return json(200, { name, commit: { sha }, protected: repo.protectedBranches.has(name) });
		}

		// check runs
		if (sub === "/check-runs" && method === "POST") return need("checks", "write") ?? this.createCheckRun(repo, body);
		const checkRun = sub.match(/^\/check-runs\/(\d+)$/);
		if (checkRun && method === "PATCH") return need("checks", "write") ?? this.updateCheckRun(repo, Number(checkRun[1]), body);
		const commitChecks = sub.match(/^\/commits\/([^/]+)\/check-runs$/);
		if (commitChecks && method === "GET") {
			const denied = need("checks", "read");
			if (denied) return denied;
			const sha = decodeURIComponent(commitChecks[1] ?? "");
			const name = url.searchParams.get("check_name");
			const runs = repo.checkRuns.filter((r) => r.headSha === sha && (name === null || r.name === name)).reverse();
			const latest = url.searchParams.get("filter") === "all" ? runs : runs.filter((r, i) => runs.findIndex((o) => o.name === r.name) === i);
			return json(200, { total_count: latest.length, check_runs: latest.map((r) => this.checkRunJson(r)) });
		}

		// pull requests
		if (sub === "/pulls" && method === "GET") {
			const denied = need("pull_requests", "read");
			if (denied) return denied;
			const state = url.searchParams.get("state") ?? "open";
			const head = url.searchParams.get("head");
			const base = url.searchParams.get("base");
			const list = [...repo.pulls.values()].filter(
				(p) =>
					(state === "all" || p.state === state) &&
					(head === null || `${p.headRepo.owner}:${p.headRef}` === head) &&
					(base === null || p.baseRef === base),
			);
			return json(200, list.map((p) => this.pullJson(repo, p)));
		}
		if (sub === "/pulls" && method === "POST") {
			const denied = need("pull_requests", "write");
			if (denied) return denied;
			const head = str(body, "head") ?? "";
			const base = str(body, "base") ?? "";
			const headSha = repo.branches.get(head);
			const baseSha = repo.branches.get(base);
			if (!headSha || !baseSha) return json(422, { message: "Validation Failed" });
			if ([...repo.pulls.values()].some((p) => p.state === "open" && p.headRef === head && p.baseRef === base)) {
				return json(422, { message: `A pull request already exists for ${repo.owner}:${head}.` });
			}
			if (headSha === baseSha) return json(422, { message: `No commits between ${base} and ${head}` });
			const number = repo.nextNumber++;
			const pull: FakePullRequest = {
				number,
				title: str(body, "title") ?? "",
				body: str(body, "body") ?? "",
				state: "open",
				merged: false,
				mergedAt: null,
				mergeCommitSha: null,
				mergedBy: null,
				user: this.bot,
				headRef: head,
				headSha,
				headRepo: { id: repo.id, owner: repo.owner, name: repo.name },
				baseRef: base,
				forkPoint: this.mergeBase(repo, baseSha, headSha) ?? baseSha,
			};
			repo.pulls.set(number, pull);
			return json(201, this.pullJson(repo, pull));
		}
		const pullNumber = sub.match(/^\/pulls\/(\d+)$/);
		if (pullNumber) {
			const pull = repo.pulls.get(Number(pullNumber[1]));
			if (!pull) return json(404, { message: "Not Found" });
			if (method === "GET") return need("pull_requests", "read") ?? json(200, this.pullJson(repo, pull));
			if (method === "PATCH") {
				const denied = need("pull_requests", "write");
				if (denied) return denied;
				pull.title = str(body, "title") ?? pull.title;
				pull.body = str(body, "body") ?? pull.body;
				const state = str(body, "state");
				if (state === "closed" || state === "open") pull.state = state;
				return json(200, this.pullJson(repo, pull));
			}
		}

		// issue comments (a pull request is an issue)
		const issueComments = sub.match(/^\/issues\/(\d+)\/comments$/);
		if (issueComments) {
			const number = Number(issueComments[1]);
			if (!repo.pulls.has(number)) return json(404, { message: "Not Found" });
			if (method === "GET") {
				const denied = need("pull_requests", "read");
				if (denied) return denied;
				const perPage = Number(url.searchParams.get("per_page") ?? "30");
				const page = Number(url.searchParams.get("page") ?? "1");
				const all = repo.comments.filter((c) => c.issueNumber === number);
				return json(200, all.slice((page - 1) * perPage, page * perPage).map((c) => this.commentJson(c)));
			}
			if (method === "POST") {
				const denied = need("pull_requests", "write");
				if (denied) return denied;
				const comment: FakeComment = { id: this.id(), issueNumber: number, body: str(body, "body") ?? "", user: this.bot };
				repo.comments.push(comment);
				return json(201, this.commentJson(comment));
			}
		}
		const commentId = sub.match(/^\/issues\/comments\/(\d+)$/);
		if (commentId && method === "PATCH") {
			const denied = need("pull_requests", "write");
			if (denied) return denied;
			const comment = repo.comments.find((c) => c.id === Number(commentId[1]));
			if (!comment) return json(404, { message: "Not Found" });
			if (comment.user.login !== this.bot.login) return json(403, { message: "Resource not accessible by integration" });
			comment.body = str(body, "body") ?? comment.body;
			return json(200, this.commentJson(comment));
		}

		// deployments
		if (sub === "/deployments" && method === "GET") {
			const denied = need("deployments", "read");
			if (denied) return denied;
			const environment = url.searchParams.get("environment");
			const sha = url.searchParams.get("sha");
			const perPage = Number(url.searchParams.get("per_page") ?? "30");
			const list = repo.deployments
				.filter((d) => (environment === null || d.environment === environment) && (sha === null || d.sha === sha))
				.reverse()
				.slice(0, perPage);
			return json(200, list.map((d) => this.deploymentJson(d)));
		}
		if (sub === "/deployments" && method === "POST") {
			const denied = need("deployments", "write");
			if (denied) return denied;
			const ref = str(body, "ref") ?? "";
			const commit = this.resolve(repo, ref);
			if (!commit) return json(422, { message: `No ref found for: ${ref}` });
			const deployment: FakeDeployment = {
				id: this.id(),
				ref,
				sha: commit.sha,
				environment: str(body, "environment") ?? "production",
				description: str(body, "description") ?? "",
				payload: body?.payload ?? {},
				productionEnvironment: body?.production_environment === true,
				statuses: [],
			};
			repo.deployments.push(deployment);
			return json(201, this.deploymentJson(deployment));
		}
		const statuses = sub.match(/^\/deployments\/(\d+)\/statuses$/);
		if (statuses) {
			const deployment = repo.deployments.find((d) => d.id === Number(statuses[1]));
			if (!deployment) return json(404, { message: "Not Found" });
			if (method === "GET") {
				return need("deployments", "read") ?? json(200, [...deployment.statuses].reverse().map((s, i) => ({ id: i + 1, ...s })));
			}
			if (method === "POST") {
				const denied = need("deployments", "write");
				if (denied) return denied;
				const state = str(body, "state") ?? "";
				const allowed = ["error", "failure", "inactive", "in_progress", "queued", "pending", "success"];
				if (!allowed.includes(state)) return json(422, { message: "Validation Failed" });
				deployment.statuses.push({ state, description: str(body, "description") ?? "" });
				// `auto_inactive` defaults to true: a success marks the environment's earlier Deployments inactive.
				if (state === "success" && body?.auto_inactive !== false) {
					for (const other of repo.deployments) {
						if (other.id === deployment.id || other.environment !== deployment.environment) continue;
						const last = other.statuses.at(-1)?.state;
						if (last === "success") other.statuses.push({ state: "inactive", description: "" });
					}
				}
				return json(201, { id: deployment.statuses.length, state, description: str(body, "description") ?? "" });
			}
		}

		return json(404, { message: "Not Found" });
	}

	/** `GET contents/{path}?ref=`. */
	private getContents(repo: FakeRepository, path: string, ref: string | null): Response {
		const commit = this.resolve(repo, ref ?? repo.defaultBranch);
		if (!commit) return json(404, { message: "No commit found for the ref" });
		const blob = commit.tree.get(path);
		if (blob === undefined) {
			// A path that is a directory answers a listing, which the loop reads as "not a file".
			const prefix = `${path}/`;
			if ([...commit.tree.keys()].some((p) => p.startsWith(prefix))) return json(200, []);
			return json(404, { message: "Not Found" });
		}
		const content = repo.blobs.get(blob) ?? "";
		return json(200, {
			type: "file",
			path,
			name: path.split("/").at(-1) ?? path,
			sha: blob,
			size: Buffer.byteLength(content, "utf8"),
			encoding: "base64",
			content: wrappedBase64(content),
		});
	}

	/** `PUT contents/{path}`: commits one file to a branch, with GitHub's blob precondition. */
	private putContents(repo: FakeRepository, path: string, body: Record<string, unknown> | null): Response {
		const branch = str(body, "branch") ?? repo.defaultBranch;
		const parent = repo.branches.get(branch);
		if (!parent) return json(404, { message: "Branch not found" });
		const encoded = str(body, "content");
		if (encoded === null) return json(422, { message: "content is missing" });
		const existing = repo.commits.get(parent)?.tree.get(path);
		const given = str(body, "sha");
		if (existing !== undefined && given === null) return json(422, { message: '"sha" wasn\'t supplied.' });
		if (existing !== undefined && given !== existing) return json(409, { message: `${path} does not match ${given}` });
		const content = Buffer.from(encoded, "base64").toString("utf8");
		const sha = this.writeCommit(repo, parent, { [path]: content }, str(body, "message") ?? "Update");
		repo.branches.set(branch, sha);
		return json(existing === undefined ? 201 : 200, { content: { path, sha: gitBlobSha(content) }, commit: { sha } });
	}

	/** `POST check-runs`. */
	private createCheckRun(repo: FakeRepository, body: Record<string, unknown> | null): Response {
		const headSha = str(body, "head_sha") ?? "";
		const name = str(body, "name") ?? "";
		if (!repo.commits.has(headSha) || name === "") return json(422, { message: "Validation Failed" });
		const output = asObject(body?.output);
		const run: FakeCheckRun = {
			id: this.id(),
			name,
			headSha,
			status: "queued",
			conclusion: null,
			title: str(output, "title") ?? "",
			summary: str(output, "summary") ?? "",
			externalId: str(body, "external_id"),
			detailsUrl: str(body, "details_url"),
			history: [],
		};
		const invalid = this.applyCheckBody(run, body);
		if (invalid) return invalid;
		repo.checkRuns.push(run);
		return json(201, this.checkRunJson(run));
	}

	/** `PATCH check-runs/{id}`. */
	private updateCheckRun(repo: FakeRepository, id: number, body: Record<string, unknown> | null): Response {
		const run = repo.checkRuns.find((r) => r.id === id);
		if (!run) return json(404, { message: "Not Found" });
		const invalid = this.applyCheckBody(run, body);
		return invalid ?? json(200, this.checkRunJson(run));
	}

	/** Applies a check-run body; a `completed` status without a conclusion is GitHub's 422. */
	private applyCheckBody(run: FakeCheckRun, body: Record<string, unknown> | null): Response | null {
		const status = str(body, "status");
		const conclusion = str(body, "conclusion");
		if (status === "completed" && conclusion === null) return json(422, { message: "conclusion is required" });
		if (status === "queued" || status === "in_progress" || status === "completed") run.status = status;
		if (conclusion !== null) {
			run.conclusion = conclusion;
			run.status = "completed";
		}
		const output = asObject(body?.output);
		if (output) {
			run.title = str(output, "title") ?? run.title;
			run.summary = str(output, "summary") ?? run.summary;
		}
		run.externalId = str(body, "external_id") ?? run.externalId;
		run.detailsUrl = str(body, "details_url") ?? run.detailsUrl;
		run.history.push(body ?? {});
		return null;
	}

	/** True when `ancestor` is reachable from `sha` through parents. */
	private isAncestor(repo: FakeRepository, ancestor: string, sha: string): boolean {
		const seen = new Set<string>();
		const stack = [sha];
		while (stack.length > 0) {
			const next = stack.pop() ?? "";
			if (next === ancestor) return true;
			if (seen.has(next)) continue;
			seen.add(next);
			stack.push(...(repo.commits.get(next)?.parents ?? []));
		}
		return false;
	}

	/** The newest commit both `a` and `b` reach, or null. */
	private mergeBase(repo: FakeRepository, a: string, b: string): string | null {
		const stack = [b];
		const seen = new Set<string>();
		while (stack.length > 0) {
			const next = stack.shift() ?? "";
			if (seen.has(next)) continue;
			seen.add(next);
			if (this.isAncestor(repo, next, a)) return next;
			stack.push(...(repo.commits.get(next)?.parents ?? []));
		}
		return null;
	}

	/** A check run as the API returns it. */
	private checkRunJson(run: FakeCheckRun): Record<string, unknown> {
		return {
			id: run.id,
			name: run.name,
			head_sha: run.headSha,
			status: run.status,
			conclusion: run.conclusion,
			external_id: run.externalId,
			details_url: run.detailsUrl,
			output: { title: run.title, summary: run.summary },
		};
	}

	/** A pull request as the API returns it. */
	pullJson(repo: FakeRepository, pull: FakePullRequest): Record<string, unknown> {
		const repoJson = (r: { id: number; owner: string; name: string }) => ({
			id: r.id,
			name: r.name,
			full_name: `${r.owner}/${r.name}`,
			owner: { login: r.owner },
		});
		return {
			number: pull.number,
			html_url: `https://github.com/${repo.fullName}/pull/${pull.number}`,
			title: pull.title,
			body: pull.body,
			state: pull.state,
			merged: pull.merged,
			merged_at: pull.mergedAt,
			merge_commit_sha: pull.mergeCommitSha,
			user: pull.user,
			merged_by: pull.mergedBy,
			head: { ref: pull.headRef, sha: pull.headSha, label: `${pull.headRepo.owner}:${pull.headRef}`, repo: repoJson(pull.headRepo) },
			base: {
				ref: pull.baseRef,
				sha: repo.branches.get(pull.baseRef) ?? pull.forkPoint,
				label: `${repo.owner}:${pull.baseRef}`,
				repo: repoJson(repo),
			},
		};
	}

	/** A comment as the API returns it. */
	private commentJson(comment: FakeComment): Record<string, unknown> {
		return { id: comment.id, body: comment.body, user: comment.user };
	}

	/** A Deployment as the API returns it. */
	private deploymentJson(d: FakeDeployment): Record<string, unknown> {
		return {
			id: d.id,
			sha: d.sha,
			ref: d.ref,
			environment: d.environment,
			description: d.description,
			payload: d.payload,
			production_environment: d.productionEnvironment,
		};
	}
}
