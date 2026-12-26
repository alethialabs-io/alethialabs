// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6113 (ADR 0005 D4): the client half of the mutation contract — pending state, optimistic patch
// with snapshot rollback, invalidation of every declared key, and one treatment per error kind.
// #6755: a call that gets no server answer is a `network` failure the person is told about, and
// the declared keys are still invalidated.
// #7741: the standard failure path — a failure that is safe to retry gets one toast with Retry.
// #10094: the feedback system — every success states its outcome row, failures go through `notify`
// (or the caller's region, or its inline status), in catalogue sentences.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { useForm } from "react-hook-form";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { push, notify } = vi.hoisted(() => ({
	push: vi.fn(),
	notify: { done: vi.fn(), undoable: vi.fn(), problem: vi.fn() },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@repo/ui/notify", () => ({ notify }));

import { useInlineStatus } from "@repo/ui/inline-status";
import { useRegionNotice } from "@/lib/actions/region-notice";
import type { ActionResult } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { markVersionSkew } from "@/lib/actions/version-skew";
import { endSession, useSessionState } from "@/lib/stores/use-session-state";

const KEY = ["projects", "acme"];

/** The options argument of a problem toast that offers Retry. */
const RETRY = expect.objectContaining({ retry: expect.any(Function) });

/** The catalogue's sentences (tests/setup.ts serves the English catalogue). */
const UNEXPECTED = "Couldn't complete that. The problem is on Alethia's side. Try again.";
const UNCONFIRMED = "Couldn't confirm that the change was made. Check before trying again.";
const OFFLINE = "Nothing was changed because you're offline. Nothing was sent.";
const STALE = "Couldn't save. Alethia was updated. Reload, then try again.";

/** The options of the problem toast at call `index`. */
function problemOptions(index = 0): Record<string, unknown> {
	const options: unknown = notify.problem.mock.calls[index]?.[1];
	if (typeof options !== "object" || options === null) throw new Error(`problem ${index} has no options`);
	return Object.fromEntries(Object.entries(options));
}

/** The Retry handler of the problem toast at call `index`; fails the test if it offered none. */
function retryOf(index = 0): () => void {
	const retry = problemOptions(index).retry;
	if (typeof retry !== "function") throw new Error(`problem ${index} offered no Retry`);
	return () => {
		retry();
	};
}

/** A fresh client + wrapper per test, seeded with one cached list. */
function setup() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	client.setQueryData(KEY, ["alpha"]);
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	return { client, wrapper };
}

/** What `navigator.onLine` answers in this file; reset to online before every test. */
let online = true;
Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });

beforeEach(() => {
	online = true;
	useSessionState.setState({ status: "active", dismissed: false });
	push.mockReset();
	notify.done.mockReset();
	notify.undoable.mockReset();
	notify.problem.mockReset();
	markVersionSkew(false);
});

describe("useActionMutation", () => {
	it("applies the optimistic patch, keeps it on success, and invalidates the declared keys", async () => {
		const { client, wrapper } = setup();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const action = vi.fn(async (name: string): Promise<ActionResult<string>> => ({ ok: true, data: name }));
		const { result } = renderHook(
			() =>
				useActionMutation(action, {
					invalidates: [KEY],
					optimistic: [{ key: KEY, update: (cur, name) => [...(Array.isArray(cur) ? cur : []), name] }],
					successMessage: "Project created",
				}),
			{ wrapper },
		);
		await act(() => result.current.mutateAsync("beta"));
		expect(client.getQueryData(KEY)).toEqual(["alpha", "beta"]);
		expect(invalidate).toHaveBeenCalledWith({ queryKey: KEY });
		expect(notify.done).toHaveBeenCalledWith("Project created", expect.objectContaining({ subject: expect.any(String) }));
	});

	it("rolls the optimistic patch back when the action refuses, and toasts the server's message", async () => {
		const { client, wrapper } = setup();
		const action = async (): Promise<ActionResult<string>> => ({
			ok: false,
			error: { kind: "conflict", message: "A project with that name already exists." },
		});
		const { result } = renderHook(
			() =>
				useActionMutation(action, {
					invalidates: [KEY],
					optimistic: [{ key: KEY, update: () => ["alpha", "beta"] }],
				}),
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutateAsync(undefined).catch(() => {});
		});
		expect(client.getQueryData(KEY)).toEqual(["alpha"]);
		expect(notify.problem).toHaveBeenCalledWith("A project with that name already exists.", expect.objectContaining({ subject: expect.any(String) }));
	});

	it("sends validation errors to the target, with the result's sentence, not a toast", async () => {
		const { wrapper } = setup();
		const applyFieldErrors = vi.fn();
		const action = async (): Promise<ActionResult<string>> => ({
			ok: false,
			error: { kind: "validation", message: "Name is required", fields: { name: ["Name is required"] } },
		});
		const { result } = renderHook(
			() => useActionMutation(action, { invalidates: [], form: { target: { applyFieldErrors } } }),
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutateAsync(undefined).catch(() => {});
		});
		expect(applyFieldErrors).toHaveBeenCalledWith({ name: ["Name is required"] }, "Name is required");
		expect(notify.problem).not.toHaveBeenCalled();
	});

	it("renames the server's keys through the target's key map before handing them on", async () => {
		const { wrapper } = setup();
		const applyFieldErrors = vi.fn();
		const action = async (): Promise<ActionResult<string>> => ({
			ok: false,
			error: {
				kind: "validation",
				message: "Check the highlighted fields.",
				fields: { repoUrl: ["Not a repository."], identityId: ["Gone."], region: ["Pick one."] },
			},
		});
		const { result } = renderHook(
			() =>
				useActionMutation(action, {
					invalidates: [],
					form: { target: { applyFieldErrors }, keys: { repoUrl: "repo_url", identityId: "_form" } },
				}),
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutateAsync(undefined).catch(() => {});
		});
		expect(applyFieldErrors).toHaveBeenCalledWith(
			{ repo_url: ["Not a repository."], _form: ["Gone."], region: ["Pick one."] },
			"Check the highlighted fields.",
		);
	});

	it("toasts a validation result when no target is given", async () => {
		const { wrapper } = setup();
		const action = async (): Promise<ActionResult<string>> => ({
			ok: false,
			error: { kind: "validation", message: "Name is required", fields: { name: ["Name is required"] } },
		});
		const { result } = renderHook(() => useActionMutation(action, { invalidates: [] }), { wrapper });
		await act(async () => {
			await result.current.mutateAsync(undefined).catch(() => {});
		});
		expect(notify.problem).toHaveBeenCalledWith("Name is required", expect.anything());
	});

	it("routes an entitlement refusal to the caller's upgrade surface and a lost session to the session-ended state", async () => {
		const { wrapper } = setup();
		const onEntitlement = vi.fn();
		const refusal = async (): Promise<ActionResult<string>> => ({
			ok: false,
			error: { kind: "entitlement", message: "Teams are a Pro feature.", feature: "teams" },
		});
		const { result: a } = renderHook(() => useActionMutation(refusal, { invalidates: [], onEntitlement }), { wrapper });
		await act(async () => {
			await a.current.mutateAsync(undefined).catch(() => {});
		});
		expect(onEntitlement).toHaveBeenCalledWith("teams", "Teams are a Pro feature.");
		expect(useSessionState.getState().status).toBe("active");

		const signedOut = async (): Promise<ActionResult<string>> => ({ ok: false, error: { kind: "unauthenticated" } });
		const { result: b } = renderHook(() => useActionMutation(signedOut, { invalidates: [] }), { wrapper });
		await act(async () => {
			await b.current.mutateAsync(undefined).catch(() => {});
		});
		// #6756: the session-ended dialog, not a redirect — the page stays where it is.
		expect(useSessionState.getState().status).toBe("ended");
		expect(push).not.toHaveBeenCalled();
		expect(notify.problem).not.toHaveBeenCalled();
	});

	it("after the session has ended, an attempt calls no action and brings the dialog back", async () => {
		const { wrapper } = setup();
		// Ended, and the person chose "Stay on this page": the banner is up, not the dialog.
		endSession();
		useSessionState.getState().stay();
		expect(useSessionState.getState()).toMatchObject({ status: "ended", dismissed: true });

		const action = vi.fn(async (name: string): Promise<ActionResult<string>> => ({ ok: true, data: name }));
		const onSuccess = vi.fn();
		const { result } = renderHook(() => useActionMutation(action, { invalidates: [], onSuccess }), { wrapper });
		let failure: unknown;
		await act(async () => {
			await result.current.mutateAsync("alpha").catch((e: unknown) => {
				failure = e;
			});
		});

		expect(action).not.toHaveBeenCalled();
		expect(onSuccess).not.toHaveBeenCalled();
		expect(failure).toMatchObject({ error: { kind: "unauthenticated" } });
		expect(useSessionState.getState()).toMatchObject({ status: "ended", dismissed: false });
		expect(notify.problem).not.toHaveBeenCalled();
		expect(push).not.toHaveBeenCalled();
	});

	it("is pending while the action runs (the double-submit guard binds to this)", async () => {
		const { wrapper } = setup();
		let release: (v: ActionResult<string>) => void = () => {};
		const action = () => new Promise<ActionResult<string>>((r) => (release = r));
		const { result } = renderHook(() => useActionMutation(action, { invalidates: [] }), { wrapper });
		act(() => result.current.mutate(undefined));
		await waitFor(() => expect(result.current.isPending).toBe(true));
		await act(async () => release({ ok: true, data: "x" }));
		await waitFor(() => expect(result.current.isPending).toBe(false));
	});

	it("hands a refusal to the caller's inline alert instead of a toast when it renders one (#6120)", async () => {
		const { wrapper } = setup();
		const onRefusal = vi.fn();
		const action = async (): Promise<ActionResult<string>> => ({
			ok: false,
			error: { kind: "conflict", message: "A promotion into this environment is already in progress." },
		});
		const { result } = renderHook(
			() => useActionMutation(action, { invalidates: [KEY], onRefusal }),
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutateAsync(undefined).catch(() => {});
		});
		expect(onRefusal).toHaveBeenCalledWith({
			kind: "conflict",
			message: "A promotion into this environment is already in progress.",
		});
		expect(notify.problem).not.toHaveBeenCalled();
	});

	it("still toasts an unexpected failure when the caller renders refusals inline — that is not a refusal", async () => {
		const { wrapper } = setup();
		const onRefusal = vi.fn();
		const action = async (): Promise<ActionResult<string>> => ({
			ok: false,
			error: { kind: "unexpected", ref: "abc123" },
		});
		const { result } = renderHook(
			() => useActionMutation(action, { invalidates: [KEY], onRefusal }),
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutateAsync(undefined).catch(() => {});
		});
		expect(onRefusal).not.toHaveBeenCalled();
		expect(notify.problem).toHaveBeenCalledWith(UNEXPECTED, expect.objectContaining({ retry: expect.any(Function), ref: "abc123" }));
	});

	it("tells the person when the call itself rejects, rolls back, and still invalidates (#6755)", async () => {
		const { client, wrapper } = setup();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const action = vi.fn(async (): Promise<ActionResult<string>> => {
			throw new TypeError("Failed to fetch");
		});
		const { result } = renderHook(
			() =>
				useActionMutation(action, {
					invalidates: [KEY],
					optimistic: [{ key: KEY, update: () => ["alpha", "beta"] }],
				}),
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutateAsync(undefined).catch(() => {});
		});
		expect(action).toHaveBeenCalledTimes(1);
		expect(client.getQueryData(KEY)).toEqual(["alpha"]);
		expect(notify.problem).toHaveBeenCalledTimes(1);
		expect(notify.problem).toHaveBeenCalledWith(UNCONFIRMED, expect.objectContaining({ check: expect.any(Function) }));
		expect(problemOptions().retry).toBeUndefined();
		expect(invalidate).toHaveBeenCalledWith({ queryKey: KEY });
		await waitFor(() => expect(result.current.error?.error).toEqual({ kind: "network", sent: true }));
	});

	it("does not call the action while the browser is offline, and says nothing was changed (#6755)", async () => {
		const { client, wrapper } = setup();
		online = false;
		const action = vi.fn(async (): Promise<ActionResult<string>> => ({ ok: true, data: "x" }));
		const { result } = renderHook(
			() =>
				useActionMutation(action, {
					invalidates: [KEY],
					optimistic: [{ key: KEY, update: () => ["alpha", "beta"] }],
				}),
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutateAsync(undefined).catch(() => {});
		});
		expect(action).not.toHaveBeenCalled();
		expect(client.getQueryData(KEY)).toEqual(["alpha"]);
		// The system banner owns "you're offline"; the click's sentence offers no Retry while it holds.
		expect(notify.problem).toHaveBeenCalledWith(OFFLINE, expect.anything());
		expect(problemOptions().retry).toBeUndefined();
		await waitFor(() => expect(result.current.error?.error).toEqual({ kind: "network", sent: false }));
		expect(result.current.isPaused).toBe(false);
	});

	it("lets a redirect thrown by the action through without a toast (#6755)", async () => {
		const { wrapper } = setup();
		const redirect = Object.assign(new Error("NEXT_REDIRECT"), {
			digest: "NEXT_REDIRECT;push;/acme;307;",
		});
		const action = async (): Promise<ActionResult<string>> => {
			throw redirect;
		};
		const { result } = renderHook(() => useActionMutation(action, { invalidates: [] }), { wrapper });
		let caught: unknown;
		await act(async () => {
			await result.current.mutateAsync(undefined).catch((e: unknown) => {
				caught = e;
			});
		});
		expect(caught).toBe(redirect);
		expect(notify.problem).not.toHaveBeenCalled();
		expect(push).not.toHaveBeenCalled();
	});

	it("writes validation errors to the given form: known fields in place, the rest in the root error (#6755)", async () => {
		const { wrapper } = setup();
		const action = async (): Promise<ActionResult<string>> => ({
			ok: false,
			error: {
				kind: "validation",
				message: "Check the highlighted fields.",
				fields: { name: ["That name is taken."], region: ["Pick a region."] },
			},
		});
		const { result } = renderHook(
			() => {
				const form = useForm<{ name: string }>({ defaultValues: { name: "" } });
				const mutation = useActionMutation(action, {
					invalidates: [],
					form: { instance: form, fields: ["name"] },
				});
				return { form, mutation, errors: form.formState.errors };
			},
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutation.mutateAsync(undefined).catch(() => {});
		});
		await waitFor(() => expect(result.current.errors.name?.message).toBe("That name is taken."));
		expect(result.current.errors.root?.server?.message).toBe("Pick a region.");
		expect(notify.problem).not.toHaveBeenCalled();
	});

	it("places a renamed server key under the form field its key map names (#8181)", async () => {
		const { wrapper } = setup();
		const action = async (): Promise<ActionResult<string>> => ({
			ok: false,
			error: {
				kind: "validation",
				message: "Check the highlighted fields.",
				fields: { "config.base_branch": ["No such branch."], "config.region": ["Pick a region."] },
			},
		});
		const { result } = renderHook(
			() => {
				const form = useForm<{ baseBranch: string }>({ defaultValues: { baseBranch: "" } });
				const mutation = useActionMutation(action, {
					invalidates: [],
					form: {
						instance: form,
						fields: ["baseBranch"],
						keys: (key) => (key === "config.base_branch" ? "baseBranch" : undefined),
					},
				});
				return { mutation, errors: form.formState.errors };
			},
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutation.mutateAsync(undefined).catch(() => {});
		});
		await waitFor(() => expect(result.current.errors.baseBranch?.message).toBe("No such branch."));
		expect(result.current.errors.root?.server?.message).toBe("Pick a region.");
		expect(notify.problem).not.toHaveBeenCalled();
	});

	it("puts the result's own sentence in the root error when it names no field", async () => {
		const { wrapper } = setup();
		const action = async (): Promise<ActionResult<string>> => ({
			ok: false,
			error: { kind: "validation", message: "The request was malformed.", fields: {} },
		});
		const { result } = renderHook(
			() => {
				const form = useForm<{ name: string }>({ defaultValues: { name: "" } });
				const mutation = useActionMutation(action, { invalidates: [], form: { instance: form, fields: ["name"] } });
				return { mutation, errors: form.formState.errors };
			},
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutation.mutateAsync(undefined).catch(() => {});
		});
		await waitFor(() => expect(result.current.errors.root?.server?.message).toBe("The request was malformed."));
	});

	it("puts the summary sentence in the root error when a validation result names no field (#6755)", async () => {
		const { wrapper } = setup();
		const action = async (): Promise<ActionResult<string>> => ({
			ok: false,
			error: { kind: "validation", message: "Check the highlighted fields.", fields: {} },
		});
		const { result } = renderHook(
			() => {
				const form = useForm<{ name: string }>({ defaultValues: { name: "" } });
				const mutation = useActionMutation(action, {
					invalidates: [],
					form: { instance: form, fields: ["name"] },
				});
				return { mutation, errors: form.formState.errors };
			},
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutation.mutateAsync(undefined).catch(() => {});
		});
		await waitFor(() =>
			expect(result.current.errors.root?.server?.message).toBe("Check the highlighted fields."),
		);
		expect(notify.problem).not.toHaveBeenCalled();
	});

	it("calls closes(false) on success and not on failure (#6755)", async () => {
		const { wrapper } = setup();
		const closes = vi.fn();
		const good = async (): Promise<ActionResult<string>> => ({ ok: true, data: "x" });
		const { result: a } = renderHook(() => useActionMutation(good, { invalidates: [], closes }), { wrapper });
		await act(() => a.current.mutateAsync(undefined));
		expect(closes).toHaveBeenCalledTimes(1);
		expect(closes).toHaveBeenCalledWith(false);

		closes.mockReset();
		const bad = async (): Promise<ActionResult<string>> => ({ ok: false, error: { kind: "unexpected", ref: "r1" } });
		const { result: b } = renderHook(() => useActionMutation(bad, { invalidates: [], closes }), { wrapper });
		await act(async () => {
			await b.current.mutateAsync(undefined).catch(() => {});
		});
		expect(closes).not.toHaveBeenCalled();
	});

	it("submit ignores a second call made before the first has settled, then accepts one again (#6755)", async () => {
		const { wrapper } = setup();
		let release: (v: ActionResult<string>) => void = () => {};
		const action = vi.fn(() => new Promise<ActionResult<string>>((r) => (release = r)));
		const { result } = renderHook(() => useActionMutation(action, { invalidates: [] }), { wrapper });
		act(() => {
			result.current.submit(undefined);
			result.current.submit(undefined);
		});
		await waitFor(() => expect(result.current.isPending).toBe(true));
		act(() => result.current.submit(undefined));
		expect(action).toHaveBeenCalledTimes(1);
		await act(async () => release({ ok: true, data: "x" }));
		await waitFor(() => expect(result.current.isPending).toBe(false));
		act(() => result.current.submit(undefined));
		await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
	});

	it("Retry on an unexpected failure re-invokes the action with the same variables (#7741)", async () => {
		const { wrapper } = setup();
		const action = vi
			.fn<(name: string) => Promise<ActionResult<string>>>()
			.mockResolvedValueOnce({ ok: false, error: { kind: "unexpected", ref: "r1" } })
			.mockResolvedValueOnce({ ok: true, data: "beta" });
		const onSuccess = vi.fn();
		const { result } = renderHook(() => useActionMutation(action, { invalidates: [], onSuccess }), { wrapper });
		act(() => result.current.submit("beta"));
		await waitFor(() => expect(notify.problem).toHaveBeenCalledTimes(1));
		expect(notify.problem).toHaveBeenCalledWith(UNEXPECTED, RETRY);
		await waitFor(() => expect(result.current.isPending).toBe(false));

		act(() => retryOf(0)());
		await waitFor(() => expect(onSuccess).toHaveBeenCalledWith("beta", "beta"));
		expect(action).toHaveBeenCalledTimes(2);
		expect(action).toHaveBeenNthCalledWith(2, "beta");
		expect(notify.problem).toHaveBeenCalledTimes(1);
	});

	it("offers no Retry where trying again would be refused again or may double-apply (#7741)", async () => {
		const { wrapper } = setup();
		const failures: ActionResult<string>[] = [
			{ ok: false, error: { kind: "conflict", message: "Already exists." } },
			{ ok: false, error: { kind: "forbidden", message: "Not allowed." } },
			{ ok: false, error: { kind: "not-found", message: "Gone." } },
			{ ok: false, error: { kind: "validation", message: "Check the name.", fields: {} } },
			{ ok: false, error: { kind: "entitlement", message: "A Pro feature.", feature: "teams" } },
		];
		for (const failure of failures) {
			const { result } = renderHook(() => useActionMutation(async () => failure, { invalidates: [] }), { wrapper });
			await act(async () => {
				await result.current.mutateAsync(undefined).catch(() => {});
			});
		}
		// A call that was sent and got no answer may already have applied.
		const unanswered = async (): Promise<ActionResult<string>> => {
			throw new TypeError("Failed to fetch");
		};
		const { result } = renderHook(() => useActionMutation(unanswered, { invalidates: [] }), { wrapper });
		await act(async () => {
			await result.current.mutateAsync(undefined).catch(() => {});
		});
		expect(notify.problem).toHaveBeenCalledTimes(failures.length + 1);
		notify.problem.mock.calls.forEach((_, index) => expect(problemOptions(index).retry).toBeUndefined());
	});

	it("offers no Retry while offline, and the next attempt once online calls the action (#7741, #10094)", async () => {
		const { wrapper } = setup();
		online = false;
		const action = vi.fn(async (name: string): Promise<ActionResult<string>> => ({ ok: true, data: name }));
		const { result } = renderHook(() => useActionMutation(action, { invalidates: [] }), { wrapper });
		act(() => result.current.submit("alpha"));
		await waitFor(() => expect(notify.problem).toHaveBeenCalledWith(OFFLINE, expect.anything()));
		expect(problemOptions().retry).toBeUndefined();
		await waitFor(() => expect(result.current.isPending).toBe(false));
		expect(action).not.toHaveBeenCalled();

		online = true;
		act(() => result.current.submit("alpha"));
		await waitFor(() => expect(action).toHaveBeenCalledWith("alpha"));
	});
});

describe("useActionMutation outcome (#10094)", () => {
	it("shows nothing for a result the screen shows, and nothing without a declared outcome", async () => {
		const { wrapper } = setup();
		const good = async (): Promise<ActionResult<string>> => ({ ok: true, data: "x" });
		const { result: a } = renderHook(
			() => useActionMutation(good, { invalidates: [], outcome: { on: "screen" } }),
			{ wrapper },
		);
		await act(() => a.current.mutateAsync(undefined));
		const { result: b } = renderHook(() => useActionMutation(good, { invalidates: [] }), { wrapper });
		await act(() => b.current.mutateAsync(undefined));
		expect(notify.done).not.toHaveBeenCalled();
		expect(notify.undoable).not.toHaveBeenCalled();
	});

	it("toasts an off-screen result with its subject and View", async () => {
		const { wrapper } = setup();
		const invite = async (email: string): Promise<ActionResult<{ id: string }>> => ({ ok: true, data: { id: email } });
		const { result } = renderHook(
			() =>
				useActionMutation(invite, {
					invalidates: [],
					subject: (email) => `invite:${email}`,
					outcome: {
						on: "elsewhere",
						say: (_data, email) => `${email} invited`,
						view: (data) => ({ href: `/acme/settings/members?invite=${data.id}` }),
					},
				}),
			{ wrapper },
		);
		await act(() => result.current.mutateAsync("maya@acme.dev"));
		expect(notify.done).toHaveBeenCalledWith("maya@acme.dev invited", {
			subject: "invite:maya@acme.dev",
			view: { href: "/acme/settings/members?invite=maya@acme.dev" },
		});
	});

	it("offers Undo for a removal, whose undo is the caller's server reversal", async () => {
		const { wrapper } = setup();
		const remove = async (id: string): Promise<ActionResult<{ id: string }>> => ({ ok: true, data: { id } });
		const restore = vi.fn<(id: string) => Promise<ActionResult<null>>>().mockResolvedValue({ ok: true, data: null });
		const { result } = renderHook(
			() =>
				useActionMutation(remove, {
					invalidates: [],
					subject: (id) => `recipient:${id}`,
					outcome: { on: "undoable", say: () => "Recipient removed", undo: (data) => restore(data.id) },
				}),
			{ wrapper },
		);
		await act(() => result.current.mutateAsync("r1"));
		expect(notify.undoable).toHaveBeenCalledWith("Recipient removed", { subject: "recipient:r1", undo: expect.any(Function) });
		const options: unknown = notify.undoable.mock.calls[0]?.[1];
		if (typeof options !== "object" || options === null || !("undo" in options) || typeof options.undo !== "function") {
			throw new Error("no undo");
		}
		await act(async () => {
			if (typeof options.undo === "function") await options.undo();
		});
		expect(restore).toHaveBeenCalledWith("r1");
	});

	it("drives an explicit-save form's inline status: Saving…, Saved, or the failure, and no toast", async () => {
		const { wrapper } = setup();
		// One resolver per call: the mutation function starts after onMutate, a tick after mutate().
		const calls: Array<(v: ActionResult<string>) => void> = [];
		const save = () => new Promise<ActionResult<string>>((r) => calls.push(r));
		const { result } = renderHook(
			() => {
				const status = useInlineStatus();
				const mutation = useActionMutation(save, { invalidates: [], outcome: { on: "inline", status } });
				return { status, mutation };
			},
			{ wrapper },
		);
		act(() => result.current.mutation.mutate(undefined));
		await waitFor(() => expect(result.current.status.state).toBe("pending"));
		await waitFor(() => expect(calls).toHaveLength(1));
		await act(async () => calls[0]?.({ ok: true, data: "x" }));
		await waitFor(() => expect(result.current.status.state).toBe("saved"));

		act(() => result.current.mutation.mutate(undefined));
		await waitFor(() => expect(calls).toHaveLength(2));
		await act(async () => calls[1]?.({ ok: false, error: { kind: "unexpected", ref: "r9" } }));
		await waitFor(() => expect(result.current.status).toMatchObject({ state: "failed", message: UNEXPECTED }));
		expect(notify.problem).not.toHaveBeenCalled();
		expect(notify.done).not.toHaveBeenCalled();
	});

	it("puts a failure in the dialog's region, with Retry and the reference, instead of a toast", async () => {
		const { wrapper } = setup();
		const bad = async (): Promise<ActionResult<string>> => ({ ok: false, error: { kind: "unexpected", ref: "R-7F3K9Q" } });
		const { result } = renderHook(
			() => {
				const region = useRegionNotice();
				const mutation = useActionMutation(bad, { invalidates: [], region, outcome: { on: "screen" } });
				return { region, mutation };
			},
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutation.mutateAsync(undefined).catch(() => {});
		});
		await waitFor(() =>
			expect(result.current.region.problem).toMatchObject({ say: UNEXPECTED, reference: "R-7F3K9Q", retry: expect.any(Function) }),
		);
		expect(notify.problem).not.toHaveBeenCalled();
	});

	it("names the reversal on screen when the caller says how (failureSay)", async () => {
		const { client, wrapper } = setup();
		const bad = async (): Promise<ActionResult<string>> => ({ ok: false, error: { kind: "unexpected", ref: "r" } });
		const { result } = renderHook(
			() =>
				useActionMutation(bad, {
					invalidates: [KEY],
					optimistic: [{ key: KEY, update: () => ["on"] }],
					outcome: { on: "screen" },
					failureSay: () => "Couldn't turn on auto-heal for api-prod. It's off again.",
				}),
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutateAsync(undefined).catch(() => {});
		});
		expect(client.getQueryData(KEY)).toEqual(["alpha"]);
		expect(notify.problem).toHaveBeenCalledWith("Couldn't turn on auto-heal for api-prod. It's off again.", RETRY);
	});

	it("calls a rejected call made while the server runs a newer build stale-client, not network", async () => {
		const { wrapper } = setup();
		markVersionSkew(true);
		const action = async (): Promise<ActionResult<string>> => {
			throw new TypeError("Failed to fetch");
		};
		const { result } = renderHook(() => useActionMutation(action, { invalidates: [], outcome: { on: "screen" } }), { wrapper });
		await act(async () => {
			await result.current.mutateAsync(undefined).catch(() => {});
		});
		await waitFor(() => expect(result.current.error?.error).toEqual({ kind: "stale-client" }));
		expect(notify.problem).toHaveBeenCalledWith(STALE, expect.anything());
		expect(problemOptions().retry).toBeUndefined();
	});

	it("re-raises a repeat failure on the same subject, so the toast is replaced rather than doubled", async () => {
		const { wrapper } = setup();
		const bad = async (): Promise<ActionResult<string>> => ({ ok: false, error: { kind: "unexpected", ref: "r" } });
		const { result } = renderHook(
			() => useActionMutation(bad, { invalidates: [], subject: (id: string) => `policy:${id}`, outcome: { on: "screen" } }),
			{ wrapper },
		);
		await act(async () => {
			await result.current.mutateAsync("p1").catch(() => {});
		});
		await act(async () => {
			await result.current.mutateAsync("p1").catch(() => {});
		});
		expect(problemOptions(0).subject).toBe("policy:p1");
		expect(problemOptions(1).subject).toBe("policy:p1");
	});
});
