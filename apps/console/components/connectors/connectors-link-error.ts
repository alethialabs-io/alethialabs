// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What a failed git-provider connection says, in one place.
//
// Two screens start the same OAuth link (`authClient.linkSocial`): the connectors board and the
// repository selector. They used to report its failure differently — one printed the status, the
// code and the library's message in a toast, the other an inline line with the provider's slug in
// it and advice to sign out — and they did not agree on the verb either ("Connect" on the board,
// "Link" in the selector). Both now read the sentence from here; the verb ("Connect") is in each
// one's catalogue (`connectors.repositorySelector.connectProvider` for the selector).
//
// The sentence is chosen from the failure's `code` and `status` and never contains either: a
// code is for the error report (`captureException` keeps the whole object), not for the person.
//
// No React and no imports, so both callers and a test can load it as it stands.

/** The parts of a failure this module reads. Anything else about it is ignored. */
interface LinkFailureParts {
	status: number | null;
	code: string | null;
}

/** Reads `status` and `code` off whatever the link call returned or threw. */
function partsOf(failure: unknown): LinkFailureParts {
	if (typeof failure !== "object" || failure === null) return { status: null, code: null };
	const status = "status" in failure && typeof failure.status === "number" ? failure.status : null;
	const code = "code" in failure && typeof failure.code === "string" ? failure.code : null;
	return { status, code };
}

/** The codes that mean the provider account already belongs to someone else's sign-in. */
const ALREADY_LINKED_CODES: ReadonlySet<string> = new Set([
	"SOCIAL_ACCOUNT_ALREADY_LINKED",
	"LINKED_ACCOUNT_ALREADY_EXISTS",
	"ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER",
	// The same cause as Better Auth's OAuth callback spells it in `?error=` (dist/oauth2/errors.mjs).
	"account_already_linked_to_different_user",
]);

/** The codes that mean this instance has no OAuth application for the provider. */
const NOT_ENABLED_CODES: ReadonlySet<string> = new Set([
	"PROVIDER_NOT_FOUND",
	"PROVIDER_NOT_CONFIGURED",
	"oauth_provider_not_found",
]);

/** The callback codes that mean the person said no on the provider's consent screen. */
const DECLINED_CODES: ReadonlySet<string> = new Set(["access_denied"]);

/** The callback codes that mean the round trip outlived its state (an old tab, a second attempt). */
const EXPIRED_CODES: ReadonlySet<string> = new Set(["state_not_found", "state_mismatch", "please_restart_the_process"]);

/** The callback codes that mean the provider answered but its account could not be read. */
const UNREADABLE_ACCOUNT_CODES: ReadonlySet<string> = new Set(["unable_to_get_user_info", "invalid_code"]);

/** The codes that mean there is no signed-in session to attach the provider to. */
const SIGNED_OUT_CODES: ReadonlySet<string> = new Set(["UNAUTHORIZED", "SESSION_EXPIRED", "SESSION_NOT_FOUND"]);

/**
 * The sentence for a git-provider connection that did not start, in terms of `provider` (its
 * display name: "GitHub"). One sentence per cause the link call can report, and a last one for a
 * cause it cannot name. Every sentence says what to do next.
 *
 * @param provider The provider's display name.
 * @param failure The `error` the link call returned, or whatever it threw.
 */
export function gitLinkFailureMessage(provider: string, failure: unknown): string {
	const { status, code } = partsOf(failure);
	if (code !== null && ALREADY_LINKED_CODES.has(code)) {
		return `That ${provider} account is already connected to a different Alethia user. Sign in to ${provider} with another account, then try again.`;
	}
	if (code !== null && DECLINED_CODES.has(code)) {
		return `${provider} was not connected because access was declined. Connect again and choose Accept.`;
	}
	if (code !== null && EXPIRED_CODES.has(code)) {
		return `The ${provider} connection took too long and expired. Connect ${provider} again.`;
	}
	if (code !== null && UNREADABLE_ACCOUNT_CODES.has(code)) {
		return `${provider} did not return your account details, so it was not connected. Try again; if it keeps happening, contact support.`;
	}
	if (code !== null && NOT_ENABLED_CODES.has(code)) {
		return `${provider} is not enabled on this instance. Ask the person who runs it to register a ${provider} OAuth application.`;
	}
	if ((code !== null && SIGNED_OUT_CODES.has(code)) || status === 401) {
		return `Your session has ended. Sign in again, then connect ${provider}.`;
	}
	if (status === 429) {
		return `Too many attempts. Wait a minute, then connect ${provider} again.`;
	}
	if (status === 404) {
		return `${provider} is not enabled on this instance. Ask the person who runs it to register a ${provider} OAuth application.`;
	}
	if (status === null && failure instanceof TypeError) {
		return `Alethia could not be reached, so ${provider} was not connected. Check your connection and try again.`;
	}
	return `${provider} could not be connected. Try again; if it keeps happening, contact support.`;
}

/** The query parameter the connect flow's `errorCallbackURL` carries: which provider failed. */
export const LINK_ERROR_PARAM = "link_error";

/**
 * The `errorCallbackURL` for linking `provider` from the page at `pageURL` (absolute). Better Auth
 * appends `error=<code>` (and `error_description`) to it when the OAuth round trip fails, so the
 * person comes back to the page they started on and {@link readLinkCallbackFailure} can say why.
 * Without one, Better Auth sends them to its own `/api/auth/error` page and the failure is lost.
 */
export function linkErrorCallbackURL(pageURL: string, provider: string): string {
	const url = new URL(pageURL);
	url.searchParams.set(LINK_ERROR_PARAM, provider);
	return url.toString();
}

/**
 * The failed link a returned URL reports, or null when it reports none: the provider from
 * {@link LINK_ERROR_PARAM} and Better Auth's `error` code. A `link_error` without an `error` still
 * counts (with no code), so the person is never left without a word.
 */
export function readLinkCallbackFailure(params: URLSearchParams): { provider: string; code: string | null } | null {
	const provider = params.get(LINK_ERROR_PARAM);
	if (!provider) return null;
	const code = params.get("error");
	return { provider, code: code && code.length > 0 ? code : null };
}

/** The display names of the providers a link can return for. */
const PROVIDER_NAMES: Readonly<Record<string, string>> = {
	github: "GitHub",
	gitlab: "GitLab",
	bitbucket: "Bitbucket",
};

/**
 * The sentence for the failed link a returned URL reports, or null when it reports none. An
 * unknown provider slug is named "The git provider" rather than echoed from the URL.
 */
export function linkCallbackFailureMessage(params: URLSearchParams): string | null {
	const failure = readLinkCallbackFailure(params);
	if (!failure) return null;
	const name = Object.hasOwn(PROVIDER_NAMES, failure.provider) ? PROVIDER_NAMES[failure.provider] : undefined;
	return gitLinkFailureMessage(name ?? "The git provider", { status: null, code: failure.code });
}
