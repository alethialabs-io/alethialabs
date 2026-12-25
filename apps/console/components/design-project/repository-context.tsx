"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only


import { getLinkedProviders } from "@/app/server/actions/identities";
import { fetchRepositoriesByProvider } from "@/app/server/actions/git/repositories";
import type { FetchRepositoriesResult, Repository } from "@/app/server/actions/git/types";
import type { GitProvider as PublicGitProvider } from "@/lib/db/schema";
import { useInvalidationWatchAtLocation } from "@/lib/query/invalidation-watch";
import { GIT_REPOSITORIES_WAKE_KEY } from "@/lib/query/topics";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
	type ReactNode,
} from "react";

/** Why a provider's repositories could not be listed: the failed answer, kept for the picker to show. */
export type RepositoryListFailure = Pick<FetchRepositoriesResult, "error" | "authErrorCode" | "authProvider">;

interface RepositoryContextValue {
	linkedProviders: PublicGitProvider[];
	reposByProvider: Record<string, Repository[]>;
	/**
	 * A provider whose listing failed, with the reason. Without it a failure read exactly like an
	 * empty account: the picker showed "No repositories found for this account" while Bitbucket was
	 * refusing the request.
	 */
	failuresByProvider: Record<string, RepositoryListFailure>;
	loadingProviders: boolean;
	loadingRepos: boolean;
	fetchRepos: (provider: PublicGitProvider) => Promise<void>;
}

const RepositoryContext = createContext<RepositoryContextValue | null>(null);

export function useRepositoryContext() {
	return useContext(RepositoryContext);
}

/** `record` without `key`. */
function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
	return Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
}

export function RepositoryProvider({ children }: { children: ReactNode }) {
	const [linkedProviders, setLinkedProviders] = useState<PublicGitProvider[]>(
		[],
	);
	const [reposByProvider, setReposByProvider] = useState<
		Record<string, Repository[]>
	>({});
	const [failuresByProvider, setFailuresByProvider] = useState<
		Record<string, RepositoryListFailure>
	>({});
	const [loadingProviders, setLoadingProviders] = useState(true);
	const [loadingRepos, setLoadingRepos] = useState(false);
	const fetchedRef = useRef(new Set<string>());

	// Declared before the mount effect that calls it: the effect body runs after
	// render so the old ordering happened to work, but referencing the binding
	// above its declaration is a TDZ hazard (react-hooks/immutability).
	const fetchReposInternal = useCallback(
		async (provider: PublicGitProvider) => {
			if (fetchedRef.current.has(provider)) return;
			fetchedRef.current.add(provider);

			setLoadingRepos(true);
			try {
				const data = await fetchRepositoriesByProvider(provider);
				if (!data.error) {
					setFailuresByProvider((prev) => withoutKey(prev, provider));
					setReposByProvider((prev) => ({
						...prev,
						[provider]: data.repositories || [],
					}));
				} else {
					const { error, authErrorCode, authProvider } = data;
					setFailuresByProvider((prev) => ({
						...prev,
						[provider]: { error, authErrorCode, authProvider },
					}));
				}
			} catch (err: unknown) {
				setFailuresByProvider((prev) => ({
					...prev,
					[provider]: { error: err instanceof Error ? err.message : undefined },
				}));
			} finally {
				setLoadingRepos(false);
			}
		},
		[],
	);

	useEffect(() => {
		getLinkedProviders().then((providers) => {
			setLinkedProviders(providers);
			setLoadingProviders(false);

			if (providers.length > 0) {
				fetchReposInternal(providers[0]);
			}
		});
	}, [fetchReposInternal]);

	/**
	 * The org's GitHub App installation changed (a `connectors` hint, #8688): re-reads the providers —
	 * GitHub is offered while the org has a live installation — and GitHub's repositories when they
	 * were read or GitHub is now the first provider. Every other provider's cached list stays.
	 */
	const onInstallationChange = (): void => {
		getLinkedProviders()
			.then((providers) => {
				setLinkedProviders(providers);
				const hadGitHub = fetchedRef.current.has("github");
				fetchedRef.current.delete("github");
				if (!providers.includes("github")) {
					setReposByProvider((prev) => Object.fromEntries(Object.entries(prev).filter(([p]) => p !== "github")));
					return;
				}
				if (hadGitHub || providers[0] === "github") return fetchReposInternal("github");
			})
			.catch(() => {
				// Silent — the lists on screen stay, as on a failed first read.
			});
	};
	useInvalidationWatchAtLocation(GIT_REPOSITORIES_WAKE_KEY, onInstallationChange, !loadingProviders);

	const fetchRepos = useCallback(
		async (provider: PublicGitProvider) => {
			await fetchReposInternal(provider);
		},
		[fetchReposInternal],
	);

	return (
		<RepositoryContext.Provider
			value={{
				linkedProviders,
				reposByProvider,
				failuresByProvider,
				loadingProviders,
				loadingRepos,
				fetchRepos,
			}}
		>
			{children}
		</RepositoryContext.Provider>
	);
}
