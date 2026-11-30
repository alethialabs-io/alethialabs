// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A streamed read that fails on the server must not reach the RSC payload as a REJECTED promise
// (#8281). See README.md, "Streaming page sections".
//
// A page that streams its sections dehydrates their reads while still pending, so each query in the
// dehydrated state carries a promise, and React's Flight server serializes that promise into the
// page's payload. When the promise rejects, Flight reports the rejection to the request's `onError`
// (react-server-dom `serializeThenable` → `erroredTask` → `logRecoverableError`), and Next forwards
// it to `instrumentation.ts` `onRequestError`, which logs `uncaught request error` with a digest.
// Flight does this whether or not anything else handles the promise: TanStack already attaches a
// no-op `catch` to both the prefetch (`prefetchQuery` is `fetchQuery(...).then(noop).catch(noop)`)
// and the dehydrated promise (`dehydratePromise`), so a further `.catch` on the prefetch changes
// nothing. What reaches the log is the promise itself, rejecting inside the payload.
//
// So the server hands Flight a promise that never rejects: a failure resolves to
// `STREAMED_READ_FAILED` ({@link dehydrateStreamed}). The browser turns that value back into the
// rejection TanStack would have seen ({@link restoreStreamedState}, applied by
// `StreamedHydrationBoundary`), so the query still settles in `error` with a plain error that is not
// the read router's, and the section asks once more from the browser as before
// (`useAwaitingBrowserAnswer`).

import { dehydrate, type DehydratedState, type QueryClient } from "@tanstack/react-query";

/** The key of the value a failed streamed read resolves to. Never a field of a read's answer. */
const FAILED_KEY = "__alethiaStreamedReadFailed";

/**
 * What a streamed read that failed on the server resolves to in the RSC payload, in place of its
 * rejection. It carries nothing of the error: TanStack redacts that in production anyway, and the
 * section never renders it.
 */
export const STREAMED_READ_FAILED: Readonly<Record<typeof FAILED_KEY, true>> = {
	[FAILED_KEY]: true,
};

/** Whether `value` is the {@link STREAMED_READ_FAILED} value, after an RSC round trip. */
export function isStreamedReadFailure(value: unknown): boolean {
	return typeof value === "object" && value !== null && FAILED_KEY in value && value[FAILED_KEY] === true;
}

/** The error a failed streamed read settles in, in the browser. Not the read router's error. */
function streamedReadError(): Error {
	return new Error("redacted");
}

/** Does nothing — the handler that marks a promise's rejection as handled. */
function ignore(): void {}

/**
 * Server: dehydrates `client` like TanStack's `dehydrate`, except that the promise of every query
 * still pending resolves to {@link STREAMED_READ_FAILED} instead of rejecting. Use it in place of
 * `dehydrate` on any page that starts reads with `void` and streams them, and render the result
 * through `StreamedHydrationBoundary`.
 */
export function dehydrateStreamed(client: QueryClient): DehydratedState {
	const state = dehydrate(client);
	return {
		...state,
		queries: state.queries.map((query) =>
			query.promise
				? { ...query, promise: query.promise.then((data) => data, () => STREAMED_READ_FAILED) }
				: query,
		),
	};
}

/**
 * Browser: the promise TanStack's `hydrate` should see for one streamed read — the promise as it
 * crossed the boundary, except that {@link STREAMED_READ_FAILED} becomes a rejection again.
 *
 * A promise that has already settled with data is returned as it is, so `hydrate` still reads it
 * synchronously (`tryResolveSync`), as it reads every resolved streamed promise. One that settled as
 * a failure becomes a rejected promise, and one still pending a promise that rejects when it settles
 * as a failure; `hydrate` handles both as it handled the rejection the server used to send.
 */
function restorePromise(promise: Promise<unknown>): Promise<unknown> {
	let settled: { value: unknown } | undefined;
	// A promise React has already resolved calls this synchronously; a pending one does not.
	promise.then((value) => {
		settled = { value };
	}, ignore);
	if (settled && !isStreamedReadFailure(settled.value)) return promise;
	const restored = Promise.resolve(promise).then((value) =>
		isStreamedReadFailure(value) ? Promise.reject(streamedReadError()) : value,
	);
	// `hydrate` handles the rejection; this keeps it from being reported before it does.
	restored.catch(ignore);
	return restored;
}

/**
 * Browser: `state` as `hydrate` should see it — each streamed read's promise passed through
 * {@link restorePromise}. A state with no streamed reads comes back unchanged.
 */
export function restoreStreamedState(state: DehydratedState): DehydratedState {
	if (!state.queries.some((query) => query.promise)) return state;
	return {
		...state,
		queries: state.queries.map((query) =>
			query.promise ? { ...query, promise: restorePromise(query.promise) } : query,
		),
	};
}
