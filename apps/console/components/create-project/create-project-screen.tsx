"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { useTranslations } from "next-intl";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { formatMonthlyRate } from "@repo/format";
import { FormProvider } from "react-hook-form";

import type { ConnectorWithConnection } from "@/app/server/actions/connectors";
import { type CreateProjectResult, tryCreateProject } from "@/app/server/actions/projects";
import {
	attachDescribedProposalAction,
	attachScanProposalAction,
	checkDescribedProposalAction,
} from "@/app/server/actions/proposals";
import { useCloudConnect } from "@/components/cloud-connect/use-cloud-connect";
import type { ActionResult } from "@/lib/actions/result";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { track } from "@/lib/analytics/track";
import { type CloudProviderSlug, REGION_LABELS } from "@/lib/cloud-providers";
import { cloudDisplayName } from "@/lib/cloud-providers/display-name";
import { isCloudProviderSlug } from "@/lib/cloud-providers/provider-slug";
import type { ProposalChange, ProposalView } from "@/lib/proposals/contract";
import type { GitProviderAvailability } from "@/lib/connectors/git-providers";
import { errorDigest } from "@/lib/errors";
import { kindOfChange } from "@/components/design-project/canvas/proposal/proposal-model";
import { canvasHandoffHref, type CanvasSeed, canvasSeedSchema } from "@/lib/projects/canvas-handoff";
import type { ConnectedAccount } from "@/lib/projects/connected-account";
import { projectHref } from "@/lib/routing";
import { orpc } from "@/lib/rpc/client";
import { projectSlug } from "@/lib/utils/slugify";
import { projectSchema } from "@/lib/validations/project-form.schema";
import { useWizard } from "@/lib/wizard/use-wizard";
import { Button } from "@repo/ui/button";
import { Input } from "@repo/ui/input";
import { Skeleton } from "@repo/ui/skeleton";
import { Notice } from "@repo/ui/notice";
import { WizardFooter, WizardFormError, WizardRestoredNotice } from "@repo/ui/wizard";
import { GitBranch } from "lucide-react";
import Link from "next/link";

import { buildCreate, type CreatePlan, FORM_REFUSAL_KEY, type ProposalAttach, refusalFields } from "./build-create";
import { CloudField } from "./cloud-field";
import { forgetCreate, parseRecentCreate, recentCreateRaw, rememberCreate } from "./recent-create";
import {
	type CreateProjectOutput,
	type CreateProjectValues,
	type CreateSource,
	type ImportedRepo,
	SCAN_PARAM,
	createProjectWizard,
	sourceNeedsCloud,
} from "./create-project.wizard";
import { FieldRow } from "./create-project-skeletons";
import {
	type AccountOption,
	type AccountRegions,
	type ExistingProject,
	type RegionReason,
	cloudAccounts,
	deduceName,
	deduceProvider,
	deduceRegion,
	defaultAccount,
	pickAccount,
	regionInGroup,
} from "./deduce";
import { type CreateSummary, createSummary } from "./create-summary";
import { DescribeField, type FilledOutcome } from "./describe-field";
import { freeNameFor, type NameProblem, nameProblem, spellsInLatin } from "./name-line";
import { RegionSelect } from "./region-select";
import { AgentPanel, AgentToggle, useAgentDisclosure } from "./agent-panel";
import { agentGap, toAgentRequest } from "./agent-request";
import { type FoundPricing, type FoundRow, foundRows } from "./found-table";
import { RepoList, repoLabel, rowLabel, rowRepoUrl } from "./repo-list";
import { randomUuid } from "@/lib/random-id";
import { CreateReadOnlyNotice } from "./create-blocked";
import { TIME_ZONE_COOKIE } from "./time-zone";
import type { ScanAllowance } from "@/lib/scanner/scan-limits";
import { SourceField } from "./source-field";
import { defaultSource, templateChoices } from "./source-options";
import {
	type AccountPrice,
	type RepoScan,
	type ScansComparison,
	useAccountPrices,
	useLinkedGitProviders,
	useNameAvailability,
	useRepoScans,
	useScansComparison,
	useScansProposal,
} from "./use-create-project-reads";

/** The project a successful create returns, and the seed its canvas opens with. */
type Created =
	| { readonly kind: "created"; readonly project: Extract<CreateProjectResult, { ok: true }>["project"]; readonly seed: CanvasSeed }
	/** No answer within {@link CREATE_TIMEOUT_MS}: it is not known whether the project was made. */
	| { readonly kind: "timeout" };

/** What the create mutation is handed. */
interface CreateVariables {
	readonly plan: CreatePlan;
	readonly name: string;
	/** The draft's attempt id: the same on every retry of this create. */
	readonly attemptId: string;
}

/**
 * How long Create waits for an answer before saying it has none. The request is not cancelled: it
 * may still make the project, which is why Try again sends the same attempt and gets that project
 * back instead of a second one.
 */
const CREATE_TIMEOUT_MS = 15_000;

/** `promise`'s value, or `"timeout"` when it has not settled within `ms`. */
async function withinTime<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), ms);
	});
	try {
		return await Promise.race([promise, late]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Every read a new project changes: the shell's list (switcher, breadcrumbs, palette), the setup
 * guide, the usage counts, and the two reads that answer against the org's project names.
 */
function projectsChangedKeys() {
	return [
		orpc.workspace.projects.key(),
		orpc.workspace.setupGuide.key(),
		orpc.usage.resources.key(),
		orpc.projects.nameAvailability.key(),
		orpc.projects.duplicateTargets.key(),
	];
}

/**
 * What the form held before a description's first Fill in, for Undo, and what the fill told the
 * screen: whether the design validator accepted it and the words a region was taken from.
 */
interface DescribeFill {
	readonly before: Pick<CreateProjectValues, "name" | "provider" | "identityId" | "region" | "proposalId">;
	readonly checked: boolean;
	/** The description's words the region was set from; null when the fill did not set the region. */
	readonly regionQuote: string | null;
	/** The region the fill set, so the hint is shown only while the field still holds it. */
	readonly regionSetTo: string | null;
}

/** What the region hint says about where a region came from. */
type CreateT = ReturnType<typeof useTranslations<"projects.create">>;

/** The footer's sentence, with the project's name set in mono. */
function summaryText(t: CreateT, summary: CreateSummary): ReactNode {
	const mono = (chunks: ReactNode) => <span className="font-mono">{chunks}</span>;
	switch (summary.key) {
		case "blank":
			return t.rich("summary.blank", { name: summary.name, mono });
		case "noAccount":
			return t.rich("summary.noAccount", { name: summary.name, mono });
		case "onAccount":
			return t.rich("summary.onAccount", { ...summary, mono });
		case "scanning":
			return t.rich("summary.scanning", { ...summary, mono });
		case "withProposal":
			return t.rich("summary.withProposal", { ...summary, mono });
	}
}

/** A name rule's sentence, in the interface language (CP-31, CP-33). */
function nameProblemText(t: CreateT, problem: NameProblem): string {
	switch (problem.key) {
		case "empty":
			return t("name.empty");
		case "tooLong":
			return t("name.tooLong", { count: problem.count });
		case "invisible":
			return t("name.invisible");
		case "noLetter":
			return t("name.noLetter", { name: problem.name });
		case "noAddress":
			return t("name.noAddress");
	}
}

/** Why a region was preselected, as the line beside the select says it. */
function regionReasonText(t: CreateT, reason: RegionReason, cloud: string): string {
	return t(`regionReason.${reason}`, { cloud });
}

/** The browser's IANA time zone, or `""` when it does not say. */
function browserTimeZone(): string {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
	} catch {
		return "";
	}
}

/** The time zone never changes under a page; there is nothing to subscribe to. */
function noTimeZoneChanges(): () => void {
	return () => undefined;
}

/**
 * The browser's time zone, hydration-safe: `""` on the server and while hydrating (the server cannot
 * know it, and a value only the browser renders would not match the server's HTML), the browser's
 * own from the first render after that.
 */
function useBrowserTimeZone(): string {
	return useSyncExternalStore(noTimeZoneChanges, browserTimeZone, () => "");
}

/** The accounts, with an account connected on this screen added until the route re-reads the list. */
function withConnected(
	accounts: readonly AccountOption[],
	connected: ConnectedAccount | null,
	accountName: (cloud: string) => string,
): AccountOption[] {
	if (connected === null || accounts.some((a) => a.identityId === connected.identityId)) return [...accounts];
	if (!isCloudProviderSlug(connected.provider)) return [...accounts];
	return [
		...accounts,
		{
			identityId: connected.identityId,
			provider: connected.provider,
			name: accountName(cloudDisplayName(connected.provider)),
			label: null,
			usable: true,
			// Verified by the connect modal before it hands the account back.
			status: "connected",
			missingPermissions: [],
			testedAt: null,
			lastError: null,
		},
	];
}

/**
 * Why Create cannot be pressed for an import, or `null` when it can (GIT-A2). Scans still running do
 * NOT block it (ruling M-5): the project is created with the proposal attached, scanning. A failed
 * scan does, until it is scanned again or removed — a proposal is ready or failed as a whole, so a set
 * with one failed scan has no honest state to hand on.
 *
 * The sentence offers only what the row offers: "scan again" for a failed scan whose repository is
 * known (the row has a Scan again button), and "remove" otherwise — a scan that was not found, or one
 * a `?scan=` link handed over whose repository nothing names, has no Scan again.
 */
export function importBlocker(
	t: CreateT,
	repos: readonly ImportedRepo[],
	scans: ReadonlyMap<string, RepoScan>,
): string | null {
	if (repos.length === 0) return t("import.needsRepository");
	const broken = brokenRow(repos, scans);
	if (!broken) return null;
	const { repo, scan } = broken;
	const url = rowRepoUrl(repo, scan);
	if (scan.status === "FAILED") {
		return url
			? t("import.scanAgainOrRemove", { repo: rowLabel(repo, "", scan) })
			: t("import.removeFailedUnnamed");
	}
	return url ? t("import.removeAndAddAgain", { repo: rowLabel(repo, "", scan) }) : t("import.removeNotFound");
}

/** The first row whose scan failed or was not found, with that scan; null when there is none. */
function brokenRow(
	repos: readonly ImportedRepo[],
	scans: ReadonlyMap<string, RepoScan>,
): { repo: ImportedRepo; scan: RepoScan } | null {
	for (const repo of repos) {
		const scan = scans.get(repo.scanJobId);
		if (scan && (scan.status === "FAILED" || scan.status === "NOT_FOUND")) return { repo, scan };
	}
	return null;
}

/**
 * The footer's sentence about the scans, said only when one of them cannot be carried into the
 * project. A running or finished scan needs no sentence of its own: the summary already says the
 * proposal lands on Architecture when it finishes, or how many components it proposes.
 */
export function scansSentence(
	t: CreateT,
	repos: readonly ImportedRepo[],
	scans: ReadonlyMap<string, RepoScan>,
): string | null {
	const broken = brokenRow(repos, scans);
	if (!broken) return null;
	const url = rowRepoUrl(broken.repo, broken.scan);
	const repo = rowLabel(broken.repo, "", broken.scan);
	if (broken.scan.status === "NOT_FOUND") {
		return url ? t("import.notFoundNamed", { repo }) : t("import.notFoundUnnamed");
	}
	return url ? t("import.didNotScan", { repo }) : t("import.didNotScanUnnamed");
}

/**
 * The seed for a project made without its proposal: the board then says so and offers to attach it
 * again with the same scans. `fallback` when they do not fit a seed, and for a description, whose
 * proposal Fill in makes again.
 */
function attachAgain(attach: ProposalAttach, fallback: CanvasSeed): CanvasSeed {
	if (attach.kind !== "scans") return fallback;
	const seed: CanvasSeed = { kind: "attach", scanJobIds: [...attach.scanJobIds] };
	return canvasSeedSchema.safeParse(seed).success ? seed : fallback;
}

/** The scans a `?scan=` link hands the screen, as rows whose repository is not known yet. */
function reposFromLink(jobIds: readonly string[]): ImportedRepo[] {
	return [...new Set(jobIds)].map((scanJobId) => ({ repoUrl: "", ref: "", scanJobId }));
}

export interface CreateProjectScreenProps {
	orgSlug: string;
	/** The clouds a new project can be created on: the server's offered list. */
	offered: readonly CloudProviderSlug[];
	integrations: ConnectorWithConnection[];
	/** Whether the viewer may connect a cloud account. */
	canManage: boolean;
	/** The people who may connect one (the org's owners and admins), named to a viewer who may not. */
	managers: readonly string[];
	awsSetup: { identityId: string } | null;
	gcpSetup: { identityId: string } | null;
	azureSetup: { identityId: string } | null;
	extraSetup?: Record<string, { identityId: string; externalId?: string }>;
	byoHelmEnabled: boolean;
	byoIacEnabled: boolean;
	/** Which git providers this instance can link (server-computed). */
	providerAvailability: GitProviderAvailability;
	/** The starting point a link asked for (`?scratch=`), or `null`. */
	initialSource: CreateSource | null;
	/** The viewer's time zone as the server read it from {@link TIME_ZONE_COOKIE}; `""` before it is known. */
	serverTimeZone?: string;
	/** Set while the organization is read-only: the notice above the form, and nothing can be submitted. */
	readOnlyOrg?: string | null;
	/** The Hobby scans left today, read before the form paints; `null` when they are not counted. */
	scanAllowance?: ScanAllowance | null;
}

/**
 * **New project, one screen.** Start from, cloud, region and name — each filled in before the
 * person arrives wherever it can be worked out (`deduce.ts`): the name from the repository or the
 * org's names, the cloud from the connected account, the region from the org's other projects or the
 * person's time zone. Every one stays an editable field. The only things asked are the ones that
 * cannot be worked out, inline: a repository to import, or a cloud account to connect.
 *
 * Built on the wizard engine (`create-project.wizard.ts`): one form, the schema's name rule, a tab
 * draft that survives a reload or a git-link round trip, server refusals placed on their field, and
 * no silent submit. Create makes a DRAFT project — nothing is provisioned — and lands on its canvas
 * with a seed (`canvasHandoffHref`) the canvas turns into the design.
 */
export function CreateProjectScreen({
	orgSlug,
	offered,
	integrations,
	canManage,
	managers,
	awsSetup,
	gcpSetup,
	azureSetup,
	extraSetup,
	byoHelmEnabled,
	byoIacEnabled,
	providerAvailability,
	initialSource,
	serverTimeZone = "",
	readOnlyOrg = null,
	scanAllowance = null,
}: CreateProjectScreenProps) {
	const t = useTranslations("projects.create");
	const tBlocked = useTranslations("projects.create.blocked");
	const router = useRouter();
	const searchParams = useSearchParams();
	const queryClient = useQueryClient();
	const linkScans = searchParams.getAll(SCAN_PARAM);
	const projectsRead = useQuery(orpc.workspace.projects.queryOptions());
	const existing: ExistingProject[] = (projectsRead.data ?? []).map((p) => ({
		project_name: p.project_name,
		region: p.region,
		cloud_provider: p.cloud_provider,
	}));
	const existingNames = existing.map((p) => p.project_name);
	const [connected, setConnected] = useState<ConnectedAccount | null>(null);
	const [timedOut, setTimedOut] = useState(false);
	// Storage is the browser's: null on the server and while hydrating, the tab's record after that.
	// Its age is judged when the screen opens, once.
	const recentRaw = useSyncExternalStore(noTimeZoneChanges, () => recentCreateRaw(orgSlug), () => null);
	const [openedAt] = useState(() => Date.now());
	const [dismissed, setDismissed] = useState(false);
	const recent = dismissed ? null : parseRecentCreate(recentRaw, openedAt);
	const accounts = withConnected(cloudAccounts(integrations, offered), connected, (cloud) => t("accountName", { cloud }));
	const browserZone = useBrowserTimeZone();
	// The server's reading first: it is the one the first paint was deduced from, so nothing moves.
	const timeZone = serverTimeZone || browserZone;
	// Kept for the next visit, so the server can deduce the region before the form paints (CP-18).
	useEffect(() => {
		if (browserZone === "" || browserZone === serverTimeZone) return;
		document.cookie = `${TIME_ZONE_COOKIE}=${encodeURIComponent(browserZone)}; path=/; max-age=31536000; samesite=lax`;
	}, [browserZone, serverTimeZone]);
	// Prefetched by the route, so the default below is known at first paint and never moves.
	const linkedGit = useLinkedGitProviders();

	// The defaults, worked out once for the form's first values; a restored draft replaces them.
	const [defaults] = useState((): CreateProjectValues => {
		const { provider } = deduceProvider({ offered, scanProvider: null, accounts, projects: existing });
		const { region } = deduceRegion({ provider, scanRegion: null, projects: existing, timeZone });
		return {
			source: defaultSource({
				linkScans: linkScans.length,
				requested: initialSource,
				githubApp: (linkedGit.data ?? []).includes("github"),
			}),
			name: deduceName({ scanName: null, repoUrl: null, existingNames }),
			provider,
			identityId: pickAccount(provider, accounts),
			region,
			repos: reposFromLink(linkScans),
			attemptId: randomUuid(),
			description: "",
			proposalId: "",
		};
	});

	// The wizard hands parsed values here; pointed at the current render's create after each render.
	const onValid = useRef<(values: CreateProjectOutput) => void>(() => undefined);
	const wizard = useWizard<CreateProjectValues, CreateProjectOutput>(createProjectWizard, {
		defaultValues: defaults,
		scope: orgSlug,
		onSubmit: (values) => onValid.current(values),
	});
	const { form } = wizard;
	const values = form.getValues();
	const { errors } = form.formState;

	// What the chosen account says about regions: its home region (the resource group an Azure
	// connection is scoped to) and the regions it cannot use. Null until read, and for no account.
	const regionRead = useQuery({
		...orpc.connectors.regionAvailability.queryOptions({ input: { identityId: values.identityId } }),
		enabled: values.identityId !== "",
	});
	const accountRegions: AccountRegions | null =
		regionRead.data && regionRead.data.identityId === values.identityId
			? { homeRegion: regionRead.data.homeRegion, unavailable: regionRead.data.unavailable }
			: null;
	const accountRegionsKey = accountRegions
		? `${values.identityId}|${accountRegions.homeRegion ?? ""}|${accountRegions.unavailable.join(",")}`
		: "";

	// The import's repositories, each following its own scan; the ONE proposal for all of them once
	// every scan has finished; and what it would cost on each account of the chosen cloud.
	const repos = values.source === "import" ? values.repos : [];
	const jobIds = repos.map((r) => r.scanJobId);
	const { scans, retry: retryScanRead } = useRepoScans(jobIds);
	const allScanned = jobIds.length > 0 && jobIds.every((id) => scans.get(id)?.status === "SCANNED");
	const proposal = useScansProposal(jobIds, allScanned);
	// Describe it: the proposal Fill in stored, read by id (after a reload it comes from the draft; a
	// fill seeds this read with its own answer). A stored row never changes, so it is read once.
	const describedId = values.source === "describe" ? values.proposalId : "";
	const describedRead = useQuery({
		...orpc.proposals.byId.queryOptions({ input: { proposalId: describedId } }),
		enabled: describedId !== "",
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
	});
	const described = describedId !== "" && describedRead.data?.state === "ready" ? describedRead.data : null;
	const [describeFill, setDescribeFill] = useState<DescribeFill | null>(null);
	const [asking, setAsking] = useState(false);
	const activeProposalId =
		values.source === "describe"
			? (described?.proposal_id ?? null)
			: proposal?.state === "ready"
				? proposal.proposal_id
				: null;
	const pricedAccounts = accounts.filter((a) => a.provider === values.provider && a.usable);
	const prices = useAccountPrices(
		activeProposalId,
		pricedAccounts.map((a) => ({ identityId: a.identityId, region: values.region })),
	);
	const chosenAccount = pricedAccounts.find((a) => a.identityId === values.identityId);
	// "Do this from your agent": the same create, from what the form holds now.
	const agent = useAgentDisclosure();
	const agentRequest = agent.open
		? toAgentRequest(values, {
				account: accounts.find((a) => a.identityId === values.identityId)?.name ?? null,
				repos: (values.source === "import" ? values.repos : [])
					.map((r) => rowLabel(r, "", scans.get(r.scanJobId)))
					.filter((label) => label !== ""),
			})
		: null;
	// With no account there is no placement to price, but every cloud has list prices.
	const comparison = useScansComparison(jobIds, !chosenAccount && proposal?.state === "ready");
	const estimatePlacement = chosenAccount
		? `${cloudDisplayName(values.provider)} · ${chosenAccount.name} · ${values.region}`
		: null;
	const placedOn = chosenAccount
		? { provider: values.provider, region: values.region, price: prices.get(chosenAccount.identityId) }
		: null;
	const found = foundOf(proposal?.state === "ready" ? proposal.changeset.changes : null, placedOn);
	const describedFound = foundOf(described?.changeset.changes ?? null, placedOn);

	// A proposal id from a restored draft that no longer reads (gone, or not the reader's) is dropped,
	// so the field asks for Fill in again instead of attaching nothing.
	useEffect(() => {
		if (describedId !== "" && describedRead.isSuccess && describedRead.data === null) {
			form.setValue("proposalId", "");
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the answer for this id
	}, [describedId, describedRead.isSuccess, describedRead.data]);

	/**
	 * Attaches an import's proposal to the project just created, and answers the seed the canvas opens
	 * with: the proposal's once it is attached. An attach that fails does not undo the project — the
	 * canvas opens on `fallback`, and the scans can be added from the board.
	 */
	const attachProposal = async (projectId: string, attach: ProposalAttach, fallback: CanvasSeed): Promise<CanvasSeed> => {
		try {
			const res =
				attach.kind === "scans"
					? await attachScanProposalAction({
							project_id: projectId,
							scan_job_ids: [...attach.scanJobIds],
						})
					: await attachDescribedProposalAction({ project_id: projectId, proposal_id: attach.proposalId });
			return res.ok && res.data.ok ? { kind: "proposal", proposalId: res.data.proposal_id } : attachAgain(attach, fallback);
		} catch {
			return attachAgain(attach, fallback);
		}
	};

	/** The create, with a refusal placed on the field it is about (`refusalFields`). */
	const createAction = async ({ plan, name, attemptId }: CreateVariables): Promise<ActionResult<Created>> => {
		try {
			// A described proposal is checked BEFORE the project is made: one that expired (a page left
			// open past its window, or replaced by a Fill in elsewhere) is said in place, with Fill in
			// again, and nothing is created without it. The check's window is an hour inside the attach's,
			// so the attach after it holds unless the create itself takes over an hour.
			if (plan.attach?.kind === "proposal") {
				const check = await checkDescribedProposalAction({ proposal_id: plan.attach.proposalId });
				if (check.ok && !check.data.ok) {
					form.setValue("proposalId", "");
					setDescribeFill(null);
					const message = t("describe.expired");
					return { ok: false, error: { kind: "validation", message, fields: { description: [message] } } };
				}
			}
			const res = await withinTime(tryCreateProject(plan.input, { idempotencyKey: attemptId }), CREATE_TIMEOUT_MS);
			if (res === "timeout") return { ok: true, data: { kind: "timeout" } };
			if (res.ok) {
				const seed = plan.attach ? await attachProposal(res.project.id, plan.attach, plan.seed) : plan.seed;
				return { ok: true, data: { kind: "created", project: res.project, seed } };
			}
			// A refusal about the person (no permission, a read-only org) belongs to no field: it is
			// shown above the button, and the name is not re-checked for it.
			if (res.code) {
				return {
					ok: false,
					error: { kind: "validation", message: res.error, fields: { [FORM_REFUSAL_KEY]: [res.error] } },
				};
			}
			const fields = await refusalFields({
				message: res.error,
				name,
				identitySent: Boolean(plan.input.project.cloud_identity_id),
				isNameTaken: () =>
					queryClient
						.fetchQuery({
							...orpc.projects.nameAvailability.queryOptions({ input: { name: name.trim() } }),
							staleTime: 0,
						})
						.then((answer) => !answer.available)
						.catch(() => null),
			});
			return { ok: false, error: { kind: "validation", message: res.error, fields } };
		} catch (err) {
			return { ok: false, error: { kind: "unexpected", ref: errorDigest(err) ?? "unavailable" } };
		}
	};

	const create = useActionMutation(createAction, {
		outcome: { on: "screen" },
		invalidates: projectsChangedKeys(),
		form: { target: wizard },
		onSuccess: (created) => {
			if (created.kind === "timeout") {
				setTimedOut(true);
				return;
			}
			const { project, seed } = created;
			// The catalog's `project_created` step had no emitter anywhere, so the analytics funnel
			// jumped from a connected cloud straight to a queued deploy. Consent-gated like every track().
			track("project_created", { start: seed.kind });
			// Back from the canvas then says the project was made, rather than offering a fresh form one
			// press away from a second one.
			rememberCreate(orgSlug, { slug: project.slug ?? "", name: project.project_name, at: Date.now() });
			wizard.complete();
			router.push(handoffHref(orgSlug, project.slug ?? "", seed, offered));
		},
	});
	// A successful create stays busy until the canvas replaces this screen: no second press. A create
	// that did not answer is not busy: Try again is the way forward.
	const pending = create.isPending || (create.isSuccess && create.data.kind === "created");

	useEffect(() => {
		onValid.current = (parsed) => {
			if (pending) return;
			setTimedOut(false);
			create.mutate({ plan: buildCreate(parsed), name: parsed.name, attemptId: parsed.attemptId });
		};
	});

	const cloudConnect = useCloudConnect({
		integrations,
		awsSetup,
		gcpSetup,
		azureSetup,
		extraSetup,
		onConnected: (account) => {
			setConnected(account);
			if (!isCloudProviderSlug(account.provider)) return;
			const provider = account.provider;
			if (provider !== form.getValues("provider")) {
				form.setValue("provider", provider, { shouldDirty: true });
				form.setValue("region", deduceRegion({ provider, scanRegion: null, projects: existing, timeZone }).region);
			}
			form.setValue("identityId", account.identityId, { shouldDirty: true });
			form.clearErrors("identityId");
		},
	});

	// After a restore (or a connect), the chosen account must still be one that can be chosen, and the
	// cloud follows it: a restored account keeps its cloud, one that is gone or no longer usable is
	// re-picked, and the region must be one of the cloud's regions.
	const accountsKey = accounts.map((a) => `${a.identityId}:${a.usable}`).join(",");
	useEffect(() => {
		if (!wizard.ready) return;
		const identityId = form.getValues("identityId");
		const owner = accounts.find((a) => a.identityId === identityId && a.usable);
		if (owner) {
			if (owner.provider !== form.getValues("provider")) form.setValue("provider", owner.provider);
		} else {
			const next = pickAccount(form.getValues("provider"), accounts) || defaultAccount(accounts)?.identityId || "";
			if (next !== identityId) form.setValue("identityId", next);
			const nextOwner = accounts.find((a) => a.identityId === next);
			if (nextOwner && nextOwner.provider !== form.getValues("provider")) form.setValue("provider", nextOwner.provider);
		}
		const provider = form.getValues("provider");
		if (!Object.hasOwn(REGION_LABELS[provider] ?? {}, form.getValues("region"))) {
			form.setValue("region", deduceRegion({ provider, scanRegion: null, projects: existing, timeZone }).region);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the cloud and the account list
	}, [wizard.ready, values.provider, accountsKey]);

	// The defaults were worked out before the browser's time zone was known (the server renders this
	// form, and it cannot know it). Once the wizard has booted, a region nobody chose — no restored
	// draft, untouched — moves to the one nearest the browser, when that is where deduction now lands.
	useEffect(() => {
		if (!wizard.ready || wizard.restored || timeZone === "" || form.getFieldState("region").isDirty) return;
		const deduced = deduceRegion({
			provider: form.getValues("provider"),
			scanRegion: null,
			projects: existing,
			timeZone,
			account: accountRegions,
		});
		if (deduced.reason === "location" && deduced.region !== form.getValues("region")) {
			form.setValue("region", deduced.region);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the wizard boots knowing the time zone
	}, [wizard.ready, timeZone]);

	// Once the chosen account's regions are read: a region nobody chose starts where the account lives
	// (an Azure resource group's location), and a region the account cannot use is never kept — even a
	// restored or typed one, since deploying there would fail.
	useEffect(() => {
		if (!wizard.ready || accountRegions === null) return;
		const current = form.getValues("region");
		const blocked = accountRegions.unavailable.includes(current);
		if (!blocked && (wizard.restored || form.getFieldState("region").isDirty)) return;
		const deduced = deduceRegion({
			provider: form.getValues("provider"),
			scanRegion: null,
			projects: existing,
			timeZone,
			account: accountRegions,
		});
		if (deduced.region !== current) form.setValue("region", deduced.region);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on what the account says
	}, [wizard.ready, accountRegionsKey]);

	const nameRuleOk = projectSchema.shape.project_name.safeParse(values.name.trim()).success;
	const { availability, checking, failed: checkFailed } = useNameAvailability(values.name, nameRuleOk, pending);

	// Until the engine has read the draft (`ready`), the form is drawn at its defaults and held INERT,
	// never swapped for the skeleton: the server render is then the form itself, so a first paint
	// whose hydration is slow (or stalled behind a held read) still shows every starting point and
	// field (B1). A restored draft replaces the values once read; nothing can be pressed before then.
	const booting = !wizard.ready;

	const source = values.source;
	const needsCloud = sourceNeedsCloud(source);
	const provider = values.provider;
	const cloudName = cloudDisplayName(provider);
	const regionDeduced = deduceRegion({ provider, scanRegion: null, projects: existing, timeZone, account: accountRegions });
	const slug = availability?.slug ?? projectSlug(values.name);
	const taken =
		errors.name === undefined && availability?.available === false
			? t("nameTaken", { name: values.name.trim() })
			: null;
	// A rule the name breaks, in this form's words; a refusal the server put on the field keeps its own.
	const broken = errors.name ? nameProblem(values.name) : null;
	const ruleError = broken ? nameProblemText(t, broken) : (errors.name?.message ?? null);
	const nameError = ruleError ?? taken;
	const freeName = taken === null ? null : freeNameFor(values.name, existingNames);
	// The taken name is said once, under the field; the button's reason points there rather than
	// repeating the sentence.
	const readOnly = readOnlyOrg !== null;
	const blocker =
		(readOnlyOrg !== null ? tBlocked("readOnlyFoot", { org: readOnlyOrg }) : null) ??
		(source === "import" ? importBlocker(t, repos, scans) : null) ??
		(source === "describe" && values.proposalId === "" ? t(asking ? "describe.footQuestion" : "describe.foot") : null) ??
		(taken === null ? null : t("chooseAnotherName"));
	const scansLine = source === "import" ? scansSentence(t, repos, scans) : null;
	// The repository the name was taken from, said beside it while the name is still that one.
	const nameRepoUrl = repos.map((r) => rowRepoUrl(r, scans.get(r.scanJobId))).find((u) => u !== "") ?? null;
	const namedAfter =
		nameRepoUrl !== null && values.name === deduceName({ scanName: null, repoUrl: nameRepoUrl, existingNames })
			? repoLabel(nameRepoUrl)
			: null;
	// What Create will make, said before it is pressed (CP-13, CP-38).
	const summary = createSummary({
		name: values.name.trim(),
		needsCloud,
		account: accounts.find((a) => a.identityId === values.identityId)?.name ?? null,
		region: values.region,
		scansRunning: source === "import" && repos.some((r) => scans.get(r.scanJobId)?.status === "SCANNING"),
		proposedChanges:
			source === "import" && proposal?.state === "ready"
				? // Counted as the found table lists them: no removals, and not the source repository itself.
					proposal.changeset.changes.filter((c) => c.op !== "DELETE" && kindOfChange(c) !== null).length
				: null,
	});

	/**
	 * The person picked an account. The cloud is the account's, so the region is re-deduced when the
	 * cloud changes; on the same cloud the region stays where it was. Only a usable account can be
	 * picked: the field disables the others.
	 */
	const onAccount = (identityId: string) => {
		const account = accounts.find((a) => a.identityId === identityId && a.usable);
		if (!account) return;
		form.setValue("identityId", identityId, { shouldDirty: true });
		if (account.provider !== form.getValues("provider")) {
			form.setValue("provider", account.provider, { shouldDirty: true });
			form.setValue("region", deduceRegion({ provider: account.provider, scanRegion: null, projects: existing, timeZone }).region);
		}
		form.clearErrors(["identityId", "region"]);
	};

	// A row a `?scan=` link opened learns its repository only from its scan's status read; the project
	// is then named after it, as an added one is, while the name is still the one worked out for it.
	const firstRepoUrl = repos.map((r) => rowRepoUrl(r, scans.get(r.scanJobId))).find((u) => u !== "") ?? null;
	useEffect(() => {
		if (firstRepoUrl === null || form.getFieldState("name").isDirty) return;
		if (form.getValues("name") !== defaults.name) return;
		form.setValue("name", deduceName({ scanName: null, repoUrl: firstRepoUrl, existingNames }));
		// eslint-disable-next-line react-hooks/exhaustive-deps -- only a newly learned repository renames
	}, [firstRepoUrl]);

	/** A repository was added: a row, and the project named after the first one unless the name was typed. */
	const onAddRepository = (repo: ImportedRepo) => {
		const next = [...form.getValues("repos"), repo];
		form.setValue("repos", next, { shouldDirty: true });
		form.clearErrors("repos");
		const first = next.find((r) => r.repoUrl !== "");
		if (first && !form.getFieldState("name").isDirty) {
			form.setValue("name", deduceName({ scanName: null, repoUrl: first.repoUrl, existingNames }));
		}
	};

	/**
	 * Fill in answered with a proposal: the form takes the proposal, the name the description gave when
	 * the name is still the one worked out for it, and a region in the part of the world the description
	 * names when an account is chosen and nobody picked the region. What the form held before the FIRST
	 * fill is kept for Undo; a second fill replaces the first one's answer, not that.
	 */
	const onFilled = (filled: FilledOutcome) => {
		const current = form.getValues();
		const before = describeFill?.before ?? {
			name: current.name,
			provider: current.provider,
			identityId: current.identityId,
			region: current.region,
			proposalId: current.proposalId,
		};
		const view: ProposalView = {
			state: "ready",
			proposal_id: filled.proposalId,
			origin: "agent",
			changeset: filled.changeset,
		};
		queryClient.setQueryData(orpc.proposals.byId.queryKey({ input: { proposalId: filled.proposalId } }), view);
		form.setValue("proposalId", filled.proposalId, { shouldDirty: true });
		form.clearErrors("description");
		if (filled.name !== "" && !form.getFieldState("name").isDirty) {
			form.setValue("name", deduceName({ scanName: filled.name, repoUrl: null, existingNames }));
		}
		let regionSetTo: string | null = null;
		if (filled.area !== null && current.identityId !== "" && !form.getFieldState("region").isDirty) {
			const near = regionInGroup(current.provider, filled.area, new Set(accountRegions?.unavailable ?? []));
			if (near !== null) {
				form.setValue("region", near);
				regionSetTo = near;
			}
		}
		setDescribeFill({
			before,
			checked: filled.checked,
			// Only the person's own words: a quote the model gave that is not in their text is null, and
			// then the region is set without a hint rather than with words they never wrote.
			regionQuote: regionSetTo === null ? null : filled.areaQuote,
			regionSetTo,
		});
	};

	/** Undo: the form as it was before Fill in. The description itself is kept. */
	const onUndoFill = () => {
		const before = describeFill?.before;
		if (before) {
			form.setValue("name", before.name);
			form.setValue("provider", before.provider);
			form.setValue("identityId", before.identityId);
			form.setValue("region", before.region);
		}
		form.setValue("proposalId", before?.proposalId ?? "", { shouldDirty: true });
		setDescribeFill(null);
	};

	/** Drops a row; its scan keeps running on the runner, this project just stops reading it. */
	const onRemoveRepository = (scanJobId: string) => {
		form.setValue(
			"repos",
			form.getValues("repos").filter((r) => r.scanJobId !== scanJobId),
			{ shouldDirty: true },
		);
	};

	/**
	 * A failed row was scanned again: the row now follows the new scan, and keeps the repository it
	 * scans (a row from a `?scan=` link learned it only from its old scan).
	 */
	const onRescanned = (previousJobId: string, nextJobId: string, repo: { repoUrl: string; ref: string }) => {
		form.setValue(
			"repos",
			form
				.getValues("repos")
				.map((r) => (r.scanJobId === previousJobId ? { ...r, ...repo, scanJobId: nextJobId } : r)),
			{ shouldDirty: true },
		);
	};

	/** Creates an empty project from a scan that did not finish. Asked for explicitly. */
	const onCreateWithoutScan = () => {
		if (pending) return;
		const name = form.getValues("name");
		const parsed = projectSchema.shape.project_name.safeParse(name.trim());
		if (!parsed.success) {
			form.setError("name", { type: "validate", message: parsed.error.issues[0]?.message ?? t("enterName") }, { shouldFocus: true });
			return;
		}
		const current = form.getValues();
		setTimedOut(false);
		create.mutate({
			plan: buildCreate({ ...current, source: "blank", name: parsed.data }),
			name: parsed.data,
			attemptId: current.attemptId,
		});
	};

	/** The connect sheet for a cloud, when the cloud has a connector to open. */
	const connectFor = (cloud: CloudProviderSlug) => {
		const integration = integrations.find((i) => i.slug === cloud);
		return integration ? () => void cloudConnect.openConnect(integration) : null;
	};

	return (
		<FormProvider {...form}>
			<form
				noValidate
				// The shell reserves the scrollbar's gutter for this page: it grows as lists open.
				data-scrollbar-stable=""
				className="space-y-6"
				inert={booting}
				aria-busy={booting || undefined}
				onSubmit={(event) => {
					event.preventDefault();
					if (!pending && blocker === null) void wizard.submit();
				}}
			>
				{readOnlyOrg !== null ? <CreateReadOnlyNotice orgSlug={orgSlug} orgName={readOnlyOrg} /> : null}
				{wizard.restored ? <WizardRestoredNotice onStartOver={wizard.discard} /> : null}
				{recent && !wizard.restored ? (
					<Notice
						action={{
							label: t("recent.startAnother"),
							onSelect: () => {
								forgetCreate(orgSlug);
								setDismissed(true);
							},
						}}
					>
						{t("recent.created", { name: recent.name })}{" "}
						<Link href={projectHref(orgSlug, recent.slug)} className="text-foreground underline underline-offset-2">
							{t("recent.open", { name: recent.name })}
						</Link>
					</Notice>
				) : null}

				{/* While the organization is read-only the fields stay readable and cannot be changed. */}
				<div className="space-y-6" inert={readOnly || undefined}>
					<FieldRow label={t("fields.startFrom")}>
						<SourceField templates={templateChoices({ byoHelmEnabled, byoIacEnabled })} />
					</FieldRow>

					{source === "import" ? (
						<FieldRow label={t("fields.repository")}>
							<RepoList
								repos={repos}
								scans={scans}
								found={found}
								onAdd={onAddRepository}
								onRemove={onRemoveRepository}
								onRescanned={onRescanned}
								onRetryRead={retryScanRead}
								onCreateWithoutScan={onCreateWithoutScan}
								providerAvailability={providerAvailability}
								pending={pending}
								scanAllowance={scanAllowance}
								orgSlug={orgSlug}
								onUseTemplate={() => form.setValue("source", "standard", { shouldDirty: true, shouldValidate: true })}
							/>
						</FieldRow>
					) : null}

					{source === "describe" ? (
						<FieldRow label={t("fields.describe")}>
							<DescribeField
								found={describedFound}
								restoring={describedId !== "" && describedRead.isPending}
								filledRegion={describeFill !== null && describeFill.regionSetTo === values.region}
								checked={describeFill?.checked ?? false}
								onFilled={onFilled}
								onUndo={onUndoFill}
								onUseTemplate={() => form.setValue("source", "standard", { shouldDirty: true, shouldValidate: true })}
								onStartBlank={() => form.setValue("source", "blank", { shouldDirty: true, shouldValidate: true })}
								onAskingChange={setAsking}
								pending={pending}
							/>
						</FieldRow>
					) : null}

					{needsCloud ? (
						<FieldRow label={t("fields.cloud")}>
							<CloudField
								offered={offered}
								accounts={accounts}
								identityId={values.identityId}
								onAccount={onAccount}
								connectFor={connectFor}
								canManage={canManage}
								managers={managers}
								orgSlug={orgSlug}
								error={errors.identityId?.message ?? null}
								prices={source === "import" || source === "describe" ? prices : undefined}
							/>
						</FieldRow>
					) : null}

					{needsCloud ? (
						<FieldRow label={t("fields.region")}>
							{values.identityId === "" ? (
								// No account, no cloud: the region is chosen with the account, from its cloud's own list.
								<p className="pt-2 text-ui-sm text-muted-foreground">{t("regionWithAccount")}</p>
							) : (
							<div className="flex flex-wrap items-center gap-3">
								<RegionSelect
									provider={provider}
									value={values.region}
									onChange={(region) => form.setValue("region", region, { shouldDirty: true })}
									unavailable={accountRegions?.unavailable}
								/>
								{source === "describe" && describeFill?.regionQuote && describeFill.regionSetTo === values.region ? (
									<span className="text-ui-xs text-muted-foreground">
										{t("describe.fromDescription", { quote: describeFill.regionQuote })}
									</span>
								) : values.region === regionDeduced.region ? (
									<span className="text-ui-xs text-muted-foreground">
										{regionReasonText(t, regionDeduced.reason, cloudName)}
									</span>
								) : null}
							</div>
							)}
							{errors.region?.message ? (
								<p role="alert" className="mt-2 text-ui-sm text-destructive">
									{errors.region.message}
								</p>
							) : null}
						</FieldRow>
					) : null}

					<FieldRow label={t("fields.projectName")} htmlFor="project_name">
						<Input
							id="project_name"
							aria-label={t("fields.projectName")}
							autoComplete="off"
							placeholder="my-project"
							aria-invalid={nameError !== null}
							aria-describedby={nameError ? "project_name_error" : undefined}
							className="max-w-md"
							{...form.register("name")}
						/>
						{nameError ? (
							<div className="mt-2 flex flex-wrap items-center gap-2">
								<p
									id="project_name_error"
									role={errors.name ? "alert" : "status"}
									className="text-ui-sm text-destructive"
								>
									{nameError}
								</p>
								{freeName !== null && ruleError === null ? (
									<Button
										type="button"
										variant="outline"
										size="sm"
										onClick={() => form.setValue("name", freeName, { shouldDirty: true, shouldValidate: true })}
									>
										{t("name.useFree", { name: freeName })}
									</Button>
								) : null}
							</div>
						) : null}
						{ruleError === null ? (
							<p className="mt-2 font-mono text-ui-sm text-muted-foreground" aria-busy={checking || undefined}>
								{orgSlug}/<span className="text-foreground">{slug}</span>
								{checkFailed ? (
									<span className="ml-2 font-sans text-muted-foreground">· {t("nameCheckFailed")}</span>
								) : availability?.available === true && !checking ? (
									<span className="ml-2 font-sans text-muted-foreground">· {t("name.available")}</span>
								) : null}
								{namedAfter !== null ? (
									<span className="ml-3 inline-flex items-center gap-1 font-sans text-muted-foreground">
										<GitBranch aria-hidden="true" className="size-3" />
										{t("name.namedAfter", { repo: namedAfter })}
									</span>
								) : null}
							</p>
						) : null}
						{ruleError === null && spellsInLatin(values.name) ? (
							<p className="mt-1 text-ui-sm text-muted-foreground">{t("name.latinSpelling")}</p>
						) : null}
					</FieldRow>

					{(source === "import" || (source === "describe" && described !== null)) && needsCloud ? (
						<FieldRow label={t("fields.estimate")}>
							<EstimateLine
								proposalReady={source === "describe" ? described !== null : proposal?.state === "ready"}
								scansRunning={source === "import" && !allScanned}
								price={values.identityId ? prices.get(values.identityId) : undefined}
								placement={estimatePlacement}
								comparison={source === "import" ? comparison : null}
							/>
						</FieldRow>
					) : null}
				</div>

				<WizardFormError message={wizard.formError} />
				{timedOut && !pending ? (
					<Notice
						tone="problem"
						raised
						action={{ label: t("timeout.retry"), onSelect: () => void wizard.submit() }}
					>
						{t("timeout.body", { name: values.name.trim() })}
					</Notice>
				) : null}

				<div className="flex flex-wrap items-center justify-between gap-4 border-t border-border pt-5">
					<div className="min-w-70 flex-1 space-y-1">
						{scansLine ? (
							<p role="status" className="text-ui-md text-foreground">
								{scansLine}
							</p>
						) : null}
						{/* Why Create is disabled, as text beside it: the button's tooltip and description
						    say it too, but a reason that only appears on hover is one most people never
						    see. */}
						{blocker && !pending ? (
							<p data-slot="create-blocked" className="text-ui-md text-foreground">
								{blocker}
							</p>
						) : null}
						{blocker === null && summary !== null ? (
							<p data-slot="create-summary" className="text-ui-md text-foreground">
								{summaryText(t, summary)}
							</p>
						) : null}
						{blocker === null ? <p className="text-ui-sm text-muted-foreground">{t("draftNote")}</p> : null}
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<AgentToggle open={agent.open} panelId={agent.panelId} onToggle={agent.toggle} />
						<WizardFooter
							back={null}
							primary={{ kind: "submit", label: t("submit"), onPress: () => void wizard.submit() }}
							pending={pending}
							disabledReason={blocker ?? undefined}
						/>
					</div>
				</div>
				{agent.open ? (
					<AgentPanel panelId={agent.panelId} request={agentRequest} gap={agentGap(values)} />
				) : null}
			</form>
			{cloudConnect.dialog}
		</FormProvider>
	);
}

/**
 * What the found table shows: the merged proposal's components, shaped and priced for the chosen
 * account once its price is in (the shapes follow the cloud), on that cloud's shapes while it is
 * priced, and cloud-neutral with no account. Null until the proposal is ready.
 */
function foundOf(
	merged: readonly ProposalChange[] | null,
	on: { provider: CloudProviderSlug; region: string; price: AccountPrice | undefined } | null,
): { rows: FoundRow[]; pricing: FoundPricing } | null {
	if (merged === null) return null;
	if (on === null) return { rows: foundRows(merged, null), pricing: { state: "unpriced" } };
	const cloud = cloudDisplayName(on.provider);
	const price = on.price;
	if (price === undefined || price.status === "PRICING") {
		return { rows: foundRows(merged, on.provider), pricing: { state: "pricing", cloud } };
	}
	if (price.status !== "PRICED") return { rows: foundRows(merged, on.provider), pricing: { state: "failed" } };
	return {
		rows: foundRows(price.changes, on.provider),
		pricing: { state: "priced", cloud, region: on.region, basis: price.basis, total: price.monthly },
	};
}

/**
 * The Estimate row of an import (GIT-A2): what the merged proposal would cost where it is placed, in
 * the words the board uses — "live prices" or "built-in prices". Not priced while scans run, and not
 * placed without an account: each cloud's list-price estimate is shown instead ({@link CloudEstimates}),
 * the proposal is attached unpriced and the board asks for an account.
 */
function EstimateLine({
	proposalReady,
	scansRunning,
	price,
	placement,
	comparison,
}: {
	proposalReady: boolean;
	scansRunning: boolean;
	price: AccountPrice | undefined;
	placement: string | null;
	/** Null for a described project: it has no scan to compare. */
	comparison: ScansComparison | null;
}) {
	const t = useTranslations("projects.create.estimate");
	const line = (text: string) => <p className="pt-2 text-ui-sm text-muted-foreground">{text}</p>;
	if (scansRunning || !proposalReady) return line(t("afterScans"));
	if (placement === null) return comparison ? <CloudEstimates comparison={comparison} /> : line(t("needsAccount"));
	if (price === undefined || price.status === "PRICING") {
		return (
			<div className="space-y-1 pt-2" role="status" aria-label={t("pricingOn", { placement })}>
				<Skeleton className="h-5 w-24" />
				<p className="text-ui-xs text-muted-foreground">{t("whileLoading")}</p>
			</div>
		);
	}
	if (price.status === "REFUSED" || price.status === "ERROR" || price.monthly === null) {
		return line(t("notPriced"));
	}
	const fallback = price.basis === "fallback";
	return (
		<div className="space-y-1 pt-2">
			<p className="text-ui-sm text-muted-foreground">
				{t.rich(fallback ? "pricedBuiltIn" : "pricedLive", {
					amount: formatMonthlyRate(price.monthly),
					placement,
					strong: (chunks) => <span className="font-mono text-ui-md text-foreground">{chunks}</span>,
				})}
			</p>
			{fallback ? (
				<p className="text-ui-xs text-muted-foreground">
					{t("fallbackNote")}
				</p>
			) : null}
		</div>
	);
}

/**
 * What the scanned stack would cost on each cloud with no account chosen: list prices, cheapest
 * first, labelled as an estimate with what they leave out. A cloud with a part nobody has a price
 * for is named without a figure, never ranked.
 */
function CloudEstimates({ comparison }: { comparison: ScansComparison }) {
	const t = useTranslations("projects.create.estimate");
	if (comparison.status === "PRICING") {
		return (
			<div className="space-y-1 pt-2" role="status" aria-label={t("comparing")}>
				<Skeleton className="h-5 w-48" />
			</div>
		);
	}
	if (comparison.status === "ERROR") {
		return <p className="pt-2 text-ui-sm text-muted-foreground">{t("notCompared")}</p>;
	}
	const { ranked, notEstimated } = comparison.comparison;
	return (
		<div className="space-y-2 pt-2">
			<dl aria-label={t("perCloud")} className="grid w-fit grid-cols-2 gap-x-6 gap-y-1 text-ui-sm">
				{ranked.map((cost) => (
					<div key={cost.provider} className="contents">
						<dt className="text-muted-foreground">{PROVIDERS[cost.provider].shortName}</dt>
						<dd className="font-mono text-foreground">{formatMonthlyRate(cost.monthly)}</dd>
					</div>
				))}
				{notEstimated.map((cloud) => (
					<div key={cloud.provider} className="contents">
						<dt className="text-muted-foreground">{PROVIDERS[cloud.provider].shortName}</dt>
						<dd className="text-muted-foreground">{t("notEstimated")}</dd>
					</div>
				))}
			</dl>
			<p className="text-ui-xs text-muted-foreground">{t("listPrices")}</p>
		</div>
	);
}

/** The canvas link for a new project; the project's own page when the seed is refused. */
function handoffHref(
	orgSlug: string,
	projectSlug: string,
	seed: CanvasSeed,
	offered: readonly CloudProviderSlug[],
): string {
	try {
		return canvasHandoffHref(orgSlug, projectSlug, seed, offered);
	} catch {
		return projectHref(orgSlug, projectSlug);
	}
}
