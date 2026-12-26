// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6761 — the console's one confirmation owns three things its callers used to wire by hand:
// the pending state, closing when the action has succeeded, and staying open when it has not.
//
// Each is asserted for both forms the confirmed action can take — a contract mutation, and a plain
// function — because a caller picks one and must get the same dialog either way. The `destroy`
// severity is asserted from the outside too: the primary button does nothing until the resource's
// name has been typed.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("sonner", () => ({ toast }));

import { ConfirmAction, type ConfirmSeverity, focusReturnTarget } from "@/components/confirm/confirm-action";
import type { ActionResult } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";

interface DeleteInput {
	id: string;
}
type DeleteAction = (input: DeleteInput) => Promise<ActionResult<DeleteInput>>;

/** A promise settled by the test, so the in-flight state can be looked at. */
function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	let reject: (reason: unknown) => void = () => {};
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Renders under a fresh QueryClient, which the mutation contract reads. */
function Wrapper({ children }: { children: ReactNode }) {
	const [client] = useState(
		() =>
			new QueryClient({
				defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
			}),
	);
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** The dialog over a contract mutation, open from the start; `onOpenChange` is reported. */
function MutationHarness({
	action,
	variables,
	onOpenChange,
	severity = { level: "confirm" },
}: {
	action: DeleteAction;
	variables: DeleteInput | null;
	onOpenChange: (open: boolean) => void;
	severity?: ConfirmSeverity;
}) {
	const [open, setOpen] = useState(true);
	const mutation = useActionMutation(action, { invalidates: [] });
	return (
		<ConfirmAction
			open={open}
			onOpenChange={(next) => {
				onOpenChange(next);
				setOpen(next);
			}}
			title="Delete channel?"
			description="This cannot be undone."
			confirmLabel="Delete channel"
			pendingLabel="Deleting…"
			severity={severity}
			mutation={mutation}
			variables={variables}
		/>
	);
}

/** The dialog over a plain function, open from the start; `onOpenChange` is reported. */
function RunHarness({
	run,
	onOpenChange,
}: {
	run: () => unknown;
	onOpenChange: (open: boolean) => void;
}) {
	const [open, setOpen] = useState(true);
	return (
		<ConfirmAction
			open={open}
			onOpenChange={(next) => {
				onOpenChange(next);
				setOpen(next);
			}}
			title="Remove the logo?"
			description="This cannot be undone."
			confirmLabel="Remove logo"
			pendingLabel="Removing…"
			severity={{ level: "confirm" }}
			run={run}
		/>
	);
}

beforeEach(() => {
	toast.success.mockReset();
	toast.error.mockReset();
});

describe("ConfirmAction over a contract mutation", () => {
	it("is pending while the action runs, and closes when it has succeeded", async () => {
		const user = userEvent.setup();
		const answer = deferred<ActionResult<DeleteInput>>();
		const action = vi.fn<DeleteAction>(() => answer.promise);
		const onOpenChange = vi.fn();
		render(<MutationHarness action={action} variables={{ id: "c-1" }} onOpenChange={onOpenChange} />, {
			wrapper: Wrapper,
		});

		await user.click(screen.getByRole("button", { name: "Delete channel" }));

		const busy = await screen.findByRole("button", { name: "Deleting…" });
		expect(busy).toBeDisabled();
		expect(busy).toHaveAttribute("aria-busy", "true");
		expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
		expect(action).toHaveBeenCalledWith({ id: "c-1" });
		expect(onOpenChange).not.toHaveBeenCalled();

		answer.resolve({ ok: true, data: { id: "c-1" } });
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
	});

	it("cannot be dismissed while the action runs", async () => {
		const user = userEvent.setup();
		const answer = deferred<ActionResult<DeleteInput>>();
		const onOpenChange = vi.fn();
		render(
			<MutationHarness
				action={() => answer.promise}
				variables={{ id: "c-1" }}
				onOpenChange={onOpenChange}
			/>,
			{ wrapper: Wrapper },
		);

		await user.click(screen.getByRole("button", { name: "Delete channel" }));
		await screen.findByRole("button", { name: "Deleting…" });
		await user.keyboard("{Escape}");

		expect(onOpenChange).not.toHaveBeenCalled();
		expect(screen.getByRole("alertdialog")).toBeInTheDocument();
		answer.resolve({ ok: true, data: { id: "c-1" } });
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
	});

	it("stays open when the action is refused, and can be confirmed again", async () => {
		const user = userEvent.setup();
		const action = vi.fn<DeleteAction>(async () => ({
			ok: false,
			error: { kind: "conflict", message: "A policy still routes here." },
		}));
		const onOpenChange = vi.fn();
		render(<MutationHarness action={action} variables={{ id: "c-1" }} onOpenChange={onOpenChange} />, {
			wrapper: Wrapper,
		});

		await user.click(screen.getByRole("button", { name: "Delete channel" }));
		await waitFor(() => expect(toast.error).toHaveBeenCalledWith("A policy still routes here."));

		expect(onOpenChange).not.toHaveBeenCalled();
		expect(screen.getByRole("alertdialog")).toBeInTheDocument();
		const again = await screen.findByRole("button", { name: "Delete channel" });
		await waitFor(() => expect(again).toBeEnabled());
		await user.click(again);
		await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
	});

	it("does nothing while there is nothing to act on", async () => {
		const user = userEvent.setup();
		const action = vi.fn<DeleteAction>(async (input) => ({ ok: true, data: input }));
		const onOpenChange = vi.fn();
		render(<MutationHarness action={action} variables={null} onOpenChange={onOpenChange} />, {
			wrapper: Wrapper,
		});

		await user.click(screen.getByRole("button", { name: "Delete channel" }));

		expect(action).not.toHaveBeenCalled();
		expect(onOpenChange).not.toHaveBeenCalled();
	});

	it("Cancel closes it without running the action", async () => {
		const user = userEvent.setup();
		const action = vi.fn<DeleteAction>(async (input) => ({ ok: true, data: input }));
		const onOpenChange = vi.fn();
		render(<MutationHarness action={action} variables={{ id: "c-1" }} onOpenChange={onOpenChange} />, {
			wrapper: Wrapper,
		});

		await user.click(screen.getByRole("button", { name: "Cancel" }));

		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(action).not.toHaveBeenCalled();
	});
});

describe("ConfirmAction over a plain function", () => {
	it("closes at once when the function is done on return", async () => {
		const user = userEvent.setup();
		const run = vi.fn();
		const onOpenChange = vi.fn();
		render(<RunHarness run={run} onOpenChange={onOpenChange} />);

		await user.click(screen.getByRole("button", { name: "Remove logo" }));

		expect(run).toHaveBeenCalledTimes(1);
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("is pending until the promise resolves, then closes", async () => {
		const user = userEvent.setup();
		const work = deferred<boolean>();
		const run = vi.fn(() => work.promise);
		const onOpenChange = vi.fn();
		render(<RunHarness run={run} onOpenChange={onOpenChange} />);

		await user.click(screen.getByRole("button", { name: "Remove logo" }));

		expect(await screen.findByRole("button", { name: "Removing…" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
		expect(onOpenChange).not.toHaveBeenCalled();

		work.resolve(true);
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("stays open when the promise resolves false", async () => {
		const user = userEvent.setup();
		const run = vi.fn(async () => false);
		const onOpenChange = vi.fn();
		render(<RunHarness run={run} onOpenChange={onOpenChange} />);

		await user.click(screen.getByRole("button", { name: "Remove logo" }));

		const again = await screen.findByRole("button", { name: "Remove logo" });
		await waitFor(() => expect(again).toBeEnabled());
		expect(run).toHaveBeenCalledTimes(1);
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(screen.getByRole("alertdialog")).toBeInTheDocument();
	});

	it("stays open when the promise rejects", async () => {
		const user = userEvent.setup();
		const work = deferred<boolean>();
		const run = vi.fn(() => work.promise);
		const onOpenChange = vi.fn();
		render(<RunHarness run={run} onOpenChange={onOpenChange} />);

		await user.click(screen.getByRole("button", { name: "Remove logo" }));
		await screen.findByRole("button", { name: "Removing…" });
		work.reject(new Error("offline"));

		const again = await screen.findByRole("button", { name: "Remove logo" });
		await waitFor(() => expect(again).toBeEnabled());
		expect(onOpenChange).not.toHaveBeenCalled();
	});
});

describe("ConfirmAction at the destroy severity", () => {
	const severity: ConfirmSeverity = {
		level: "destroy",
		subject: "staging",
		consequences: ["The environment record", "Its staged configuration"],
	};

	it("lists what goes and keeps the button disabled until the name is typed", async () => {
		const user = userEvent.setup();
		const action = vi.fn<DeleteAction>(async (input) => ({ ok: true, data: input }));
		const onOpenChange = vi.fn();
		render(
			<MutationHarness
				action={action}
				variables={{ id: "env-1" }}
				onOpenChange={onOpenChange}
				severity={severity}
			/>,
			{ wrapper: Wrapper },
		);

		expect(screen.getByText("The environment record")).toBeInTheDocument();
		expect(screen.getByText("Its staged configuration")).toBeInTheDocument();
		const confirm = screen.getByRole("button", { name: "Delete channel" });
		expect(confirm).toBeDisabled();

		const field = screen.getByRole("textbox", { name: /type staging to confirm/i });
		await user.type(field, "stagin");
		expect(confirm).toBeDisabled();
		expect(action).not.toHaveBeenCalled();

		await user.type(field, "g");
		await waitFor(() => expect(confirm).toBeEnabled());
		await user.click(confirm);

		await waitFor(() => expect(action).toHaveBeenCalledWith({ id: "env-1" }));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
	});

	// Beta run 2026-12-21: "Deploy a plan that destroys resources?" listed a node group address with
	// no space in it, the dialog scrolled sideways, and Cancel and Deploy left the screen. jsdom does no
	// layout, so what is pinned is the CSS contract that prevents it: the address may break anywhere,
	// the dialog cannot scroll sideways, and a long list scrolls in its own region above the actions.
	it("a long resource address wraps inside the dialog, and the actions stay outside the list's scroll", () => {
		const address =
			'module.eks[0].module.eks.module.eks_managed_node_group["eks_workers"].aws_eks_node_group.this[0]';
		const consequences = [
			`Replaces node group (${address})`,
			...Array.from({ length: 6 }, (_, i) => `Replaces policy ${i} (module.eks[0].aws_iam_policy.p${i})`),
		];
		render(
			<MutationHarness
				action={async (input) => ({ ok: true, data: input })}
				variables={{ id: "env-1" }}
				onOpenChange={vi.fn()}
				severity={{ level: "destroy", subject: "production", consequences }}
			/>,
			{ wrapper: Wrapper },
		);

		const dialog = screen.getByRole("alertdialog");
		expect(dialog.className).toContain("overflow-x-hidden");
		expect(dialog.className).toContain("wrap-anywhere");

		const item = screen.getByText(`Replaces node group (${address})`);
		expect(item.tagName).toBe("LI");
		expect(item.className).toContain("wrap-anywhere");
		expect(item.className).toContain("min-w-0");

		const list = screen.getByRole("region", { name: "What this does" });
		expect(list.className).toContain("overflow-y-auto");
		expect(list.className).toContain("max-h-[40dvh]");
		expect(list).toHaveAttribute("tabindex", "0");
		// Cancel and the confirm button are siblings of the list's region, never inside its scroll.
		for (const name of ["Cancel", "Delete channel"]) {
			const button = within(dialog).getByRole("button", { name });
			expect(list.contains(button)).toBe(false);
		}
	});

	it("stays disabled for a resource with no name", () => {
		render(
			<MutationHarness
				action={async (input) => ({ ok: true, data: input })}
				variables={{ id: "env-1" }}
				onOpenChange={vi.fn()}
				severity={{ level: "destroy", subject: "", consequences: [] }}
			/>,
			{ wrapper: Wrapper },
		);

		expect(screen.getByRole("button", { name: "Delete channel" })).toBeDisabled();
	});
});

// #10094, the confirmation ladder: rung 2 types the subject with no list, and focus opens on Cancel
// for a yes/no question, on the field for a typed one, and returns to the opener on close.
describe("ConfirmAction at the typed rung", () => {
	it("asks for the name with no consequence list, and opens on the field", async () => {
		const user = userEvent.setup();
		const action = vi.fn<DeleteAction>(async (input) => ({ ok: true, data: input }));
		render(
			<MutationHarness
				action={action}
				variables={{ id: "p-1" }}
				onOpenChange={vi.fn()}
				severity={{ level: "typed", subject: "okta" }}
			/>,
			{ wrapper: Wrapper },
		);
		expect(document.querySelector('[data-slot="confirm-consequences"]')).toBeNull();
		const confirm = screen.getByRole("button", { name: "Delete channel" });
		expect(confirm).toBeDisabled();
		const field = screen.getByRole("textbox");
		await waitFor(() => expect(field).toHaveFocus());
		await user.type(field, "okta");
		expect(confirm).toBeEnabled();
	});
});

describe("ConfirmAction focus", () => {
	it("a yes/no question opens on Cancel, never on the destructive button", async () => {
		render(<RunHarness run={vi.fn()} onOpenChange={vi.fn()} />);
		await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus());
	});

	it("returns focus to the opener, else to the menu's button when the opener unmounted", () => {
		const opener = document.createElement("button");
		const menuButton = document.createElement("button");
		document.body.append(opener, menuButton);
		expect(focusReturnTarget({ trigger: opener, menuButton })).toBe(opener);
		opener.remove();
		expect(focusReturnTarget({ trigger: opener, menuButton })).toBe(menuButton);
		menuButton.remove();
		expect(focusReturnTarget({ trigger: opener, menuButton })).toBe(true);
	});

	it("gives focus back to the button that opened it when Cancel closes it", async () => {
		const user = userEvent.setup();
		/** A trigger that opens the dialog, as a page does. */
		function Opener() {
			const [open, setOpen] = useState(false);
			return (
				<>
					<button type="button" onClick={() => setOpen(true)}>
						Remove logo…
					</button>
					<ConfirmAction
						open={open}
						onOpenChange={setOpen}
						title="Remove the logo?"
						description="This can't be undone."
						confirmLabel="Remove logo"
						severity={{ level: "confirm" }}
						run={vi.fn()}
					/>
				</>
			);
		}
		render(<Opener />);
		const trigger = screen.getByRole("button", { name: "Remove logo…" });
		await user.click(trigger);
		await user.click(await screen.findByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(trigger).toHaveFocus());
	});
});
