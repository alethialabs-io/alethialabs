"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Deploy without approval" — the part of the token sheet decision D2 asks for (design §4, "The
// picker"). The environments of the token's projects, grouped by project, each with its stage pill.
//
// What it refuses, and why it still SHOWS what it refuses:
//   · production rows are always disabled, with a lock and "Production always needs a person." They
//     are listed rather than hidden, so nobody wonders where production went;
//   · the whole picker is disabled until the token can Deploy (the `apply` scope): an auto-approve
//     list on a token that cannot ask to deploy means nothing, and the server refuses it;
//   · without `org:manage_agents` there is nothing to choose, so the table of dead checkboxes is not
//     drawn at all (design 2026-12-31, Δ5): one notice naming the permission and who holds it, and one
//     line saying what the token will do — every deploy waits, or, for an existing token, which
//     environments it already deploys to. The PDP verb is answered by the route's read, never asked
//     of the person.
// The server re-checks every one of these (lib/agents/service-tokens.ts, the auto-approve rule).

import type { TokenProjectChoices } from "@/lib/agents/service-tokens";
import type { ServiceTokenEnvironmentRef } from "@/lib/queries/service-tokens";
import type { PermissionHolders } from "@/lib/rpc/procedures/agents";
import { Button } from "@repo/ui/button";
import { Checkbox } from "@repo/ui/checkbox";
import { Notice } from "@repo/ui/notice";
import { Skeleton } from "@repo/ui/skeleton";
import { cn } from "@repo/ui/utils";
import { Info, Lock } from "lucide-react";
import { useId } from "react";
import { useTranslations } from "next-intl";
import { useHolderPhrase } from "./token-holders";
import { PICKER_RULES } from "./token-vocab";
import { RuleList, StagePill, TokenNotice } from "./token-parts";

/** The environments the picker can offer, or the state of the read that lists them. */
export type PickerChoices =
	| { state: "loading" }
	| { state: "error"; retry: () => void }
	| { state: "ready"; projects: TokenProjectChoices[] };

/** The auto-approve picker's inputs. */
export interface AutoApprovePickerProps {
	choices: PickerChoices;
	/** The chosen environment ids. */
	value: readonly string[];
	onChange: (next: string[]) => void;
	/** The token carries the Deploy (`apply`) scope. */
	canDeploy: boolean;
	/** The viewer holds `org:manage_agents`. */
	canManageAgents: boolean;
	/** The token is limited to some projects and none is chosen yet. */
	noProjectChosen?: boolean;
	/** An existing token: its scopes cannot change here, so "turn on Deploy" is not advice. */
	editing?: boolean;
	/** Who holds `org:manage_agents`, when the viewer does not: named in the notice. */
	holders?: PermissionHolders | null;
	/** An existing token's auto-approve environments, named: said when the viewer cannot change them. */
	keeps?: readonly ServiceTokenEnvironmentRef[];
}

/** The hint under one environment row, rewritten for its current state. */
function rowHint(production: boolean, checked: boolean): "productionHint" | "goesAhead" | "waits" {
	if (production) return "productionHint";
	return checked ? "goesAhead" : "waits";
}

/** The "Deploy without approval" fieldset. */
export function AutoApprovePicker({
	choices,
	value,
	onChange,
	canDeploy,
	canManageAgents,
	noProjectChosen = false,
	editing = false,
	holders = null,
	keeps = [],
}: AutoApprovePickerProps) {
	const t = useTranslations("settings.tokens");
	const baseId = useId();
	const phrase = useHolderPhrase(holders);
	const hintId = `${baseId}-hint`;
	const noticeId = `${baseId}-notice`;
	const locked = !canDeploy;
	const chosen = new Set(value);

	/** Ticks or unticks one environment. */
	const toggle = (id: string, next: boolean) => {
		onChange(next ? [...value.filter((v) => v !== id), id] : value.filter((v) => v !== id));
	};

	if (!canManageAgents) {
		return (
			<fieldset className="grid min-w-0 gap-2" aria-describedby={noticeId} data-locked>
				<legend className="mb-1 text-ui-sm font-medium text-text-primary">{t("picker.legend")}</legend>
				<div id={noticeId}>
					<Notice>{phrase ? t("picker.noManageNamed", phrase) : t("picker.noManage")}</Notice>
				</div>
				<p className="text-ui-sm text-text-secondary">
					{keeps.length > 0
						? t("picker.keeps", { envs: keeps.map((env) => `${env.projectName} / ${env.name}`).join(", ") })
						: t("picker.allWait")}
				</p>
			</fieldset>
		);
	}

	return (
		<fieldset
			className="grid min-w-0 gap-2"
			aria-describedby={locked ? `${hintId} ${noticeId}` : hintId}
			data-locked={locked || undefined}
		>
			<legend className="mb-1 text-ui-sm font-medium text-text-primary">{t("picker.legend")}</legend>
			<p id={hintId} className="text-ui-sm text-text-tertiary">
				{t("picker.hint")}
			</p>

			{!canDeploy ? (
				<TokenNotice id={noticeId} icon={<Info />} title={t("picker.needsDeployTitle")}>
					{editing ? t("picker.needsDeployEditing") : t("picker.needsDeployCreating")}
				</TokenNotice>
			) : null}

			<div aria-disabled={locked || undefined} className="grid gap-2">
				{noProjectChosen ? (
					<p className="text-ui-sm text-text-tertiary">{t("picker.chooseProject")}</p>
				) : choices.state === "loading" ? (
					<div className="grid gap-2" aria-busy="true" aria-label={t("picker.loading")}>
						<Skeleton className="h-9 w-full" />
						<Skeleton className="h-9 w-full" />
						<Skeleton className="h-9 w-full" />
					</div>
				) : choices.state === "error" ? (
					<div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-border-strong px-3 py-2.5 text-ui-sm text-text-secondary">
						<span>{t("picker.loadFailed")}</span>
						<Button type="button" variant="ghost" size="xs" onClick={choices.retry}>
							{t("picker.retry")}
						</Button>
					</div>
				) : choices.projects.length === 0 ? (
					<p className="text-ui-sm text-text-tertiary">{t("picker.noEnvironments")}</p>
				) : (
					choices.projects.map((project) => (
						<div key={project.projectId} className="overflow-hidden rounded-sm border border-border">
							<div
								id={`${baseId}-project-${project.projectId}`}
								className="border-b border-border bg-surface-sunken px-3 py-2 text-ui-md font-medium text-text-primary"
							>
								{project.projectName}
							</div>
							<ul aria-label={t("picker.environmentsLabel", { project: project.projectName })}>
								{project.environments.map((env) => {
									const production = env.stage === "production";
									const checked = !production && chosen.has(env.id);
									const disabled = production || locked;
									const whyId = `${baseId}-why-${env.id}`;
									const nameId = `${baseId}-name-${env.id}`;
									return (
										<li key={env.id} className="border-b border-border last:border-b-0">
											<label
												className={cn(
													"flex items-start gap-2.5 px-3 py-2.5",
													disabled ? "cursor-not-allowed" : "cursor-pointer",
												)}
											>
												<Checkbox
													className="mt-0.5"
													checked={checked}
													disabled={disabled}
													aria-labelledby={`${nameId} ${baseId}-project-${project.projectId}`}
													aria-describedby={whyId}
													onCheckedChange={(next) => toggle(env.id, next === true)}
												/>
												<span className="min-w-0">
													<span className="flex flex-wrap items-center gap-2">
														<span
															id={nameId}
															className={cn(
																"font-mono text-ui-md font-medium",
																disabled ? "text-text-tertiary" : "text-text-primary",
															)}
														>
															{env.name}
														</span>
														<StagePill stage={env.stage} />
													</span>
													<span id={whyId} className="mt-0.5 flex items-center gap-1 text-ui-sm text-text-tertiary">
														{production ? <Lock className="size-3" aria-hidden /> : null}
														{t(`picker.${rowHint(production, checked)}`)}
													</span>
												</span>
											</label>
										</li>
									);
								})}
							</ul>
						</div>
					))
				)}
			</div>

			<RuleList className="mt-1">
				{PICKER_RULES.map((rule) => (
					<li key={rule}>{t(`rules.${rule}`)}</li>
				))}
			</RuleList>
		</fieldset>
	);
}
