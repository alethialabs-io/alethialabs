// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Describe it" (create-project SPEC §1 DESCRIBE, mockup states describe-*): one test per state.
//   empty     the composer, its hint and the three examples;
//   invalid   Fill in with nothing typed says so in place and asks nothing;
//   filling   "Reading your description and the catalog…" with Stop; Stop drops the answer;
//   question  one question with radio choices; picking one fills in with that answer;
//   filled    "Filled in: …", the components with why each is there, the validator foot, and Undo;
//   error     no AI turn — usage spent (with the date), AI not turned on, or paused — each in its own
//             words, with "Use a template" and "Start blank"; the text is kept.
// Plus: Ctrl + Enter fills in, and a description the assistant cannot read as a project is invalid.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { FormProvider, useForm } from "react-hook-form";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateProjectValues } from "@/components/create-project/create-project.wizard";
import type { FoundPricing, FoundRow } from "@/components/create-project/found-table";

const { proposeCreate } = vi.hoisted(() => ({ proposeCreate: vi.fn() }));
vi.mock("@/app/server/actions/scanner", () => ({
	proposeCreate: (...args: unknown[]) => proposeCreate(...args),
}));

const { DescribeField } = await import("@/components/create-project/describe-field");
const { Database } = await import("lucide-react");

const PROPOSAL = "00000000-0000-4000-8000-0000000000ee";

/** What the screen hands the field once filled: one database, unpriced. */
const FOUND: { rows: FoundRow[]; pricing: FoundPricing } = {
	rows: [
		{
			key: "database:checkout-db",
			icon: Database,
			kind: "Database",
			name: "checkout-db",
			shape: "Postgres 16",
			foundIn: "a Postgres database",
			quoted: true,
			reasons: "a Postgres database",
			monthly: null,
		},
	],
	pricing: { state: "unpriced" },
};

/** The handlers the screen passes, recorded. */
const handlers = {
	onFilled: vi.fn(),
	onUndo: vi.fn(),
	onUseTemplate: vi.fn(),
	onStartBlank: vi.fn(),
	onAskingChange: vi.fn(),
};

/** A create form holding `description` and `proposalId`, with the field in it. */
function Harness({ description = "", proposalId = "", children }: { description?: string; proposalId?: string; children?: ReactNode }) {
	const form = useForm<CreateProjectValues>({
		defaultValues: {
			source: "describe",
			name: "my-project",
			provider: "aws",
			identityId: "",
			region: "eu-west-1",
			repos: [],
			description,
			proposalId,
		},
	});
	return (
		<FormProvider {...form}>
			<DescribeField
				found={proposalId === "" ? null : FOUND}
				restoring={false}
				filledRegion={false}
				checked
				pending={false}
				{...handlers}
			/>
			{children}
		</FormProvider>
	);
}

/** Renders the harness inside a query client. */
function renderField(props: { description?: string; proposalId?: string } = {}) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<Harness {...props} />
		</QueryClientProvider>,
	);
}

/** The composer. */
const composer = () => screen.getByRole("textbox", { name: "Describe what this project runs" });

beforeEach(() => {
	vi.clearAllMocks();
});

describe("DescribeField", () => {
	it("empty: the composer, its hint, Fill in and the three examples", async () => {
		const user = userEvent.setup();
		renderField();
		expect(composer()).toHaveAttribute(
			"placeholder",
			"What should this project run? Name the services, data and anything it must not cost.",
		);
		expect(screen.getByText("Ctrl + Enter fills in. Each Fill in uses one AI turn.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Fill in" })).toBeEnabled();
		const examples = screen.getByRole("group", { name: "Examples" });
		expect(examples).toHaveTextContent("An API with Postgres and Redis");
		expect(examples).toHaveTextContent("A RAG backend on CPU nodes");
		expect(examples).toHaveTextContent("Three services from a monorepo");
		await user.click(screen.getByRole("button", { name: "A RAG backend on CPU nodes" }));
		expect(composer()).toHaveValue("A RAG backend on CPU nodes");
	});

	it("invalid: Fill in with nothing typed says so in place and asks nothing", async () => {
		const user = userEvent.setup();
		renderField();
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		expect(screen.getByRole("alert")).toHaveTextContent("Describe what the project runs, or pick another way to start.");
		expect(composer()).toHaveAttribute("aria-invalid", "true");
		expect(proposeCreate).not.toHaveBeenCalled();
	});

	it("filling: says it is reading, offers Stop, and Stop drops the answer", async () => {
		let answer: (value: unknown) => void = () => undefined;
		proposeCreate.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
		const user = userEvent.setup();
		renderField({ description: "An API with Postgres" });
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		expect(await screen.findByText("Reading your description…")).toBeInTheDocument();
		expect(screen.getByText("Stop drops the answer; the turn is still used.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Fill in" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Stop" }));
		expect(screen.getByRole("button", { name: "Fill in" })).toBeInTheDocument();
		answer({
			ok: true,
			data: { kind: "question", question: { text: "Which?", choices: [{ label: "A", answer: "a" }, { label: "B", answer: "b" }] } },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(screen.queryByText("Which?")).toBeNull();
		expect(handlers.onFilled).not.toHaveBeenCalled();
	});

	it("question: one question with radio choices; picking one fills in with that answer", async () => {
		proposeCreate.mockResolvedValueOnce({
			ok: true,
			data: {
				kind: "question",
				question: {
					text: "Should the database be a single Postgres instance, or Aurora with a reader?",
					choices: [
						{ label: "Postgres 16, one instance", answer: "A single Postgres 16 instance." },
						{ label: "Aurora Postgres, writer + reader", answer: "Aurora Postgres with a reader." },
					],
				},
			},
		});
		const user = userEvent.setup();
		renderField({ description: "An API with Postgres" });
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		const group = await screen.findByRole("group", { name: "The assistant's question" });
		expect(group).toHaveTextContent("Should the database be a single Postgres instance, or Aurora with a reader?");
		expect(handlers.onAskingChange).toHaveBeenLastCalledWith(true);
		expect(screen.getByRole("button", { name: "Fill in again" })).toBeInTheDocument();

		proposeCreate.mockResolvedValueOnce({ ok: true, data: { kind: "unclear" } });
		await user.click(screen.getByRole("radio", { name: "Aurora Postgres, writer + reader" }));
		expect(proposeCreate).toHaveBeenLastCalledWith({ prompt: "An API with Postgres", answer: "Aurora Postgres with a reader." });
	});

	it("filled: tells the screen, then shows what was filled in with why, the validator foot and Undo", async () => {
		const filled = { kind: "filled", proposalId: PROPOSAL, name: "checkout", area: null, areaQuote: null, checked: true, changeset: {} };
		proposeCreate.mockResolvedValueOnce({ ok: true, data: filled });
		const user = userEvent.setup();
		renderField({ description: "An API with Postgres" });
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		await waitFor(() => expect(handlers.onFilled).toHaveBeenCalledWith(filled));
	});

	it("filled card: the components, their reasons quoted, the validator foot, and Undo", async () => {
		const user = userEvent.setup();
		renderField({ description: "An API with Postgres", proposalId: PROPOSAL });
		expect(screen.getByText("Filled in: the name and 1 component")).toBeInTheDocument();
		expect(screen.getByRole("columnheader", { name: "Why" })).toBeInTheDocument();
		expect(screen.getByText("“a Postgres database”")).toBeInTheDocument();
		expect(
			screen.getByText(
				"The proposed components pass the board's design check. They open on Architecture as proposed changes.",
			),
		).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Fill in again" })).toBeInTheDocument();
		expect(screen.queryByRole("group", { name: "Examples" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Undo" }));
		expect(handlers.onUndo).toHaveBeenCalledTimes(1);
	});

	it("error: out of AI usage says until when, offers a template, and keeps the text", async () => {
		proposeCreate.mockResolvedValueOnce({
			ok: true,
			data: { kind: "out_of_ai", reason: "used", resetAt: "2027-01-02T12:00:00.000Z" },
		});
		const user = userEvent.setup();
		renderField({ description: "An API with Postgres" });
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		const notice = await screen.findByText(
			/The assistant is out of AI usage until .*2027.*Start from a template or a blank project instead; nothing you typed is lost\./,
		);
		expect(notice).toBeInTheDocument();
		// A repository start runs a scan on the same AI budget, so it is not offered.
		expect(notice).not.toHaveTextContent(/repository/);
		await user.click(screen.getByRole("button", { name: "Use a template" }));
		expect(handlers.onUseTemplate).toHaveBeenCalledTimes(1);
		await user.click(screen.getByRole("button", { name: "Start blank" }));
		expect(handlers.onStartBlank).toHaveBeenCalledTimes(1);
		expect(composer()).toHaveValue("An API with Postgres");
	});

	it("error without a reset time says so without a date", async () => {
		proposeCreate.mockResolvedValueOnce({ ok: true, data: { kind: "out_of_ai", reason: "used", resetAt: null } });
		const user = userEvent.setup();
		renderField({ description: "An API" });
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		expect(
			await screen.findByText(
				"The assistant is out of AI usage. Start from a template or a blank project instead; nothing you typed is lost.",
			),
		).toBeInTheDocument();
	});

	it("says AI is not turned on, rather than out of usage", async () => {
		proposeCreate.mockResolvedValueOnce({ ok: true, data: { kind: "out_of_ai", reason: "not_enabled", resetAt: null } });
		const user = userEvent.setup();
		renderField({ description: "An API" });
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		expect(
			await screen.findByText(
				"AI is not turned on for this organization. Start from a template or a blank project instead; nothing you typed is lost.",
			),
		).toBeInTheDocument();
	});

	it("says the assistant is paused, rather than out of usage", async () => {
		proposeCreate.mockResolvedValueOnce({ ok: true, data: { kind: "out_of_ai", reason: "paused", resetAt: null } });
		const user = userEvent.setup();
		renderField({ description: "An API" });
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		expect(
			await screen.findByText(
				"The assistant is paused for now. Start from a template or a blank project instead; nothing you typed is lost.",
			),
		).toBeInTheDocument();
	});

	it("a description the assistant cannot read as a project is said in place", async () => {
		proposeCreate.mockResolvedValueOnce({ ok: true, data: { kind: "unclear" } });
		const user = userEvent.setup();
		renderField({ description: "hello" });
		await user.click(screen.getByRole("button", { name: "Fill in" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Describe what the project runs, or pick another way to start.");
	});

	it("Ctrl + Enter fills in", async () => {
		proposeCreate.mockResolvedValueOnce({ ok: true, data: { kind: "unclear" } });
		const user = userEvent.setup();
		renderField({ description: "An API" });
		await user.click(composer());
		await user.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(proposeCreate).toHaveBeenCalledWith({ prompt: "An API" }));
	});
});
