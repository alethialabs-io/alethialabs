// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The setup guide's steps, and the Clusters page's stage, from the ONE server read
// `workspace.setupGuide` (app/server/actions/onboarding.ts). Pure: the topbar pill, the panel and
// the Clusters empty state all call these, so they cannot disagree about which step is next.
//
// Completion is the server's answer, never a click. A step that is in progress or failed changes its
// own sentence, button and command; it never adds a step.

import { formatDate, formatMonthlyRate } from "@repo/format";
import { PROVIDER_LABELS } from "@repo/ui/provider-icon";
import type { useTranslations } from "next-intl";
import type { GettingStartedState } from "@/app/server/actions/onboarding";
import type { CloudProvider } from "@/lib/db/schema";
import type { ProjectFirstRun } from "@/lib/onboarding/first-run";
import { envHref, globalHref, jobDetailHref, projectHref } from "@/lib/routing";

/** The setup guide's translator (`onboarding.setupGuide`), which words every step. */
type SetupGuideTranslator = ReturnType<typeof useTranslations<"onboarding.setupGuide">>;

/** The guide's steps, in order. */
type SetupStepKey = "cloud" | "project" | "preview" | "deploy" | "git" | "terminal" | "invite";

/** What a step's one button does: open a page, or open the topbar's CLI install popover. */
export type SetupStepAction =
	| { kind: "link"; label: string; href: string; emphasis: "primary" | "secondary" }
	| { kind: "install-cli"; label: string };

/** One step of the setup guide, worded and linked. */
export interface SetupStep {
	key: SetupStepKey;
	/** The four steps to a first cluster, or the three under "When you're ready". */
	group: "core" | "later";
	title: string;
	done: boolean;
	/** `running` and `failed` belong to the step's own server fact (a check, a plan, a deploy). */
	phase: "todo" | "running" | "failed";
	description: string;
	action: SetupStepAction;
	/** The same step in a terminal: a real `alethia` command with real flags, nothing to fill in. */
	command: string;
	/**
	 * The viewer's role cannot take this step's action (setup guide Δ1). The description then says
	 * so, and the panel shows neither the button nor the command, both of which would be refused.
	 * The step is still counted: whether it is done is an org fact, not the viewer's.
	 */
	roleCannot: boolean;
}

/**
 * The clouds `alethia connector <cloud>` can connect (apps/cli/cmd/connector_*.go). A cloud the
 * deployment offers without a CLI connector is not put in a command.
 */
const CLI_CONNECTOR_CLOUDS: readonly CloudProvider[] = ["aws", "gcp", "azure", "hetzner", "alibaba"];

/** The clouds the "connect a cloud" command can name: offered here AND connectable from the CLI. */
export function commandClouds(state: Pick<GettingStartedState, "offeredClouds">): CloudProvider[] {
	return state.offeredClouds.filter((c) => CLI_CONNECTOR_CLOUDS.includes(c));
}

/** The cloud the command names: the picked one if offered, else the first on offer. */
export function commandCloud(state: Pick<GettingStartedState, "offeredClouds">, picked: CloudProvider | null): CloudProvider | null {
	const clouds = commandClouds(state);
	if (picked && clouds.includes(picked)) return picked;
	return clouds[0] ?? null;
}

/** A project name as one shell word: bare when it is safe, otherwise single-quoted. */
export function shellWord(value: string): string {
	return /^[A-Za-z0-9._@%+=:,/-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The display name of a cloud. */
export function cloudLabel(provider: CloudProvider): string {
	return PROVIDER_LABELS[provider];
}

/** The environment "Review and deploy" opens: the one last previewed, else the default. */
function deployEnvironmentId(focus: ProjectFirstRun): string | null {
	return focus.preview.environmentId ?? focus.environments[0]?.id ?? null;
}

/** The deploy step's sentence while it waits for a deploy: what the last preview found, when it says. */
function deployDescription(focus: ProjectFirstRun | null, t: SetupGuideTranslator): string {
	if (!focus || focus.preview.state !== "done") return t("deployDesc");
	const environment = focus.preview.environmentName ?? focus.project.name;
	const { creates, totalMonthly, currency } = focus.preview;
	const cost = totalMonthly !== null && currency !== null ? formatMonthlyRate(totalMonthly, "estimate", currency) : null;
	const lead =
		creates !== null && creates > 0 && cost !== null
			? t("deployDescPlanned", { environment, count: creates, cost })
			: creates !== null && creates > 0
				? t("deployDescCount", { environment, count: creates })
				: cost !== null
					? t("deployDescCost", { environment, cost })
					: t("deployDescPreviewed", { environment });
	return `${lead} ${t("deployDescTail")}`;
}

/**
 * The ordered checklist for an org from its server state. Returns [] until the state has loaded.
 * Seven steps for an org that can invite, six otherwise. `pickedCloud` is the cloud the Clusters
 * empty state's picker chose for the connect command (null: the first on offer). `relative` words the
 * "started … ago" time: a component passes `useRelativeTime()` (components/time/relative-time.tsx),
 * which is safe to render on the server; tests pass one built on a fixed clock. Without it the date
 * is said instead, in UTC, which reads the same on the server and in the browser.
 */
export function getSetupSteps(
	orgSlug: string,
	state: GettingStartedState | null,
	t: SetupGuideTranslator,
	pickedCloud: CloudProvider | null = null,
	relative: (at: string | Date | null) => string = (at) => formatDate(at, "date", "UTC"),
): SetupStep[] {
	if (!state) return [];
	const connectors = `${globalHref(orgSlug, "connectors")}?type=cloud`;
	const focus = state.focus;
	const projectArg = focus ? ` --project ${shellWord(focus.project.name)}` : "";
	const cloud = commandCloud(state, pickedCloud);
	const account = state.cloudAccount;

	const viewer = state.viewer;
	/** The refusal sentence for a step, in the consent screen's words: "Your role in {org} ({role}) can't …". */
	const cant = (key: "cloudCant" | "gitCant" | "inviteCant") =>
		t(key, { org: viewer.orgName, role: viewer.role ?? t("noRole") });

	const cloudBlocked = state.cloud === "none" && !viewer.may.connectCloud;
	const cloudStep: SetupStep = {
		key: "cloud",
		group: "core",
		title: t("cloudTitle"),
		done: state.cloud === "verified",
		phase: state.cloud === "verifying" ? "running" : "todo",
		roleCannot: cloudBlocked,
		description: cloudBlocked
			? cant("cloudCant")
			: state.cloud === "verifying" && account
				? account.accountId
					? t("cloudDescChecking", { cloud: cloudLabel(account.provider), account: account.accountId })
					: t("cloudDescCheckingUnnamed", { cloud: cloudLabel(account.provider) })
				: t("cloudDesc"),
		action:
			state.cloud === "verifying"
				? { kind: "link", label: t("cloudOpen"), href: connectors, emphasis: "secondary" }
				: { kind: "link", label: t("cloudCta"), href: connectors, emphasis: "primary" },
		command: state.cloud === "verifying" && account ? `alethia connector ${account.provider}` : cloud ? `alethia connector ${cloud}` : "alethia connector list",
	};

	const projectStep: SetupStep = {
		key: "project",
		group: "core",
		title: t("projectTitle"),
		done: state.hasProject,
		phase: "todo",
		description: t("projectDesc"),
		action: { kind: "link", label: t("projectCta"), href: globalHref(orgSlug, "new"), emphasis: "primary" },
		command: "alethia project create",
		roleCannot: false,
	};

	const previewRunning = focus?.preview.state === "running" && focus.preview.jobId !== null;
	const previewStep: SetupStep = {
		key: "preview",
		group: "core",
		title: t("previewTitle"),
		done: state.hasPreviewed,
		phase: previewRunning ? "running" : "todo",
		description: previewRunning && focus
			? t("previewDescRunning", { project: focus.project.name })
			: focus
				? t("previewDesc", { project: focus.project.name })
				: t("previewDescNoProject"),
		action:
			previewRunning && focus?.preview.jobId
				? { kind: "link", label: t("openJob"), href: jobDetailHref(orgSlug, focus.preview.jobId), emphasis: "secondary" }
				: focus
					? { kind: "link", label: t("previewCta", { project: focus.project.name }), href: projectHref(orgSlug, focus.project.slug), emphasis: "primary" }
					: { kind: "link", label: t("projectCta"), href: globalHref(orgSlug, "new"), emphasis: "primary" },
		command: previewRunning ? "alethia jobs logs --latest --follow" : `alethia project preview${projectArg}`,
		roleCannot: false,
	};

	const deploy = focus?.deploy;
	const deployRunning = deploy?.state === "running" && deploy.jobId !== null;
	const deployFailed = deploy?.state === "failed" && deploy.jobId !== null;
	const envId = focus ? deployEnvironmentId(focus) : null;
	const environment = deploy?.environmentName ?? focus?.environments[0]?.name ?? focus?.project.name ?? "";
	const deployStep: SetupStep = {
		key: "deploy",
		group: "core",
		title: t("deployTitle"),
		done: state.hasProvisioned,
		phase: deployRunning ? "running" : deployFailed ? "failed" : "todo",
		description:
			deployRunning && focus
				? t("deployDescRunning", {
						project: focus.project.name,
						environment,
						started: relative(deploy?.at ?? null),
					})
				: deployFailed
					? t("deployDescFailed", { environment })
					: deployDescription(focus, t),
		action:
			(deployRunning || deployFailed) && deploy?.jobId
				? { kind: "link", label: t("openJob"), href: jobDetailHref(orgSlug, deploy.jobId), emphasis: deployRunning ? "secondary" : "primary" }
				: focus
					? {
							kind: "link",
							label: t("deployCta"),
							href: envId ? envHref(orgSlug, focus.project.slug, envId) : projectHref(orgSlug, focus.project.slug),
							emphasis: "primary",
						}
					: { kind: "link", label: t("projectCta"), href: globalHref(orgSlug, "new"), emphasis: "primary" },
		command: deployRunning
			? "alethia jobs logs --latest --follow"
			: deployFailed
				? "alethia jobs logs --latest"
				: `alethia project deploy${projectArg} --latest-plan`,
		roleCannot: false,
	};

	const gitBlocked = state.git === "none" && !viewer.may.connectGit;
	const gitStep: SetupStep = {
		key: "git",
		group: "later",
		title: t("gitTitle"),
		done: state.git === "active",
		phase: state.git === "pending" ? "running" : "todo",
		roleCannot: gitBlocked,
		description: gitBlocked ? cant("gitCant") : state.git === "pending" ? t("gitDescPending") : t("gitDesc"),
		action:
			state.git === "pending"
				? { kind: "link", label: t("openConnectors"), href: `${globalHref(orgSlug, "connectors")}?type=git`, emphasis: "secondary" }
				: { kind: "link", label: t("gitCta"), href: `${globalHref(orgSlug, "connectors")}?type=git`, emphasis: "primary" },
		command: "alethia repo list",
	};

	const terminalStep: SetupStep = {
		key: "terminal",
		group: "later",
		title: t("terminalTitle"),
		done: state.terminal,
		phase: "todo",
		description: t("terminalDesc"),
		action: { kind: "install-cli", label: t("terminalCta") },
		command: "alethia agent setup",
		roleCannot: false,
	};

	const steps: SetupStep[] = [cloudStep, projectStep, previewStep, deployStep, gitStep, terminalStep];
	if (state.canInvite) {
		steps.push({
			key: "invite",
			group: "later",
			title: t("inviteTitle"),
			done: state.memberCount > 1,
			phase: state.pendingInvites > 0 ? "running" : "todo",
			roleCannot: !viewer.may.invite,
			description: !viewer.may.invite
				? cant("inviteCant")
				: state.pendingInvites > 0
					? state.pendingInviteEmail
						? t("inviteDescSentTo", { email: state.pendingInviteEmail, others: state.pendingInvites > 1 ? "more" : "none" })
						: t("inviteDescPending")
					: t("inviteDesc"),
			action: { kind: "link", label: t("inviteCta"), href: globalHref(orgSlug, "settings/members"), emphasis: "primary" },
			command: "alethia members add",
		});
	}
	return steps;
}

/** The step to do next: the first one not done, or null when every step is. */
export function currentStep(steps: readonly SetupStep[]): SetupStep | null {
	return steps.find((s) => !s.done) ?? null;
}

/** Where an organization (or one project) stands on the way to its first cluster. */
export type ClustersStage =
	| "no-cloud"
	| "cloud-verifying"
	| "no-project"
	| "never-previewed"
	| "previewing"
	| "preview-ready"
	| "deploying"
	| "deploy-failed";

/**
 * The Clusters empty state's stage, read from the same server facts as the guide. Only meaningful
 * while the page has no cluster in scope — a cluster under management is the list, not a stage.
 * `focus` is the project the page is about: the org's focus project, or the project route's own.
 */
export function clustersStage(
	state: Pick<GettingStartedState, "cloud" | "hasProject">,
	focus: ProjectFirstRun | null,
): ClustersStage {
	if (state.cloud === "none") return "no-cloud";
	if (state.cloud === "verifying") return "cloud-verifying";
	if (!state.hasProject && !focus) return "no-project";
	if (!focus) return "never-previewed";
	if (focus.deploy.state === "running") return "deploying";
	if (focus.deploy.state === "failed") return "deploy-failed";
	if (focus.preview.state === "running") return "previewing";
	if (focus.preview.state === "done") return "preview-ready";
	return "never-previewed";
}

/**
 * `state` as one project's Clusters page reads it: the org's cloud, members and the rest, with the
 * preview and deploy steps about THAT project. Null project facts (not loaded, or not viewable)
 * leave the org's answer as it is.
 */
export function stateForProject(state: GettingStartedState, project: ProjectFirstRun | null): GettingStartedState {
	if (!project) return state;
	return {
		...state,
		hasProject: true,
		focus: project,
		hasPreviewed: project.preview.state === "done",
		hasProvisioned: project.deploy.state === "done",
	};
}
