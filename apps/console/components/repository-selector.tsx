"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { coerceEnum } from "@/lib/coerce";
import {
  LINK_ERROR_PARAM,
  gitLinkFailureMessage,
  linkCallbackFailureMessage,
  linkErrorCallbackURL,
} from "@/components/connectors/connectors-link-error";
import { GitProviderIcon } from "@/components/connectors/git-provider-icon";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@repo/ui/command";
import { useCommandSearch } from "@repo/ui/command-search";
import { Input } from "@repo/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@repo/ui/popover";
import { Skeleton } from "@repo/ui/skeleton";
import { INLINE_PX, INLINE_STROKE, MarkGlyph } from "@repo/ui/spinner";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@repo/ui/select";
import { authClient } from "@/lib/auth/client";
import { cn } from "@repo/ui/utils";
import type { GitProvider as PublicGitProvider } from "@/lib/db/schema";
import type { GitProviderAvailability } from "@/lib/connectors/git-providers";

import { fetchRepositoriesByProvider } from "@/app/server/actions/git/repositories";
import type {
  FetchRepositoriesResult,
  GitHubPickerState,
  Repository,
} from "@/app/server/actions/git/types";
import { githubAppInstallHref } from "@/components/connectors/connectors-query";
import {
  GITHUB_APP_PARAM,
  githubAppNotice,
  parseGitHubAppReturn,
} from "@/components/connectors/github-app-notice";
import { getLinkedProviders } from "@/app/server/actions/identities";
import { useRepositoryContext } from "@/components/design-project/repository-context";
import { useInvalidationWatchAtLocation } from "@/lib/query/invalidation-watch";
import { GIT_REPOSITORIES_WAKE_KEY } from "@/lib/query/topics";
import { resolveGitProvider } from "@/lib/git/provider-host";
import { zodResolver } from "@hookform/resolvers/zod";
import { AlertCircle, ExternalLink, PencilLine, Plus, RefreshCw } from "lucide-react";
import { useTranslations } from "next-intl";
import { useForm } from "react-hook-form";
import { notify } from "@repo/ui/notify";
import { useEffect, useEffectEvent, useState } from "react";
import { z } from "zod";

interface RepositorySelectorProps {
  value: string | undefined;
  onChange: (value: string) => void;
  label: string;
  placeholder?: string;
  required?: boolean;
  variant?: "default" | "settings";
  onRepositorySelect?: (repository: Repository) => void;
  /**
   * Which providers this instance can link, from `computePlatformConfigured()` on the server page.
   * An unconfigured provider's Link button renders disabled with the reason "Not enabled on this
   * instance" (via `DisabledReason`: tooltip on hover and focus, and its `aria-describedby`).
   * Omitted: every provider is offered, as before.
   */
  providerAvailability?: GitProviderAvailability;
  /**
   * The caller's linked git providers, already read on the server (the `/~/new` route prefetches
   * `projects.linkedGitProviders`). Given, the selector's FIRST render is already the right branch —
   * the provider + repository row, or the "No Git accounts linked" panel — and it never fetches the
   * list itself. Omitted, it reads the list on mount and shows its loading row until then.
   *
   * Read once, at mount, like `value`'s initial provider: a later change of this prop is not
   * followed, so an array rebuilt on every parent render cannot re-trigger the load.
   */
  linkedProviders?: PublicGitProvider[];
  /**
   * The configured GitLab base URL (`getGitlabBaseUrl()` on the server page), so a saved repo on a
   * self-hosted GitLab opens the selector on GitLab. Omitted, GitLab is taken to be gitlab.com. It
   * only decides which provider the selector OPENS on; no token is chosen from it.
   */
  gitlabBaseUrl?: string;
  /**
   * Adds a repository typed into the manual-entry field. Given, the field gets an Add button and
   * Enter adds too; the URL is checked (a full https:// URL) before this is called, and the field is
   * cleared after. Omitted, the manual field is a plain value field that reports each keystroke
   * through `onChange`, for callers whose own form saves the value.
   */
  onManualAdd?: (url: string) => void;
}

/** The selector's catalogue namespace, as a translator. */
type SelectorT = ReturnType<typeof useTranslations<"connectors.repositorySelector">>;

/** The order the Link buttons are offered in. */
const LINK_ORDER = [
  "github",
  "gitlab",
  "bitbucket",
] as const satisfies readonly PublicGitProvider[];

const PROVIDER_LABEL: Record<PublicGitProvider, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
};

/**
 * The provider to offer a reconnect for, when a failed listing says the link itself is the problem
 * (expired, refused, or no token); null otherwise.
 */
function recoveryProviderOf(
  failure: Pick<FetchRepositoriesResult, "authErrorCode" | "authProvider">,
): PublicGitProvider | null {
  const { authErrorCode, authProvider } = failure;
  if (!authErrorCode || !authProvider) return null;
  return authErrorCode === "token_expired" ||
    authErrorCode === "unauthorized" ||
    authErrorCode === "missing_token"
    ? authProvider
    : null;
}

/**
 * Where a provider link returns to: the page the user linked FROM. Absolute, because Better Auth
 * checks a relative callbackURL against a pattern that rejects the `~` in org routes (see
 * connectors-page.tsx), while an absolute one is matched by its trusted origin.
 */
function linkCallbackUrl(): string {
  const { origin, pathname, search } = window.location;
  return `${origin}${pathname}${search}`;
}

/**
 * Where a GitHub App install started from this selector returns to: the create flow when the
 * selector is on it (`/<org>/~/new`), else the org's Connectors board. Those are the only two shapes
 * the install route keeps (`parseInstallReturnTo`); the org is the address's first segment.
 */
function installReturnPath(): string {
  const [, org = "", tilde, page] = window.location.pathname.split("/");
  return tilde === "~" && page === "new" ? `/${org}/~/new` : `/${org}/~/connectors`;
}

/** Starts the org's GitHub App install (GIT-G3, D7): GitHub repositories come from the App. */
function startGitHubAppInstall(): void {
  window.location.assign(githubAppInstallHref(installReturnPath()));
}

/** The one toast id every selector on a page shares, so the install return is said once. */
const GITHUB_APP_RETURN_TOAST = "github-app-return";

/**
 * Says how a GitHub App install that started from this selector ended (`?github_app=` on the create
 * flow), once, and removes the param from the address. Several selectors can be mounted on one page,
 * so the toast carries one id and the second call replaces the first. The address is rewritten with
 * the History API rather than the router, so the selector needs no Next.js router to render.
 */
function sayGitHubAppReturn(): void {
  const url = new URL(window.location.href);
  const raw = url.searchParams.get(GITHUB_APP_PARAM);
  if (raw === null) return;
  url.searchParams.delete(GITHUB_APP_PARAM);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  const outcome = parseGitHubAppReturn(raw);
  if (!outcome) return;
  const org = window.location.pathname.split("/")[1] ?? "";
  const notice = githubAppNotice(outcome, { orgName: org });
  // The install happened in GitHub, so its result is elsewhere (SPEC §2 row 3); a failure is a
  // problem that stays, with Retry when starting the install again is safe.
  if (notice.tone === "error") {
    notify.problem(notice.sentence, {
      subject: GITHUB_APP_RETURN_TOAST,
      ...(notice.retry ? { retry: startGitHubAppInstall } : {}),
    });
  } else notify.done(notice.sentence, { subject: GITHUB_APP_RETURN_TOAST });
}

/** The one toast id every selector on a page shares, so a failed link's return is said once. */
const LINK_RETURN_TOAST = "git-link-return";

/**
 * Says why a provider link started from this selector failed, once, when the OAuth round trip
 * returned here through the link's `errorCallbackURL` (`?link_error=<provider>&error=<code>`), and
 * removes those params from the address so a refresh does not say it again. The sentence is the
 * one the connectors board shows for the same failure. Before this, a failed link left the picker
 * for Better Auth's own error page and the person never came back to the form they were filling.
 */
function sayLinkReturn(): void {
  const url = new URL(window.location.href);
  const message = linkCallbackFailureMessage(url.searchParams);
  if (message === null) return;
  console.error("git link callback failed:", url.searchParams.get("error") ?? "no code");
  url.searchParams.delete(LINK_ERROR_PARAM);
  url.searchParams.delete("error");
  url.searchParams.delete("error_description");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  notify.problem(message, { subject: LINK_RETURN_TOAST });
}

/**
 * The words the repository row shows in place of the repository list when GitHub cannot list any
 * through the App yet, and the one action it offers there. Null when the list itself is the answer.
 */
function githubAppPrompt(
  t: SelectorT,
  state: GitHubPickerState | null,
): { text: string; action: { label: string; href: string | null } | null } | null {
  if (!state) return null;
  switch (state.kind) {
    case "not_installed":
      return {
        text: t("github.notInstalled"),
        action: { label: t("github.install"), href: null },
      };
    case "pending_owner":
      return {
        text: state.accountLogin
          ? t("github.pendingOwner", { account: state.accountLogin })
          : t("github.pendingAnyOwner"),
        action: null,
      };
    case "suspended":
      return {
        text: state.accountLogin
          ? t("github.suspendedFor", { account: state.accountLogin })
          : t("github.suspended"),
        action: state.manageUrl ? { label: t("github.open"), href: state.manageUrl } : null,
      };
    case "installed":
    case "no_access":
      return null;
  }
}

const GIT_PROVIDERS = [
  "github",
  "bitbucket",
  "gitlab",
] as const satisfies readonly PublicGitProvider[];

/**
 * The provider the selector opens on: the one a saved repo URL names when that provider is linked,
 * else the first linked one; null when none is linked. The saved URL's provider is the shared
 * exact-host resolver's answer (`resolveGitProvider`); a URL it refuses (an `owner/repo` slug, an
 * unknown host) names none.
 */
function initialProviderFor(
  providers: PublicGitProvider[],
  savedUrl: string | undefined,
  gitlabBaseUrl: string,
): PublicGitProvider | null {
  const resolved = savedUrl ? resolveGitProvider(savedUrl, { gitlabBaseUrl }) : null;
  const detected = resolved?.ok ? resolved.provider : null;
  if (detected && providers.includes(detected)) return detected;
  return providers[0] ?? null;
}

/**
 * The selector's settled layout in loading form, for a skeleton drawn before the page's data
 * arrives (RUBRIC B2). The selector has two layouts with no shared geometry. One is the
 * "No Git accounts linked" panel, about 178px tall with its three Link buttons and the manual-entry
 * link. The other is the 40px provider and repository row. So the caller says which one it expects:
 * `linked: false` draws the panel, and anything else draws the row. The classes are the ones the
 * two branches below use. Change them together.
 */
export function RepositorySelectorSkeleton({
  linked,
  variant = "default",
}: {
  /** Whether the viewer has a git account linked. `undefined` (not known) draws the row. */
  linked: boolean | undefined;
  variant?: "default" | "settings";
}) {
  if (linked === false) {
    return (
      <div
        data-slot="git-accounts-skeleton"
        className={cn(
          "space-y-3 border p-4",
          variant === "settings"
            ? "rounded-sm border-dashed border-border-strong bg-surface-sunken"
            : "rounded-lg bg-muted/30",
        )}
      >
        <div className="flex h-[1lh] items-center gap-2 text-sm">
          <Skeleton className="size-4" />
          <Skeleton className="h-3.5 w-36" />
        </div>
        <div className="flex h-[1lh] items-center text-sm">
          <Skeleton className="h-3 w-full max-w-md" />
        </div>
        <div className="flex flex-wrap gap-2">
          {LINK_ORDER.map((p) => (
            <Skeleton key={p} className="h-8 w-28" />
          ))}
          <div className="mt-2 w-full">
            <Skeleton className="h-8 w-52" />
          </div>
        </div>
      </div>
    );
  }
  return (
    <div data-slot="repository-row-skeleton" className="flex items-center gap-1.5">
      <Skeleton
        className={cn(
          "min-w-0 flex-1",
          variant === "settings" ? "h-10 rounded-sm" : "h-[38px]",
        )}
      />
      <Skeleton className="size-9 shrink-0" />
      <Skeleton className="size-9 shrink-0" />
    </div>
  );
}

/** A repository's search text: its `owner/name`, for the shared ranker. */
const repoSearchText = (repo: { full_name: string }): string => repo.full_name;

export function RepositorySelector({
  value,
  onChange,
  label,
  placeholder,
  required,
  variant = "default",
  onRepositorySelect,
  providerAvailability,
  linkedProviders: seededProviders,
  gitlabBaseUrl = "https://gitlab.com",
  onManualAdd,
}: RepositorySelectorProps) {
  const t = useTranslations("connectors.repositorySelector");
  const sharedCtx = useRepositoryContext();
  // THE FIRST RENDER IS THE SETTLED LAYOUT WHEN ANYTHING ALREADY KNOWS THE ANSWER (F034). This used
  // to start at `loading: false` with no providers, so the first frame — the server render
  // included — was the "No Git accounts linked" panel with three Link buttons, swapped a moment
  // later for the skeleton and then for the repository row. Now the state starts from the server
  // seed or the shared context when there is one, and from the loading row when there is not: the
  // row a user sees first is never one the data is about to take away.
  const [seed] = useState(() => sharedCtx?.linkedProviders ?? seededProviders);
  const [initialValue] = useState(value);
  // This instance's own answers. With a shared context, the context's answers are READ (below),
  // never copied into these: a copy needed an effect, and showed the previous answer for a commit.
  const [ownRepositories, setRepositories] = useState<Repository[]>([]);
  const [ownLoading, setLoading] = useState(seededProviders === undefined);
  const [ownLinkedProviders, setLinkedProviders] = useState<PublicGitProvider[]>(
    seed ?? [],
  );
  const [pickedProvider, setSelectedProvider] =
    useState<PublicGitProvider | null>(() =>
      seed ? initialProviderFor(seed, initialValue, gitlabBaseUrl) : null,
    );
  const linkedProviders = sharedCtx ? sharedCtx.linkedProviders : ownLinkedProviders;
  const loading = sharedCtx ? sharedCtx.loadingProviders : ownLoading;
  // Until one is picked, a shared context's provider defaults the way a seed's does.
  const selectedProvider =
    pickedProvider ??
    (sharedCtx ? initialProviderFor(sharedCtx.linkedProviders, initialValue, gitlabBaseUrl) : null);
  // What the mount knew, kept so `loadInitialData` can skip the provider read it no longer needs.
  const [seededAtMount] = useState(() => !sharedCtx && seededProviders !== undefined);
  const [selectedAtMount] = useState(selectedProvider);
  // A provider known at mount has its repositories in flight from the first frame, so the row reads
  // "Fetching repositories..." rather than "No repositories found" until the list lands.
  // In shared-context mode the context's own flag says this until a local fetch starts.
  const [ownFetchingRepos, setFetchingRepos] = useState(() => !sharedCtx && selectedProvider !== null);
  // A shared context's cached list wins over this instance's own fetch, as it did when it was
  // copied in; an uncached provider reads the context's flag (it is fetching it) or our own.
  const ctxRepos =
    sharedCtx && selectedProvider ? sharedCtx.reposByProvider[selectedProvider] : undefined;
  const repositories = ctxRepos ?? ownRepositories;
  const fetchingRepos = ctxRepos
    ? false
    : sharedCtx
      ? sharedCtx.loadingRepos || ownFetchingRepos
      : ownFetchingRepos;
  const [ownError, setError] = useState<string | null>(null);
  // GitHub's list through the org's App (GIT-G3): why it is what it is. Null for every other provider,
  // for an instance with no App, and while nothing has been fetched.
  const [githubApp, setGitHubApp] = useState<GitHubPickerState | null>(null);
  const githubState = selectedProvider === "github" ? githubApp : null;
  const githubPrompt = githubAppPrompt(t, githubState);
  const [ownAuthRecoveryProvider, setAuthRecoveryProvider] =
    useState<PublicGitProvider | null>(null);
  // The provider this instance last fetched for itself (the refresh button, a provider switch).
  const [ownAnsweredFor, setOwnAnsweredFor] = useState<PublicGitProvider | null>(null);
  // A shared context's failed listing for this provider, so a refused request reads as its reason
  // and not as "No repositories found for this account". This instance's own answer wins.
  const ctxFailure =
    sharedCtx && selectedProvider && !ctxRepos && ownAnsweredFor !== selectedProvider
      ? sharedCtx.failuresByProvider[selectedProvider]
      : undefined;
  const ctxRecoveryProvider = ctxFailure ? recoveryProviderOf(ctxFailure) : null;
  const authRecoveryProvider = ownAuthRecoveryProvider ?? ctxRecoveryProvider;
  const error =
    ownError ??
    (ctxFailure
      ? ctxRecoveryProvider
        ? t("authFailed", { provider: PROVIDER_LABEL[ctxRecoveryProvider] })
        : (ctxFailure.error ?? t("fetchFailed"))
      : null);
  const [showLinkOptions, setShowLinkOptions] = useState(false);
  const [isManual, setIsManual] = useState(false);
  const [open, setOpen] = useState(false);
  // Ranked by the shared ranker over each repository's full name; the query starts empty each
  // time the popover opens.
  const repoSearch = useCommandSearch(repositories, repoSearchText, { open });
  const repositoryShellBorder = error
    ? variant === "settings"
      ? "border-border-strong ring-1 ring-border-strong"
      : "border-destructive/50"
    : variant === "settings"
      ? "border-border-strong"
      : "border-input";

  // When shared context exists, ask IT for an uncached provider's repositories (it fetches each
  // provider once) instead of fetching independently.
  useEffect(() => {
    if (!sharedCtx || !selectedProvider || ctxRepos) return;
    void sharedCtx.fetchRepos(selectedProvider);
  }, [sharedCtx, selectedProvider, ctxRepos]);

  // Both declared before loadInitialData, which calls them, and `loadRepositories` before
  // `fetchRepositories`: referencing a binding above its declaration is a TDZ hazard
  // (react-hooks/immutability).
  /**
   * Fetches a provider's repositories into this instance, for a row already marked as fetching
   * (by `fetchRepositories`, or by the mount's initial state). Every write is in a callback of the
   * request, so the mount effect that starts it sets nothing synchronously.
   */
  const loadRepositories = (providerName: PublicGitProvider): Promise<void> => {
    let recoveryProvider: PublicGitProvider | null = null;
    return fetchRepositoriesByProvider(providerName)
      .then((data) => {
        setOwnAnsweredFor(providerName);
        if (data.error) {
          recoveryProvider = recoveryProviderOf(data);
          if (recoveryProvider) setAuthRecoveryProvider(recoveryProvider);
          throw new Error(data.error);
        }
        setRepositories(data.repositories || []);
        setGitHubApp(providerName === "github" ? (data.githubApp ?? null) : null);
      })
      .catch((err: unknown) => {
        console.error(`Error fetching ${providerName} repositories:`, err);
        setError(
          recoveryProvider
            ? t("authFailed", { provider: PROVIDER_LABEL[recoveryProvider] })
            : err instanceof Error
              ? err.message
              : t("fetchFailed"),
        );
        setRepositories([]);
      })
      .finally(() => setFetchingRepos(false));
  };

  /** Marks the row as fetching, then fetches the provider's repositories. */
  const fetchRepositories = async (providerName: PublicGitProvider) => {
    setFetchingRepos(true);
    setError(null);
    setAuthRecoveryProvider(null);
    await loadRepositories(providerName);
  };

  /**
   * The mount's read when there is no shared context. The initial state already says "loading" /
   * "fetching", so nothing is set before the first request; every write is in its callbacks.
   */
  const loadInitialData = useEffectEvent((): Promise<void> => {
    // Seeded by the server: the provider list is already on screen; only its repositories are left.
    if (seededAtMount) {
      return selectedAtMount ? loadRepositories(selectedAtMount) : Promise.resolve();
    }
    return getLinkedProviders()
      .then(async (providers) => {
        setLinkedProviders(providers);
        const initialProvider = initialProviderFor(providers, initialValue, gitlabBaseUrl);
        if (initialProvider) {
          setSelectedProvider(initialProvider);
          await fetchRepositories(initialProvider);
        }
      })
      .catch((err: unknown) => {
        console.error("Error loading linked providers:", err);
        setError(t("linkedFailed"));
      })
      .finally(() => setLoading(false));
  });

  useEffect(() => {
    if (!sharedCtx) void loadInitialData();
  }, [sharedCtx]);

  /**
   * The org's GitHub App installation changed — installed, suspended, unsuspended, removed, or its
   * repository selection moved (a `connectors` hint, #8688). GitHub is offered while the org has a
   * live installation, so the provider list is re-read; GitHub's repositories and the App's state
   * are re-read when GitHub is (or becomes) the provider shown. Another provider's list does not move
   * with the App, so it is left as it is. The row is not put back into "Fetching repositories..." —
   * the list on screen stays until the new one replaces it.
   */
  const onInstallationChange = (): void => {
    getLinkedProviders()
      .then((providers) => {
        setLinkedProviders(providers);
        const current = selectedProvider && providers.includes(selectedProvider) ? selectedProvider : null;
        const next = current ?? initialProviderFor(providers, initialValue, gitlabBaseUrl);
        if (next !== selectedProvider) {
          // The provider the picked repository came from is no longer offered.
          if (selectedProvider) onChange("");
          setSelectedProvider(next);
          setRepositories([]);
          setGitHubApp(null);
          if (next) return fetchRepositories(next);
          return;
        }
        if (next === "github") {
          setError(null);
          return loadRepositories("github");
        }
      })
      .catch((err: unknown) => {
        console.error("Error re-reading linked providers:", err);
      });
  };
  // A shared context watches for itself (repository-context.tsx), and this instance then reads it.
  useInvalidationWatchAtLocation(GIT_REPOSITORIES_WAKE_KEY, onInstallationChange, !sharedCtx && !loading);

  // The GitHub App install's return, when it started from this selector on the create flow.
  const sayInstallReturn = useEffectEvent(() => sayGitHubAppReturn());
  useEffect(() => {
    sayInstallReturn();
    sayLinkReturn();
  }, []);

  const handleProviderChange = async (provider: PublicGitProvider) => {
    setSelectedProvider(provider);
    onChange(""); // Reset selected repository when provider changes
    await fetchRepositories(provider);
  };

  const handleLinkAccount = async (providerName: PublicGitProvider) => {
    try {
      const callbackURL = linkCallbackUrl();

      // Better Auth account linking — native GitHub via linkSocial (repo
      // scope); self-hosted GitLab + Bitbucket via the genericOAuth link
      // endpoint (scopes are server-configured). Redirects to the provider.
      // `oauth2.link` was deleted in 1.7; generic providers link through linkSocial
      // like any other. Only github needs an explicit scope — gitlab/bitbucket scopes
      // stay server-configured.
      // GitHub asks for no extra scope (D7, GIT-G3): repositories come from the org's App, and the
      // link is the person's identity only.
      // A failure in the round trip (the provider, or Better Auth's callback) returns to this same
      // page with the reason in the URL, which `sayLinkReturn` turns into a toast. Without it,
      // Better Auth sends the person to its own error page and the picker never hears.
      const errorCallbackURL = linkErrorCallbackURL(callbackURL, providerName);
      const { error } = await authClient.linkSocial({ provider: providerName, callbackURL, errorCallbackURL });

      // The whole error object, so the sentence can be chosen from its status and code.
      if (error) throw error;
    } catch (err) {
      console.error("Error linking provider:", providerName, err);
      // The same sentence the connectors board shows for the same failure, by display name.
      setError(gitLinkFailureMessage(PROVIDER_LABEL[providerName], err));
    }
  };

  /** A provider's Link button: live when this instance can link it, disabled with the reason when not. */
  const linkButton = (
    provider: PublicGitProvider,
    className: string | undefined,
    iconClassName: string,
  ) => {
    const enabled = providerAvailability?.[provider] ?? true;
    return (
      <DisabledReason
        key={provider}
        reason={enabled ? null : t("notEnabled")}
      >
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={className}
          onClick={() => (provider === "github" ? startGitHubAppInstall() : handleLinkAccount(provider))}
        >
          <GitProviderIcon provider={provider} className={iconClassName} />{" "}
          {provider === "github"
            ? t("github.installApp")
            : t("connectProvider", { provider: PROVIDER_LABEL[provider] })}
        </Button>
      </DisabledReason>
    );
  };

  if (loading) {
    // The loading row in the settled row's shape: a label bar only when there IS a label, and the
    // provider + repository row at its own height (h-9). With `label=""` (the import panel) the old
    // label bar was a line the settled layout does not have.
    return (
      <div className={cn("animate-pulse", label && "space-y-1.5")}>
        {label && <div className="h-4 w-24 bg-muted rounded" />}
        <div className="h-9 w-full bg-muted rounded" />
      </div>
    );
  }

  if (linkedProviders.length === 0 && !isManual) {
    return (
      <div
        className={cn(
          "space-y-3 border p-4",
          variant === "settings"
            ? "rounded-sm border-dashed border-border-strong bg-surface-sunken"
            : "rounded-lg bg-muted/30",
        )}
      >
        <div className="flex items-center gap-2 text-sm font-medium">
          <AlertCircle className="h-4 w-4 text-muted-foreground" />
          <span>{t("noAccounts.title")}</span>
        </div>
        <p className="text-sm text-muted-foreground">{t("noAccounts.body")}</p>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {LINK_ORDER.map((p) => linkButton(p, undefined, "mr-2"))}
          <div className="w-full mt-2">
            <Button
              type="button"
              variant="link"
              size="sm"
              className="text-xs px-0 text-muted-foreground hover:text-foreground"
              onClick={() => setIsManual(true)}
            >
              {t("noAccounts.manual")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (isManual) {
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between min-h-[20px]">
          {label ? (
            <label className="text-sm font-medium">
              {label}
              {required && <span className="text-destructive ml-1">*</span>}
            </label>
          ) : (
            <div />
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setIsManual(false)}
            className="text-ui-xs text-muted-foreground h-auto py-0.5 px-1.5"
          >
            {t("manual.useProvider")}
          </Button>
        </div>
        {onManualAdd ? (
          <ManualRepositoryAdd variant={variant} onAdd={onManualAdd} />
        ) : (
          <>
            <Input
              aria-label={t("manual.label")}
              value={value || ""}
              onChange={(e) => onChange(e.target.value)}
              placeholder={t("manual.placeholder")}
              className={cn(
                "font-mono text-sm",
                variant === "settings" &&
                  "h-[38px] rounded-sm border-border-strong bg-surface-sunken",
              )}
            />
            <p className="text-xs text-muted-foreground">{t("manual.hint")}</p>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {label && (
        <div className="flex items-center justify-between">
          <label className="text-sm font-medium">
            {label}
            {required && <span className="text-destructive ml-1">*</span>}
          </label>
        </div>
      )}

      <div className="flex items-center gap-1.5">
        <div
          className={cn(
            "flex flex-1 items-center gap-0 overflow-hidden border bg-transparent focus-within:ring-1 focus-within:ring-ring",
            variant === "settings"
              ? "rounded-sm bg-surface-sunken shadow-none"
              : "rounded-md shadow-sm",
            repositoryShellBorder,
          )}
        >
          {/* Provider Selection (Icon Only) */}
          <Select
            value={selectedProvider || ""}
            onValueChange={(val) =>
              handleProviderChange(coerceEnum(val, GIT_PROVIDERS, "github"))
            }
          >
            {/* Icon-only, so there is no text node to fall back on even if the role allowed one:
                the trigger is a `<button role="combobox">` whose whole content is an `<svg>`. The
                UI conformance audit never scored this because the audit user has no linked git
                provider and the component renders its "connect a provider" branch instead. That is
                the exact failure mode #3756 is about: not a control that is fine, a control that is
                unnamed on every route reaching it and that nothing has reached yet. */}
            <SelectTrigger
              aria-label={
                selectedProvider
                  ? t("providerNamed", { provider: selectedProvider })
                  : t("provider")
              }
              className={cn(
                "w-[50px] shrink-0 justify-center rounded-none border-0 border-r bg-muted/20 px-0 focus:ring-0 focus:ring-offset-0",
                variant === "settings" &&
                  "h-[38px] border-border-strong bg-transparent",
              )}
            >
              {selectedProvider ? (
                <GitProviderIcon provider={selectedProvider} size={18} />
              ) : (
                <SelectValue />
              )}
            </SelectTrigger>
            <SelectContent>
              {linkedProviders.map((p) => (
                <SelectItem key={p} value={p}>
                  <div className="flex items-center gap-2">
                    <GitProviderIcon provider={p} />
                    <span>{PROVIDER_LABEL[p]}</span>
                  </div>
                </SelectItem>
              ))}
              <div className="border-t my-1" />
              <Button
                variant="ghost"
                className="w-full justify-start text-xs h-8 px-2 font-normal"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowLinkOptions(!showLinkOptions);
                }}
              >
                <Plus className="w-3 h-3 mr-2" /> {t("connectAnother")}
              </Button>
            </SelectContent>
          </Select>

          {/* Repository Selection with Combobox or Error State */}
          {githubPrompt && !error ? (
            <div
              data-slot="github-app-prompt"
              className="flex min-h-9 flex-1 flex-wrap items-center justify-between gap-2 px-3 py-1"
            >
              <span className="text-sm text-muted-foreground">{githubPrompt.text}</span>
              {githubPrompt.action &&
                (githubPrompt.action.href ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    nativeButton={false}
                    render={<a href={githubPrompt.action.href} target="_blank" rel="noopener noreferrer" />}
                  >
                    {githubPrompt.action.label}
                    <ExternalLink className="ml-1 size-3" aria-hidden />
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={startGitHubAppInstall}
                  >
                    {githubPrompt.action.label}
                  </Button>
                ))}
            </div>
          ) : error ? (
            <div className="flex-1 flex items-center gap-2 px-3 min-h-9">
              <AlertCircle
                className={cn(
                  "h-3.5 w-3.5 shrink-0",
                  variant === "settings"
                    ? "text-text-tertiary"
                    : "text-destructive",
                )}
              />
              <span
                role="alert"
                className={cn(
                  "truncate text-sm",
                  variant === "settings"
                    ? "text-text-secondary"
                    : "text-destructive",
                )}
              >
                {authRecoveryProvider
                  ? t("sessionExpired")
                  : error}
              </span>
            </div>
          ) : (
            <Popover open={open} onOpenChange={setOpen}>
              <PopoverTrigger
                render={
                  // NO `role="combobox"`, and no hand-written `aria-expanded`. The role was untrue
                  // — there is no text input and no owned listbox here, and base-ui's popover
                  // already reports `aria-haspopup="dialog"` plus `aria-expanded`/`aria-controls`
                  // from `useRole` — and it was ACTIVELY harmful, because `combobox` is
                  // name-from-author-only: with it on, the repository name the button displays was
                  // not the button's accessible name and the control had none.
                  //
                  // With the role gone the visible text names the button, so a name is written only
                  // where the visible text does not state the purpose: once a repo is picked the
                  // button reads "acme/shop", which says what is selected but not what the control
                  // does. Empty, it already reads "Select repository..." and a second name would
                  // only be something new to keep in sync.
                  <Button
                    variant="ghost"
                    aria-label={
                      value
                        ? t("selectNamed", {
                            repo:
                              repositories.find((r) => r.url === value)?.full_name ??
                              value,
                          })
                        : undefined
                    }
                    className={cn(
                      "flex-1 justify-start rounded-none border-0 hover:bg-transparent font-normal px-3",
                      !value && "text-muted-foreground",
                      fetchingRepos && "opacity-50",
                    )}
                    disabled={
                      fetchingRepos ||
                      (repositories.length === 0 && githubState?.kind !== "no_access")
                    }
                  >
                    {value ? (
                      <div className="flex items-center gap-2 w-full truncate text-left">
                        <span className="font-mono text-sm truncate max-w-[calc(100%-40px)]">
                          {repositories.find((r) => r.url === value)
                            ?.full_name || value}
                        </span>
                        {repositories.find((r) => r.url === value)?.private && (
                          <span className="text-ui-2xs bg-muted text-muted-foreground px-1 py-0 rounded shrink-0">
                            {t("private")}
                          </span>
                        )}
                      </div>
                    ) : fetchingRepos ? (
                      // The inline [·] mark beside the words, decorative: the trigger's own text
                      // already names the wait, and a status region inside the button would read
                      // it twice as the button's name.
                      <span className="flex items-center gap-2">
                        <MarkGlyph
                          width={INLINE_PX}
                          height={INLINE_PX}
                          bracketStroke={INLINE_STROKE}
                          aria-hidden="true"
                        />
                        {t("fetching")}
                      </span>
                    ) : repositories.length === 0 && githubState?.kind !== "no_access" ? (
                      t("noneFound")
                    ) : (
                      placeholder || t("selectPlaceholder")
                    )}
                  </Button>
                }
              />
              <PopoverContent className="w-[400px] p-0" align="start">
                <Command
                  label={t("searchLabel")}
                  search={repoSearch.search}
                  onSearchChange={repoSearch.onSearchChange}
                  filteredItems={repoSearch.results}
                >
                  <CommandInput placeholder={t("searchPlaceholder")} />
                  <CommandList>
                    {githubState?.kind === "no_access" ? (
                      <CommandEmpty className="space-y-2 px-4 py-5 text-left">
                        <p className="text-sm font-medium text-foreground">
                          {githubState.accountLogin
                            ? t("github.noAccessTitle", { account: githubState.accountLogin })
                            : t("github.noAccessTitleAny")}
                        </p>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {t("github.noAccessBody")}
                        </p>
                      </CommandEmpty>
                    ) : (
                      <CommandEmpty>{t("noMatch")}</CommandEmpty>
                    )}
                    <CommandGroup
                      heading={
                        githubState?.kind === "installed" && githubState.accountLogin
                          ? t("github.throughApp", { account: githubState.accountLogin })
                          : undefined
                      }
                    >
                      {repoSearch.results.map((repo) => (
                        <CommandItem
                          key={repo.id}
                          onSelect={() => {
                            onChange(repo.url);
                            onRepositorySelect?.(repo);
                            setOpen(false);
                          }}
                        >
                          <div className="flex w-full items-center justify-between">
                            <span className="font-mono text-sm truncate">
                              {repo.full_name}
                            </span>
                            {repo.private && (
                              <span className="text-ui-2xs bg-muted text-muted-foreground px-1 py-0 rounded shrink-0 ml-2">
                                {t("private")}
                              </span>
                            )}
                          </div>
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </CommandList>
                </Command>
                {githubState?.manageUrl &&
                  (githubState.kind === "installed" || githubState.kind === "no_access") && (
                    <div className="flex items-center justify-between gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
                      <span>{githubState.kind === "installed" ? t("github.missing") : ""}</span>
                      <a
                        href={githubState.manageUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline"
                      >
                        {t("github.grantAccess")}
                        <ExternalLink className="size-3" aria-hidden />
                      </a>
                    </div>
                  )}
              </PopoverContent>
            </Popover>
          )}
        </div>

        {/* Action buttons (refresh/relink/manual) */}
        {authRecoveryProvider ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => handleLinkAccount(authRecoveryProvider)}
            className={cn(
              "h-9 w-9 shrink-0",
              variant === "settings"
                ? "text-text-tertiary hover:text-text-primary"
                : "text-destructive hover:text-destructive",
            )}
            title={t("reconnectTitle")}
            aria-label={t("reconnectLabel", { provider: PROVIDER_LABEL[authRecoveryProvider] })}
          >
            <GitProviderIcon provider={authRecoveryProvider} size={14} />
          </Button>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() =>
              selectedProvider && fetchRepositories(selectedProvider)
            }
            disabled={!selectedProvider}
            pending={fetchingRepos}
            className="h-9 w-9 shrink-0"
            title={t("refresh")}
            aria-label={fetchingRepos ? t("refreshing") : t("refresh")}
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
        )}
        {/* Manual entry stays reachable once a provider is connected. It used to be offered only
            on the "No Git accounts linked" panel, so a repository the connected account cannot
            list — another host, another owner — could not be entered at all. In the row, not
            under it, so the selector keeps the one-row height its skeleton draws. */}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={() => setIsManual(true)}
          className="h-9 w-9 shrink-0"
          title={t("enterManually")}
          aria-label={t("enterManually")}
        >
          <PencilLine className="w-3.5 h-3.5" />
        </Button>
      </div>

      {showLinkOptions && (
        <div className="flex flex-wrap gap-2 p-2 border rounded-md bg-muted/20 animate-in fade-in slide-in-from-top-1">
          <p className="text-ui-2xs uppercase font-bold text-muted-foreground w-full mb-1">
            {t("connectAProvider")}
          </p>
          {LINK_ORDER.filter((p) => !linkedProviders.includes(p)).map((p) =>
            linkButton(p, "h-7 text-xs", "mr-1"),
          )}
        </div>
      )}

      {repositories.length === 0 &&
        !fetchingRepos &&
        !error &&
        !githubState &&
        selectedProvider && (
          <p className="text-xs text-muted-foreground italic px-1">
            {t("noneForAccount")}
          </p>
        )}
    </div>
  );
}

/** The manual-entry field's one value: a repository URL. */
type ManualRepositoryValues = { url: string };

/**
 * The manual-entry field when the caller ADDS what is typed (`onManualAdd`): an Add button, and Enter
 * adds too. The URL is checked here first — a full https:// URL, the only kind the scanner takes — so
 * a typo is said under the field rather than sent. Enter is caught on the field, so a form this sits
 * inside is not submitted by it; there is no `<form>` here, because this is often inside one.
 */
function ManualRepositoryAdd({
  variant,
  onAdd,
}: {
  variant: "default" | "settings";
  onAdd: (url: string) => void;
}) {
  const t = useTranslations("connectors.repositorySelector");
  const schema = z.object({
    url: z
      .string()
      .trim()
      .min(1, t("manual.required"))
      .url(t("manual.invalid"))
      .refine((url) => url.startsWith("https://"), t("manual.httpsOnly")),
  });
  const form = useForm<ManualRepositoryValues>({
    resolver: zodResolver(schema),
    defaultValues: { url: "" },
  });
  const error = form.formState.errors.url?.message;
  /** Checks the URL and, when it is one, hands it on and clears the field. */
  const add = form.handleSubmit(({ url }) => {
    onAdd(url);
    form.reset({ url: "" });
  });
  return (
    <>
      <div className="flex items-center gap-1.5">
        <Input
          aria-label={t("manual.label")}
          placeholder={t("manual.placeholder")}
          autoComplete="off"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "manual-repository-url-error" : undefined}
          className={cn(
            "min-w-0 flex-1 font-mono text-sm",
            variant === "settings" &&
              "h-[38px] rounded-sm border-border-strong bg-surface-sunken",
          )}
          {...form.register("url")}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            void add();
          }}
        />
        <Button type="button" variant="outline" onClick={() => void add()}>
          <Plus aria-hidden="true" />
          {t("manual.add")}
        </Button>
      </div>
      {error ? (
        <p id="manual-repository-url-error" role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">{t("manual.addHint")}</p>
      )}
    </>
  );
}
