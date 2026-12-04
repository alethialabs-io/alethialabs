"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Creating this self-hosted instance's GitHub App, inside the GitHub connector's sheet (GIT-G8,
// #6882; canvas 2026-12-04, signed off). It extends G3 and adds no page:
//
//   - no App yet, instance admin → 1 Owner and name, 2 Review, then Continue on GitHub, which POSTs
//     the manifest to github.com as GitHub's manifest flow requires (a form, not a link);
//   - a setup in progress → waiting for GitHub (Open GitHub again, Start over);
//   - the address cannot carry an App → why, and the setting that fixes it;
//   - no App yet, anyone else → who the instance admins are, and a message to copy for them;
//   - an App exists → for admins, "This instance's GitHub App" with its verified webhook, above G3's
//     unchanged Alethia app section.
//
// Everything is decided on the server (app/api/git/app-registration/**): what this reads is
// `GET …/status`, which already leaves out what the viewer may not see. The routes re-check the admin
// list whatever this component showed.

import { zodResolver } from "@hookform/resolvers/zod";
import { formatDate } from "@repo/format";
import { Button } from "@repo/ui/button";
import { copyText } from "@repo/ui/copy-text";
import { Form, FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { SectionHeading } from "@repo/ui/section-heading";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { Skeleton } from "@repo/ui/skeleton";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { StatusCallout } from "@/components/connectors/connection-ui";
import {
	addressProblem,
	adminRequestMessage,
	DISCARDED_APP_PARAM,
	parseDiscardedApp,
	parseRegistrationOutcome,
	REGISTRATION_PARAM,
	registrationOutcomeSentence,
	webhookFailureSentence,
	webhookLabel,
} from "@/components/connectors/github-app-setup-copy";
import type { RegistrationOutcome } from "@/lib/git/app-registration/callback";
import {
	GITHUB_APP_NAME_MAX,
	type GitHubAppSetupStatus,
	gitHubAppSetupStatusSchema,
	type RegistrationLaunch,
	type RegistrationStart,
	registrationLaunchSchema,
	registrationStartSchema,
	type WebhookState,
	webhookCheckSchema,
} from "@/lib/git/app-registration/wire";
import {
	GITHUB_APP_EVENTS,
	GITHUB_APP_PERMISSION_REASONS,
	GITHUB_APP_PERMISSIONS,
} from "@/lib/git/github-app/manifest";
import { GITHUB_PERMISSION_LABEL, GITHUB_PERMISSION_ORDER } from "@/components/connectors/github-app-sheet";
import { hrefWithParamPatch } from "@/lib/query/view-url-params";

const API = "/api/git/app-registration";

/** The cancel route's answer. */
const cancelSchema = z.object({ cancelled: z.boolean() });

/** The status query's key; the card and the sheet share it. */
export const GITHUB_APP_SETUP_KEY = ["github-app-setup", "status"] as const;

/** An error a setup route answered with: its one sentence, never anything GitHub sent. */
class SetupRequestError extends Error {
	constructor(
		message: string,
		readonly reason: string | null,
	) {
		super(message);
		this.name = "SetupRequestError";
	}
}

/**
 * The sentence to show for a failed setup call: the route's own sentence (written by
 * lib/git/app-registration/start.ts `refusalResponse` or the route), or one of ours when the request
 * never got an answer — never a raw error's text such as "Failed to fetch".
 */
function setupErrorSentence(err: unknown): string {
	return err instanceof SetupRequestError ? err.message : "Couldn't reach the console. Check your connection and try again.";
}

/** Calls one setup route and returns its JSON parsed by `schema`, or throws its sentence. */
async function callSetup<T>(path: string, schema: z.ZodType<T>, init?: { body?: object }): Promise<T> {
	const res = await fetch(`${API}/${path}`, {
		method: init ? "POST" : "GET",
		headers: init ? { "Content-Type": "application/json" } : undefined,
		body: init ? JSON.stringify(init.body ?? {}) : undefined,
		cache: "no-store",
	});
	const body: unknown = await res.json().catch(() => null);
	if (!res.ok) {
		const error = body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : null;
		const reason = body && typeof body === "object" && "reason" in body && typeof body.reason === "string" ? body.reason : null;
		throw new SetupRequestError(error ?? "The request failed. Try again.", reason);
	}
	const parsed = schema.safeParse(body);
	if (!parsed.success) throw new SetupRequestError("The console answered with something this page can't read. Reload it.", null);
	return parsed.data;
}

/** The setup status, read once per sheet open and on focus. */
export function useGitHubAppSetupStatus(enabled = true) {
	return useQuery({
		queryKey: GITHUB_APP_SETUP_KEY,
		queryFn: () => callSetup("status", gitHubAppSetupStatusSchema),
		enabled,
		refetchOnWindowFocus: true,
		staleTime: 10_000,
	});
}

/**
 * Sends the browser to GitHub with the manifest: a POSTed form in a new tab, because GitHub's
 * manifest flow takes the manifest as a form field named `manifest` and accepts no GET.
 */
function continueOnGitHub(launch: RegistrationLaunch): void {
	const form = document.createElement("form");
	form.method = "post";
	form.action = launch.action;
	form.target = "_blank";
	form.rel = "noopener";
	const field = document.createElement("input");
	field.type = "hidden";
	field.name = "manifest";
	field.value = launch.manifest;
	form.appendChild(field);
	document.body.appendChild(form);
	form.submit();
	form.remove();
}

/** One label/value line. */
function Fact({ label, children }: { label: string; children: React.ReactNode }) {
	return (
		<div className="flex items-baseline justify-between gap-3 text-ui-sm">
			<dt className="shrink-0 text-muted-foreground">{label}</dt>
			<dd className="min-w-0 break-all text-right text-foreground">{children}</dd>
		</div>
	);
}

/** "1 Owner › 2 Review › 3 On GitHub", the current step in the foreground. */
function Steps({ current }: { current: 1 | 2 | 3 }) {
	const steps = ["Owner", "Review", "On GitHub"] as const;
	return (
		<ol className="flex flex-wrap items-center gap-1.5 font-mono text-ui-2xs uppercase tracking-wide" aria-label="Setup steps">
			{steps.map((label, i) => (
				<li
					key={label}
					aria-current={i + 1 === current ? "step" : undefined}
					className={i + 1 === current ? "text-foreground" : "text-muted-foreground"}
				>
					{i + 1} {label}
					{i < steps.length - 1 && <span className="ml-1.5 text-muted-foreground" aria-hidden>›</span>}
				</li>
			))}
		</ol>
	);
}

/** Step 1: who owns the App on GitHub, and its name. react-hook-form + the start route's own schema. */
function OwnerStep({
	orgSlug,
	initial,
	onCancel,
	onReview,
}: {
	orgSlug: string;
	initial: RegistrationStart | null;
	onCancel: () => void;
	onReview: (values: RegistrationStart) => void;
}) {
	const form = useForm<RegistrationStart>({
		resolver: zodResolver(registrationStartSchema),
		defaultValues: initial ?? { owner: { kind: "organization", login: "" }, name: `Alethia ${orgSlug}`.slice(0, GITHUB_APP_NAME_MAX), orgSlug },
		mode: "onSubmit",
	});
	const ownerKind = useWatch({ control: form.control, name: "owner.kind" });
	const name = useWatch({ control: form.control, name: "name" });
	return (
		<Form {...form}>
			<form className="space-y-4" onSubmit={form.handleSubmit(onReview)} data-slot="github-app-setup-owner">
				<dl>
					<Fact label="Where">github.com</Fact>
				</dl>
				<p className="text-ui-2xs text-muted-foreground">GitHub Enterprise Server is not supported.</p>
				<div className="space-y-2">
					<p className="text-ui-xs font-medium text-foreground">Who owns the App on GitHub</p>
					<SegmentedControl
						label="Who owns the App on GitHub"
						value={ownerKind}
						onChange={(kind) =>
							form.setValue("owner", kind === "organization" ? { kind, login: "" } : { kind }, { shouldValidate: false })
						}
						options={[
							{ value: "organization", label: "A GitHub organization" },
							{ value: "personal", label: "My personal account" },
						]}
					/>
					<p className="text-ui-xs leading-relaxed text-muted-foreground">
						{ownerKind === "organization"
							? "Recommended: it outlives any one person. You must own the organization, or have been allowed to manage its apps."
							: "For a trial instance. If you leave, the App leaves with you."}
					</p>
				</div>
				{ownerKind === "organization" && (
					<FormField
						control={form.control}
						name="owner.login"
						render={({ field }) => (
							<FormItem>
								<FormLabel>GitHub organization</FormLabel>
								<FormControl>
									<Input {...field} value={field.value ?? ""} placeholder="acme" autoComplete="off" spellCheck={false} />
								</FormControl>
								<FormDescription>The name in github.com/‹name›.</FormDescription>
								<FormMessage />
							</FormItem>
						)}
					/>
				)}
				<FormField
					control={form.control}
					name="name"
					render={({ field }) => (
						<FormItem>
							<FormLabel>App name</FormLabel>
							<FormControl>
								<Input {...field} autoComplete="off" />
							</FormControl>
							<FormDescription>
								Unique across all of GitHub. You can change it on GitHub before you create it. {name.trim().length} /{" "}
								{GITHUB_APP_NAME_MAX}
							</FormDescription>
							<FormMessage />
						</FormItem>
					)}
				/>
				<div className="flex gap-2">
					<Button type="button" variant="outline" className="flex-1" onClick={onCancel}>
						Cancel
					</Button>
					<Button type="submit" className="flex-1">
						Review
					</Button>
				</div>
			</form>
		</Form>
	);
}

/** Step 2: everything GitHub will be told, read from manifest.ts, then Continue on GitHub. */
function ReviewStep({
	values,
	address,
	pending,
	error,
	onBack,
	onContinue,
}: {
	values: RegistrationStart;
	address: Extract<GitHubAppSetupStatus["address"], { ok: true }>;
	pending: boolean;
	error: string | null;
	onBack: () => void;
	onContinue: () => void;
}) {
	const owner = values.owner.kind === "organization" ? values.owner.login : null;
	return (
		<div className="space-y-4" data-slot="github-app-setup-review">
			<dl className="space-y-1.5">
				<Fact label="Owner">{owner ? `github.com/${owner} (organization)` : "Your personal GitHub account"}</Fact>
				<Fact label="Name">{values.name}</Fact>
				<Fact label="Who can install">{owner ? `Only ${owner}. The App is private.` : "Only you. The App is private."}</Fact>
			</dl>
			<div className="space-y-2">
				<p className="text-ui-xs font-medium text-foreground">What it asks GitHub for</p>
				<dl className="space-y-2">
					{GITHUB_PERMISSION_ORDER.map((p) => (
						<div key={p}>
							<dt className="font-mono text-ui-2xs text-foreground">
								{GITHUB_PERMISSION_LABEL[p]}: {GITHUB_APP_PERMISSIONS[p]}
							</dt>
							<dd className="text-ui-xs leading-relaxed text-muted-foreground">{GITHUB_APP_PERMISSION_REASONS[p]}</dd>
						</div>
					))}
				</dl>
				<p className="text-ui-2xs text-muted-foreground">Events: {GITHUB_APP_EVENTS.join(" · ")}</p>
				<p className="text-ui-2xs text-muted-foreground">
					Not asked: workflows, administration, issues, members, webhooks on repositories.
				</p>
			</div>
			<div className="space-y-1.5">
				<p className="text-ui-xs font-medium text-foreground">Where GitHub will call this instance</p>
				<dl className="space-y-1.5">
					<Fact label="Webhook">{address.webhookUrl}</Fact>
					<Fact label="After install">{address.installCallbackUrl}</Fact>
					<Fact label="After create">{address.registrationCallbackUrl}</Fact>
				</dl>
				<p className="text-ui-xs leading-relaxed text-muted-foreground">
					GitHub must reach {address.origin} from the internet. On a private network, the App is created but pull
					requests are never planned.
				</p>
			</div>
			{error && (
				<StatusCallout variant="error" title="Couldn't start the setup" live>
					{error}
				</StatusCallout>
			)}
			<div className="space-y-1.5">
				<Button className="w-full" pending={pending} onClick={onContinue}>
					Continue on GitHub
					<ExternalLink className="ml-1.5 size-3.5" aria-hidden />
				</Button>
				<p className="text-center text-ui-2xs text-muted-foreground">
					GitHub opens with this filled in. Check the name and click Create GitHub App. You come back here; the link is
					valid for 1 hour.
				</p>
				<Button variant="ghost" className="w-full" onClick={onBack}>
					Back
				</Button>
			</div>
		</div>
	);
}

/** The setup in progress: who started it, until when, and what to do if GitHub never sends them back. */
function WaitingStep({
	pending,
	busy,
	onReopen,
	onStartOver,
	onStartOwn,
}: {
	pending: NonNullable<GitHubAppSetupStatus["pending"]>;
	busy: "reopen" | "cancel" | null;
	onReopen: () => void;
	onStartOver: () => void;
	onStartOwn: () => void;
}) {
	const owner = pending.ownerLogin ?? "your personal account";
	return (
		<div className="space-y-4" data-slot="github-app-setup-waiting">
			<div className="space-y-1">
				<p className="text-ui-sm font-medium text-foreground">Finish on GitHub</p>
				<p className="text-ui-sm leading-relaxed text-muted-foreground">
					{pending.startedByViewer
						? "A GitHub tab opened with the App filled in. Click Create GitHub App there. This page updates when GitHub sends you back."
						: `${pending.startedBy.label} is creating the App on GitHub. It updates here when GitHub sends them back.`}
				</p>
			</div>
			<dl className="space-y-1.5">
				<Fact label="Started">
					by {pending.startedByViewer ? "you" : pending.startedBy.label}, {formatDate(pending.startedAt, "datetime")}
				</Fact>
				<Fact label="Valid until">{formatDate(pending.expiresAt, "datetime")}</Fact>
				<Fact label="Owner · name">
					{owner} · {pending.appName}
				</Fact>
			</dl>
			{pending.startedByViewer ? (
				<div className="space-y-2">
					<div className="flex gap-2">
						<Button className="flex-1" pending={busy === "reopen"} onClick={onReopen}>
							Open GitHub again
						</Button>
						<Button variant="outline" className="flex-1" pending={busy === "cancel"} onClick={onStartOver}>
							Start over
						</Button>
					</div>
					<div className="space-y-1 text-ui-xs leading-relaxed text-muted-foreground">
						<p>
							Closed the tab, or GitHub said the name is taken? Open GitHub again: the same link works until it expires,
							and you can rename there.
						</p>
						<p>
							Another admin started too? Only the first App to come back is kept; the later one is refused and named so it
							can be deleted on GitHub.
						</p>
					</div>
				</div>
			) : (
				<Button variant="outline" className="w-full" onClick={onStartOwn}>
					Start your own setup
				</Button>
			)}
		</div>
	);
}

/** Why the address cannot carry an App, shown instead of the steps. */
function BlockedStep({ address }: { address: Extract<GitHubAppSetupStatus["address"], { ok: false }> }) {
	const { problem, fix } = addressProblem(address.reason, address.address, address.setting);
	return (
		<div data-slot="github-app-setup-blocked">
			<StatusCallout variant="error" title="This instance's address can't receive GitHub webhooks">
				{`${problem} ${fix}`}
			</StatusCallout>
		</div>
	);
}

/** What anyone who is not an instance admin sees while there is no App. */
function MemberView({ admins, orgSlug }: { admins: string[]; orgSlug: string }) {
	const onCopy = async () => {
		const ok = await copyText(adminRequestMessage(window.location.origin, orgSlug));
		if (ok) toast.success("Message copied.");
		else toast.error("Couldn't copy. Select the admins' emails and write to them.");
	};
	return (
		<div className="space-y-3" data-slot="github-app-setup-member">
			<p className="text-ui-sm font-medium text-foreground">This instance has no GitHub App yet</p>
			<p className="text-ui-sm leading-relaxed text-muted-foreground">
				An instance admin creates it once, for every organization here. Until then, GitHub repositories can&apos;t be
				connected. GitLab and Bitbucket work as usual.
			</p>
			{admins.length > 0 ? (
				<>
					<p className="text-ui-sm text-foreground">
						Instance admins: <span className="break-all">{admins.join(", ")}</span>
					</p>
					<Button variant="outline" className="w-full" onClick={() => void onCopy()}>
						Copy a message for them
					</Button>
				</>
			) : (
				<p className="text-ui-sm leading-relaxed text-muted-foreground">
					This instance names no instance admin. Whoever runs it sets ALETHIA_INSTANCE_ADMINS to the admins&apos; emails.
				</p>
			)}
		</div>
	);
}

/** One webhook state as a sentence block, with Check again for anything short of verified. */
function WebhookBlock({
	webhook,
	webhookUrl,
	checking,
	onCheck,
}: {
	webhook: WebhookState | null;
	webhookUrl: string | null;
	checking: boolean;
	onCheck: () => void;
}) {
	if (checking) {
		return (
			<p className="text-ui-sm text-muted-foreground" role="status">
				Checking that GitHub can reach this instance…
			</p>
		);
	}
	if (webhook?.state === "verified") {
		return (
			<div className="space-y-1">
				<p className="text-ui-sm font-medium text-foreground">Webhook verified</p>
				<p className="text-ui-xs leading-relaxed text-muted-foreground">
					GitHub reached {webhookUrl ?? "this instance"} and the signature matched, {formatDate(webhook.checkedAt, "datetime")}.
				</p>
			</div>
		);
	}
	const failure = webhook?.state === "failed" ? webhookFailureSentence(webhook.reason, webhookUrl ?? "the webhook address") : null;
	return (
		<div className="space-y-2">
			<p className="text-ui-sm font-medium text-foreground">{webhookLabel(webhook)}</p>
			<p className="text-ui-xs leading-relaxed text-muted-foreground">
				{failure
					? `${failure.problem} ${failure.fix}`
					: "Until GitHub reaches this instance, pull requests are not planned and merges are not applied. Installing still works."}
			</p>
			<Button variant="outline" size="sm" onClick={onCheck}>
				Check again
			</Button>
		</div>
	);
}

/** "This instance's GitHub App", for instance admins, above G3's Alethia app section. */
function RegistrationBlock({
	status,
	webhook,
	checking,
	onCheck,
}: {
	status: GitHubAppSetupStatus;
	webhook: WebhookState | null;
	checking: boolean;
	onCheck: () => void;
}) {
	const registration = status.registration;
	if (!registration) return null;
	const webhookUrl = status.address?.ok ? status.address.webhookUrl : null;
	return (
		<section className="space-y-3" data-slot="github-app-registration">
			<SectionHeading level={3} title="This instance's GitHub App" />
			<div className="flex items-baseline justify-between gap-2">
				<p className="text-ui-sm font-medium text-foreground">{registration.name}</p>
				<span className="font-mono text-ui-2xs text-muted-foreground">app {registration.appId}</span>
			</div>
			<dl className="space-y-1.5">
				<Fact label="Owner">{registration.ownerLogin ? `github.com/${registration.ownerLogin}` : "—"}</Fact>
				<Fact label="Created">
					{registration.createdBy ? `by ${registration.createdBy.label}, ` : ""}
					{formatDate(registration.createdAt)}
				</Fact>
				<Fact label="Keys">Stored encrypted on this instance</Fact>
			</dl>
			{registration.settingsUrl && (
				<Button
					variant="outline"
					size="sm"
					nativeButton={false}
					render={<a href={registration.settingsUrl} target="_blank" rel="noopener noreferrer" />}
				>
					Open on GitHub
					<ExternalLink className="ml-1.5 size-3.5" aria-hidden />
				</Button>
			)}
			<WebhookBlock webhook={webhook} webhookUrl={webhookUrl} checking={checking} onCheck={onCheck} />
		</section>
	);
}

/**
 * The setup, in the GitHub sheet. `appMissing` is G3's `not_configured`: the steps are drawn only
 * then. With an App, only an admin's "This instance's GitHub App" block is drawn.
 */
export function GitHubAppSetup({ appMissing }: { appMissing: boolean }) {
	const { org: orgSlug } = useParams<{ org: string }>();
	const queryClient = useQueryClient();
	const status = useGitHubAppSetupStatus();
	const router = useRouter();
	const pathname = usePathname();
	const searchParams = useSearchParams();

	// The callback's answer, read from the address once and then removed, so a refresh does not repeat
	// it. Read WHILE RENDERING (`undefined` → set once), as the board reads `?github_app=`; the effect
	// only removes the params.
	const [returned, setReturned] = useState<
		{ outcome: RegistrationOutcome; discarded: string | null } | null | undefined
	>(undefined);
	const returnParam = searchParams.get(REGISTRATION_PARAM);
	if (returned === undefined && returnParam !== null) {
		const outcome = parseRegistrationOutcome(returnParam);
		setReturned(outcome ? { outcome, discarded: parseDiscardedApp(searchParams.get(DISCARDED_APP_PARAM)) } : null);
	}
	const returnHandled = useRef(false);
	useEffect(() => {
		if (returnHandled.current || returned === undefined) return;
		returnHandled.current = true;
		router.replace(
			hrefWithParamPatch(pathname, searchParams.toString(), { [REGISTRATION_PARAM]: null, [DISCARDED_APP_PARAM]: null }),
			{ scroll: false },
		);
		// pathname and searchParams are intentionally excluded — the ref makes this run once.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [returned, router]);

	const [step, setStep] = useState<"idle" | "owner" | "review">("idle");
	const [values, setValues] = useState<RegistrationStart | null>(null);
	const [webhook, setWebhook] = useState<WebhookState | null>(null);

	const refresh = () => queryClient.invalidateQueries({ queryKey: GITHUB_APP_SETUP_KEY });

	const start = useMutation({
		mutationFn: (v: RegistrationStart) => callSetup("start", registrationLaunchSchema, { body: v }),
		onSuccess: (launch) => {
			continueOnGitHub(launch);
			setStep("idle");
			void refresh();
		},
	});
	const reopen = useMutation({
		mutationFn: () => callSetup("resume", registrationLaunchSchema, { body: {} }),
		onSuccess: continueOnGitHub,
		onError: (err) => toast.error(setupErrorSentence(err)),
	});
	const cancel = useMutation({
		mutationFn: () => callSetup("cancel", cancelSchema, { body: {} }),
		onSuccess: () => {
			setStep("owner");
			void refresh();
		},
		onError: (err) => toast.error(setupErrorSentence(err)),
	});
	const check = useMutation({
		mutationFn: () => callSetup("webhook-check", webhookCheckSchema, { body: {} }),
		onSuccess: (r) => {
			setWebhook(r.webhook);
			void refresh();
		},
		onError: (err) => toast.error(setupErrorSentence(err)),
	});

	// A created App is checked once, on arrival: GitHub's first ping usually came before the secret was stored.
	const checkedOnArrival = useRef(false);
	const data = status.data;
	useEffect(() => {
		if (checkedOnArrival.current || returned?.outcome !== "created" || !data?.registration || !data.viewerIsAdmin) return;
		checkedOnArrival.current = true;
		toast.success(`GitHub App created. Install it on ${data.registration.ownerLogin ?? "your account"} to connect repositories.`);
		if (data.registration.webhook?.state !== "verified") check.mutate();
		// `check` is stable for this purpose; the ref makes this run once.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [returned, data]);

	if (status.isPending) {
		return (
			<div className="space-y-2" aria-hidden>
				<Skeleton className="h-4 w-2/3" />
				<Skeleton className="h-4 w-1/2" />
			</div>
		);
	}
	if (status.isError || !data || data.deployment === "hosted") return null;

	const notice =
		returned && returned.outcome !== "created"
			? registrationOutcomeSentence(returned.outcome, {
					existingName: data.registration?.name,
					existingBy: data.registration?.createdBy?.label,
					discarded: returned.discarded,
				})
			: null;
	const noticeBlock = notice && (
		<StatusCallout variant={notice.tone === "success" ? "success" : "error"} title="Back from GitHub" live>
			{notice.sentence}
		</StatusCallout>
	);

	if (data.registration) {
		if (!data.viewerIsAdmin) return noticeBlock || null;
		return (
			<div className="space-y-3">
				{noticeBlock}
				<RegistrationBlock
					status={data}
					webhook={webhook ?? data.registration.webhook}
					checking={check.isPending}
					onCheck={() => check.mutate()}
				/>
			</div>
		);
	}
	if (!appMissing) return null;

	let body: React.ReactNode;
	if (!data.viewerIsAdmin) {
		body = <MemberView admins={data.instanceAdmins} orgSlug={orgSlug} />;
	} else if (data.address && !data.address.ok) {
		body = <BlockedStep address={data.address} />;
	} else if (data.pending && step === "idle") {
		body = (
			<WaitingStep
				pending={data.pending}
				busy={reopen.isPending ? "reopen" : cancel.isPending ? "cancel" : null}
				onReopen={() => reopen.mutate()}
				onStartOver={() => cancel.mutate()}
				onStartOwn={() => setStep("owner")}
			/>
		);
	} else if (step === "review" && values && data.address?.ok) {
		body = (
			<ReviewStep
				values={values}
				address={data.address}
				pending={start.isPending}
				error={start.error ? setupErrorSentence(start.error) : null}
				onBack={() => setStep("owner")}
				onContinue={() => start.mutate(values)}
			/>
		);
	} else if (step === "owner") {
		body = (
			<OwnerStep
				orgSlug={orgSlug}
				initial={values}
				onCancel={() => setStep("idle")}
				onReview={(v) => {
					setValues(v);
					start.reset();
					setStep("review");
				}}
			/>
		);
	} else {
		body = (
			<div className="space-y-3">
				<p className="text-ui-sm leading-relaxed text-muted-foreground">
					Every self-hosted Alethia has its own App, because GitHub sends its webhooks to this instance&apos;s address.
					You create it once, for every organization on this instance: about two minutes, on github.com.
				</p>
				<Button className="w-full" onClick={() => setStep("owner")}>
					Set up GitHub App
				</Button>
			</div>
		);
	}

	return (
		<section className="space-y-3" data-slot="github-app-setup">
			<SectionHeading level={3} title="Create this instance's GitHub App" />
			{data.viewerIsAdmin && !(data.address && !data.address.ok) && (
				<Steps current={step === "review" ? 2 : data.pending && step === "idle" ? 3 : 1} />
			)}
			{noticeBlock}
			{body}
		</section>
	);
}

/**
 * The GitHub card's action while this instance has no App (canvas card states 1–3): "Set up GitHub
 * App" for an instance admin, "Continue" while a setup is in progress, "Details" for anyone else —
 * each opens the GitHub sheet, where the setup lives. On the hosted service, or until the status is
 * read, `fallback` (G3's "Unavailable") is drawn instead.
 */
export function GitHubAppSetupAction({
	name,
	onManage,
	fallback,
}: {
	name: string;
	onManage: () => void;
	fallback: React.ReactNode;
}) {
	const status = useGitHubAppSetupStatus();
	const data = status.data;
	if (!data || data.deployment !== "self_hosted" || data.registration) return <>{fallback}</>;
	if (!data.viewerIsAdmin) {
		return (
			<Button variant="ghost" size="sm" className="h-7 px-2.5 text-xs" aria-label={`Details of ${name}`} onClick={onManage}>
				Details
			</Button>
		);
	}
	const label = data.pending ? "Continue" : "Set up GitHub App";
	return (
		<Button size="sm" className="h-7 px-2.5 text-xs" aria-label={`${label}: ${name}`} onClick={onManage}>
			{label}
		</Button>
	);
}
