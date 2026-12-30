"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Describe it" (create-project SPEC §1 DESCRIBE, §2, CP-01): the person writes what the project runs
// and Fill in asks the assistant (`proposeCreate`) to fill in the form from it.
//
//   empty ─Fill in─► filling ─► filled | question ─answer─► filled
//     └─(no text)─► invalid          └─► out of AI usage (nothing typed is lost)
//
// The text and the proposal id live in the create form (react-hook-form, the wizard's draft), so a
// reload keeps both. What the form takes from a fill — the name, the region — is the screen's to
// apply (`onFilled`), as is Undo, because only the screen knows what the form held before.

import { formatDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { InlineStatus } from "@repo/ui/inline-status";
import { Notice } from "@repo/ui/notice";
import { Skeleton } from "@repo/ui/skeleton";
import { Textarea } from "@repo/ui/textarea";
import { cn } from "@repo/ui/utils";
import { RotateCcw, Sparkles } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { useFormContext, useWatch } from "react-hook-form";

import { proposeCreate } from "@/app/server/actions/scanner";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import {
	DESCRIBE_MAX_CHARS,
	type DescribeQuestion,
	type ProposeCreateOutcome,
} from "@/lib/scanner/describe-contract";

import type { CreateProjectValues } from "./create-project.wizard";
import { type FoundPricing, type FoundRow, FoundTable } from "./found-table";

/** A fill's answer when the description was turned into a proposal. */
export type FilledOutcome = Extract<ProposeCreateOutcome, { kind: "filled" }>;

/** The three examples a person can start from, by their message key. */
const EXAMPLES = ["api", "rag", "monorepo"] as const;

/** What one Fill in sends: the text, the answer to the question when there is one, and which fill it is. */
interface FillVariables {
	readonly prompt: string;
	readonly answer?: string;
	/** Bumped by Stop and by each new fill; an answer for an older fill is dropped. */
	readonly generation: number;
}

export interface DescribeFieldProps {
	/** What the filled card lists: the proposal's components, shaped and priced; null until filled. */
	readonly found: { rows: FoundRow[]; pricing: FoundPricing } | null;
	/** True while a proposal restored from the draft is read again. */
	readonly restoring: boolean;
	/** Whether the fill set the region, so the card says so. */
	readonly filledRegion: boolean;
	/** Whether the board's design validator accepted the proposal (the card's foot says so). */
	readonly checked: boolean;
	/** A fill answered with a proposal: the screen applies it to the form. */
	readonly onFilled: (filled: FilledOutcome) => void;
	/** Undo: the screen puts the form back as it was before Fill in. */
	readonly onUndo: () => void;
	/** "Use a template", offered when the assistant is out of AI usage. */
	readonly onUseTemplate: () => void;
	/** Told whether the assistant's question is waiting for an answer (the footer says so). */
	readonly onAskingChange: (asking: boolean) => void;
	/** The create is being sent: nothing here can be pressed. */
	readonly pending: boolean;
}

/** The composer, its one question, its failures, and the filled summary with Undo. */
export function DescribeField({
	found,
	restoring,
	filledRegion,
	checked,
	onFilled,
	onUndo,
	onUseTemplate,
	onAskingChange,
	pending,
}: DescribeFieldProps) {
	const t = useTranslations("projects.create.describe");
	const form = useFormContext<CreateProjectValues>();
	const description = useWatch<CreateProjectValues, "description">({ name: "description" });
	const proposalId = useWatch<CreateProjectValues, "proposalId">({ name: "proposalId" });
	const error = form.formState.errors.description?.message;
	const [question, setQuestion] = useState<DescribeQuestion | null>(null);
	const [picked, setPicked] = useState<string | null>(null);
	const [outOfAi, setOutOfAi] = useState<{ resetAt: string | null } | null>(null);
	const generation = useRef(0);

	/** Shows the question (or takes it away), telling the screen so its footer can say what to do. */
	const ask = (next: DescribeQuestion | null) => {
		setQuestion(next);
		setPicked(null);
		onAskingChange(next !== null);
	};

	const fill = useActionMutation(
		(variables: FillVariables) =>
			proposeCreate(variables.answer === undefined ? { prompt: variables.prompt } : { prompt: variables.prompt, answer: variables.answer }),
		{
			// What a fill did is drawn right here: the question, the filled card, or the reason it could not.
			outcome: { on: "screen" },
			invalidates: [],
			form: { instance: form, fields: ["description"], keys: { prompt: "description" } },
			onSuccess: (outcome, variables) => {
				if (variables.generation !== generation.current) return;
				if (outcome.kind === "out_of_ai") {
					setOutOfAi({ resetAt: outcome.resetAt });
					return;
				}
				if (outcome.kind === "unclear") {
					form.setError("description", { type: "validate", message: t("empty") }, { shouldFocus: true });
					return;
				}
				if (outcome.kind === "question") {
					ask(outcome.question);
					return;
				}
				ask(null);
				onFilled(outcome);
			},
		},
	);

	/** The description as it would be sent, or null after saying in place why it cannot be. */
	const readyText = (): string | null => {
		const text = form.getValues("description").trim();
		if (text === "") {
			form.setError("description", { type: "validate", message: t("empty") }, { shouldFocus: true });
			return null;
		}
		if (text.length > DESCRIBE_MAX_CHARS) {
			form.setError(
				"description",
				{ type: "validate", message: t("tooLong", { max: DESCRIBE_MAX_CHARS, count: text.length }) },
				{ shouldFocus: true },
			);
			return null;
		}
		return text;
	};

	/** Fill in (or Fill in again): asks the assistant, with the question's answer when one was picked. */
	const start = (answer?: string) => {
		if (pending || fill.isPending) return;
		const prompt = readyText();
		if (prompt === null) return;
		form.clearErrors("description");
		setOutOfAi(null);
		if (answer === undefined) ask(null);
		generation.current += 1;
		fill.mutate({ prompt, answer, generation: generation.current });
	};

	/** Stop: the answer of the fill in flight is dropped when it comes; the form stays as it was. */
	const stop = () => {
		generation.current += 1;
		fill.reset();
	};

	/** An example fills the composer, as if typed. */
	const takeExample = (key: (typeof EXAMPLES)[number]) => {
		form.setValue("description", t(`examples.${key}`), { shouldDirty: true });
		form.clearErrors("description");
	};

	const filling = fill.isPending;
	const filled = proposalId !== "";
	const field = form.register("description");

	return (
		<div className="space-y-3">
			<div
				className={cn(
					"border border-input bg-input-fill shadow-xs focus-within:border-ring",
					error ? "border-destructive" : null,
				)}
			>
				<Textarea
					{...field}
					aria-label={t("label")}
					aria-invalid={error ? true : undefined}
					aria-describedby={error ? "describe-error" : undefined}
					placeholder={t("placeholder")}
					maxLength={DESCRIBE_MAX_CHARS}
					disabled={pending}
					className="min-h-16 border-0 bg-transparent text-ui-lg shadow-none focus-visible:ring-0"
					onKeyDown={(event) => {
						if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
							event.preventDefault();
							start();
						}
					}}
				/>
				<div className="flex flex-wrap items-center gap-2 border-t border-border py-2 pr-2 pl-3">
					{filling ? (
						<>
							<span className="flex-1">
								<InlineStatus state="pending" pendingLabel={t("reading")} />
							</span>
							<Button type="button" variant="ghost" size="sm" onClick={stop}>
								{t("stop")}
							</Button>
						</>
					) : (
						<>
							<span className="flex-1 text-ui-xs text-muted-foreground">{t("hint")}</span>
							<Button
								type="button"
								variant={filled || question ? "outline" : "secondary"}
								size="sm"
								disabled={pending}
								onClick={() => start()}
							>
								<Sparkles aria-hidden="true" />
								{filled || question ? t("fillAgain") : t("fill")}
							</Button>
						</>
					)}
				</div>
				{question && !filling ? (
					<fieldset className="space-y-2 border-t border-border p-3">
						<legend className="sr-only">{t("question")}</legend>
						<p className="text-ui-md text-foreground">{question.text}</p>
						<div className="flex flex-wrap gap-2">
							{question.choices.map((choice) => (
								<label
									key={choice.answer}
									className={cn(
										"cursor-pointer border border-border bg-card px-3 py-1.5 text-ui-md text-muted-foreground transition-colors hover:border-ring has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
										picked === choice.answer && "border-foreground font-medium text-foreground",
									)}
								>
									<input
										type="radio"
										name="describe-answer"
										value={choice.answer}
										checked={picked === choice.answer}
										disabled={pending}
										onChange={() => {
											setPicked(choice.answer);
											start(choice.answer);
										}}
										className="sr-only"
									/>
									{choice.label}
								</label>
							))}
						</div>
					</fieldset>
				) : null}
			</div>

			{error ? (
				<p id="describe-error" role="alert" className="text-ui-sm text-destructive">
					{error}
				</p>
			) : null}

			{outOfAi ? (
				<Notice
					tone="problem"
					raised
					action={{ label: t("useTemplate"), onSelect: onUseTemplate }}
				>
					{outOfAi.resetAt
						? t("outOfAi", { date: formatDate(outOfAi.resetAt, "datetime") })
						: t("outOfAiNoDate")}
				</Notice>
			) : null}

			{!filled && !filling && !question && description.trim() === "" ? (
				<div className="flex flex-wrap gap-2" role="group" aria-label={t("examplesLabel")}>
					{EXAMPLES.map((key) => (
						<Button key={key} type="button" variant="outline" size="xs" onClick={() => takeExample(key)}>
							{t(`examples.${key}`)}
						</Button>
					))}
				</div>
			) : null}

			{filled ? (
				<FilledCard
					found={found}
					restoring={restoring}
					filledRegion={filledRegion}
					checked={checked}
					onUndo={() => {
						ask(null);
						onUndo();
					}}
					pending={pending}
				/>
			) : null}
		</div>
	);
}

/** The filled summary: what was filled in, the components with why each is there, and Undo. */
function FilledCard({
	found,
	restoring,
	filledRegion,
	checked,
	onUndo,
	pending,
}: {
	found: { rows: FoundRow[]; pricing: FoundPricing } | null;
	restoring: boolean;
	filledRegion: boolean;
	checked: boolean;
	onUndo: () => void;
	pending: boolean;
}) {
	const t = useTranslations("projects.create.describe");
	if (found === null) {
		return restoring ? (
			<div className="space-y-2 border border-border bg-card p-3" aria-hidden="true">
				<Skeleton className="h-4 w-64" />
				<Skeleton className="h-4 w-full" />
				<Skeleton className="h-4 w-5/6" />
			</div>
		) : null;
	}
	const count = found.rows.length;
	return (
		<div className="border border-border bg-card" data-slot="describe-filled">
			<div className="flex flex-wrap items-center justify-between gap-2 py-2 pr-2 pl-3">
				<p role="status" className="text-ui-sm font-medium text-foreground">
					{filledRegion ? t("filledWithRegion", { count }) : t("filled", { count })}
				</p>
				<Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onUndo}>
					<RotateCcw aria-hidden="true" />
					{t("undo")}
				</Button>
			</div>
			<div className="border-t border-border">
				<FoundTable rows={found.rows} pricing={found.pricing} reasons="why" />
			</div>
			<p className="border-t border-border px-3 py-2 text-ui-sm text-muted-foreground">
				{checked ? t("checked") : t("unchecked")}
			</p>
		</div>
	);
}
