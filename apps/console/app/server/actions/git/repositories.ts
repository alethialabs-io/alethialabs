"use server";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only


import { getOwner } from "@/lib/auth/owner";
import { getGitlabBaseUrl } from "@/lib/config/auth";
import { getLinkedProviders, getValidProviderToken } from "../identities";
import {
	BitbucketRepo,
	FetchRepositoriesResult,
	GitHubRepo,
	GitLabRepo,
	Repository,
} from "./types";
import { log } from "@/lib/observability/log";
import { currentActor } from "@/lib/authz/guard";
import { loadAppCredentials, loadAppCredentialsFor } from "@/lib/git/github-app/credentials";
import {
	deriveGitHubAppState,
	readActiveInstallationRepos,
	readLiveInstallations,
} from "@/lib/git/github-app/connector-state";
import { readPendingInstallRequest } from "@/lib/git/github-app/install-requests";
import type { GitHubPickerState } from "./types";

/**
 * GitHub's repositories as the org's Alethia GitHub App sees them (GIT-G3, D7), or null when this
 * console has no App and the org no installation — the caller then lists through the person's OAuth
 * link as before. Not exported: in a "use server" file every export is a callable action.
 */
async function githubRepositoriesFromApp(): Promise<FetchRepositoriesResult | null> {
	const actor = await currentActor();
	const [installations, pendingRequest, appConfigured] = await Promise.all([
		readLiveInstallations(actor),
		readPendingInstallRequest(actor, { loadApp: loadAppCredentialsFor }),
		loadAppCredentials().then(
			(app) => app !== null,
			() => false,
		),
	]);
	const state = deriveGitHubAppState({
		appConfigured,
		installations,
		pendingRequest,
		viewerUserId: actor.userId,
		oauthRepoFallback: false,
	});
	if (state.kind === "not_configured") return null;
	const picker = (kind: GitHubPickerState["kind"], accountLogin: string | null = null, manageUrl: string | null = null) => ({
		kind,
		accountLogin,
		manageUrl,
	});
	if (state.kind === "not_installed") return { repositories: [], githubApp: picker("not_installed") };
	if (state.kind === "pending_owner") {
		return { repositories: [], githubApp: picker("pending_owner", state.request.accountLogin) };
	}
	const active = state.installations.find((i) => i.status === "active");
	if (!active) {
		const suspended = state.installations[0];
		return {
			repositories: [],
			githubApp: picker("suspended", suspended?.accountLogin ?? null, suspended?.manageUrl ?? null),
		};
	}
	const rows = await readActiveInstallationRepos(actor);
	const repositories: Repository[] = rows.map((r) => ({
		id: r.provider_repo_id,
		name: r.full_name.slice(r.full_name.indexOf("/") + 1),
		full_name: r.full_name,
		url: `https://github.com/${r.full_name}`,
		private: r.private,
		default_branch: r.default_branch,
		provider: "github",
	}));
	return {
		repositories,
		githubApp: picker(repositories.length > 0 ? "installed" : "no_access", active.accountLogin, active.manageUrl),
	};
}

export async function fetchAllRepositories(): Promise<{
	repositories: Repository[];
	error?: string;
}> {
	try {
		// Git providers the user has linked (Better Auth accounts).
		const providers = await getLinkedProviders();
		if (providers.length === 0) {
			return { repositories: [] };
		}

		const allRepos: Repository[] = [];

		await Promise.all(
			providers.map(async (provider) => {
				try {
					if (provider === "github") {
						const fromApp = await githubRepositoriesFromApp();
						if (fromApp) {
							allRepos.push(...fromApp.repositories);
							return;
						}
					}
					const token = await getValidProviderToken(provider);
					if (!token) return;

					if (provider === "github") {
						const res = await fetch(
							"https://api.github.com/user/repos?per_page=100&sort=updated",
							{
								headers: {
									Authorization: `Bearer ${token}`,
									Accept: "application/vnd.github.v3+json",
								},
							},
						);
						if (res.ok) {
							const repos = await res.json();
							allRepos.push(
								...repos.map((repo: GitHubRepo) => ({
									id: repo.id.toString(),
									name: repo.name,
									full_name: repo.full_name,
									url: repo.html_url,
									private: repo.private,
									default_branch: repo.default_branch,
									provider: "github" as const,
								})),
							);
						}
					} else if (provider === "gitlab") {
						const res = await fetch(
							`${getGitlabBaseUrl()}/api/v4/projects?membership=true&per_page=100&order_by=updated_at`,
							{
								headers: {
									Authorization: `Bearer ${token}`,
								},
							},
						);
						if (res.ok) {
							const repos = await res.json();
							allRepos.push(
								...repos.map((repo: GitLabRepo) => ({
									id: repo.id.toString(),
									name: repo.name,
									full_name: repo.path_with_namespace,
									url: repo.web_url,
									private: repo.visibility !== "public",
									default_branch:
										repo.default_branch || "main",
									provider: "gitlab" as const,
								})),
							);
						}
					} else if (provider === "bitbucket") {
						const res = await fetch(
							"https://api.bitbucket.org/2.0/repositories?role=member&pagelen=100",
							{
								headers: {
									Authorization: `Bearer ${token}`,
									Accept: "application/json",
								},
							},
						);
						if (res.ok) {
							const data = await res.json();
							allRepos.push(
								...(data.values || []).map(
									(repo: BitbucketRepo) => ({
										id: repo.uuid,
										name: repo.name,
										full_name: repo.full_name,
										url: repo.links.html.href,
										private: repo.is_private,
										default_branch:
											repo.mainbranch?.name || "main",
										provider: "bitbucket" as const,
									}),
								),
							);
						}
					}
				} catch (err) {
					log.error(`Error fetching ${provider} repos`, { err, provider });
				}
			}),
		);

		return { repositories: allRepos };
	} catch (error) {
		log.error("Error fetching all repositories", { err: error });
		return { repositories: [], error: "Failed to fetch repositories" };
	}
}

export async function createRepository(
	provider: "github" | "gitlab" | "bitbucket",
	data: { name: string; workspace?: string; projectKey?: string },
): Promise<{ repository?: Repository; error?: string }> {
	try {
		const userId = await getOwner();
		if (!userId) {
			return { error: "Unauthorized" };
		}

		const token = await getValidProviderToken(provider);
		if (!token) {
			return {
				error: `No ${provider} token found. Please link your ${provider} account.`,
			};
		}

		let newRepo;
		let repository: Repository;

		if (provider === "github") {
			if (!data.name) return { error: "Repository name is required." };

			const res = await fetch("https://api.github.com/user/repos", {
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "application/vnd.github.v3+json",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ name: data.name, private: false }),
			});
			if (!res.ok) {
				const errorData = await res.json();
				return {
					error: `Failed to create GitHub repository: ${errorData.message}`,
				};
			}
			newRepo = await res.json();
			repository = {
				id: newRepo.id.toString(),
				name: newRepo.name,
				full_name: newRepo.full_name,
				url: newRepo.html_url,
				private: newRepo.private,
				default_branch: newRepo.default_branch,
				provider: "github" as const,
			};
		} else if (provider === "gitlab") {
			if (!data.name) return { error: "Repository name is required." };

			const res = await fetch(
				`${getGitlabBaseUrl()}/api/v4/projects`,
				{
					method: "POST",
					headers: {
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						name: data.name,
						visibility: "public",
					}),
				},
			);
			if (!res.ok) {
				const errorData = await res.json();
				return {
					error: `Failed to create GitLab repository: ${errorData.message?.name?.[0] || errorData.message}`,
				};
			}
			newRepo = await res.json();
			repository = {
				id: newRepo.id.toString(),
				name: newRepo.name,
				full_name: newRepo.path_with_namespace,
				url: newRepo.web_url,
				private: newRepo.visibility !== "public",
				default_branch: newRepo.default_branch || "main",
				provider: "gitlab" as const,
			};
		} else if (provider === "bitbucket") {
			if (!data.name || !data.workspace || !data.projectKey) {
				return {
					error: "Repository name, workspace, and project key are required.",
				};
			}

			const res = await fetch(
				`https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(data.workspace)}/${encodeURIComponent(data.name)}`,
				{
					method: "POST",
					headers: {
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						scm: "git",
						project: { key: data.projectKey },
						is_private: false,
					}),
				},
			);
			if (!res.ok) {
				const errorData = await res.json();
				// Bitbucket errors come both nested ({error:{message}}) and flat
				// ({message} / {error_description}); guard so a flat body doesn't throw
				// (which would swallow the real message into the generic catch).
				const detail =
					errorData?.error?.message ??
					errorData?.message ??
					errorData?.error_description ??
					res.statusText;
				return {
					error: `Failed to create Bitbucket repository: ${detail}`,
				};
			}
			newRepo = await res.json();
			repository = {
				id: newRepo.uuid,
				name: newRepo.name,
				full_name: newRepo.full_name,
				url: newRepo.links.html.href,
				private: newRepo.is_private,
				default_branch: newRepo.mainbranch?.name || "main",
				provider: "bitbucket" as const,
			};
		} else {
			return { error: "Unsupported provider" };
		}

		return { repository };
	} catch (error) {
		log.error("Error creating repository for provider", { err: error, provider });
		return { error: "Failed to create repository" };
	}
}


export async function fetchRepositoriesByProvider(
	provider: "github" | "gitlab" | "bitbucket",
): Promise<FetchRepositoriesResult> {
	try {
		// GitHub repositories come from the org's App installation (D7); the person's OAuth link is
		// read only on an instance with no App, where nothing else can list them.
		if (provider === "github") {
			const fromApp = await githubRepositoriesFromApp();
			if (fromApp) return fromApp;
		}
		const token = await getValidProviderToken(provider);
		if (!token) {
			return {
				repositories: [],
				error: `No token found for ${provider}`,
				authErrorCode: "missing_token",
				authProvider: provider,
			};
		}

		const allRepos: Repository[] = [];

		if (provider === "github") {
			const res = await fetch(
				"https://api.github.com/user/repos?per_page=100&sort=updated",
				{
					headers: {
						Authorization: `Bearer ${token}`,
						Accept: "application/vnd.github.v3+json",
					},
				},
			);
			if (res.ok) {
				const repos = await res.json();
				allRepos.push(
					...repos.map((repo: GitHubRepo) => ({
						id: repo.id.toString(),
						name: repo.name,
						full_name: repo.full_name,
						url: repo.html_url,
						private: repo.private,
						default_branch: repo.default_branch,
						provider: "github" as const,
					})),
				);
			} else {
				return {
					repositories: [],
					error: `Failed to fetch GitHub repos: ${await res.text()}`,
					authErrorCode: res.status === 401 ? "unauthorized" : undefined,
					authProvider: res.status === 401 ? provider : undefined,
				};
			}
		} else if (provider === "gitlab") {
			const res = await fetch(
				`${getGitlabBaseUrl()}/api/v4/projects?membership=true&per_page=100&order_by=updated_at`,
				{
					headers: {
						Authorization: `Bearer ${token}`,
					},
				},
			);
			if (res.ok) {
				const repos = await res.json();
				allRepos.push(
					...repos.map((repo: GitLabRepo) => ({
						id: repo.id.toString(),
						name: repo.name,
						full_name: repo.path_with_namespace,
						url: repo.web_url,
						private: repo.visibility !== "public",
						default_branch: repo.default_branch || "main",
						provider: "gitlab" as const,
					})),
				);
			} else {
				return {
					repositories: [],
					error: `Failed to fetch GitLab repos: ${await res.text()}`,
					authErrorCode: res.status === 401 ? "unauthorized" : undefined,
					authProvider: res.status === 401 ? provider : undefined,
				};
			}
		} else if (provider === "bitbucket") {
			const res = await fetch(
				"https://api.bitbucket.org/2.0/repositories?role=member&pagelen=100",
				{
					headers: {
						Authorization: `Bearer ${token}`,
						Accept: "application/json",
					},
				},
			);
			if (res.ok) {
				const data = await res.json();
				allRepos.push(
					...(data.values || []).map((repo: BitbucketRepo) => ({
						id: repo.uuid,
						name: repo.name,
						full_name: repo.full_name,
						url: repo.links.html.href,
						private: repo.is_private,
						default_branch: repo.mainbranch?.name || "main",
						provider: "bitbucket" as const,
					})),
				);
			} else {
				const errorBody = await res.text();
				const isExpired =
					res.status === 401 &&
					errorBody.includes("OAuth2 access token expired");
				return {
					repositories: [],
					error: `Failed to fetch Bitbucket repos: ${errorBody}`,
					authErrorCode: isExpired
						? "token_expired"
						: res.status === 401
							? "unauthorized"
							: undefined,
					authProvider: res.status === 401 ? provider : undefined,
				};
			}
		}

		return { repositories: allRepos };
	} catch (error) {
		log.error("Error fetching repositories for provider", { err: error, provider });
		return {
			repositories: [],
			error:
				error instanceof Error
					? error.message
					: "Failed to fetch repositories",
		};
	}
}
