"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import { Input } from "@repo/ui/input";
import { SectionHeading } from "@repo/ui/section-heading";
import { SegmentedControl } from "@repo/ui/segmented-control";
import { StatusBadge } from "@repo/ui/status-badge";
import { Unlink } from "lucide-react";
import { useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { deleteGitBotCredential, saveGitBotCredential } from "@/app/server/actions/git-bot-credentials";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { StatusCallout, StoredNote } from "@/components/connectors/connection-ui";
import { connectorKeys } from "@/components/connectors/connectors-board";
import { FormRootError } from "@/components/forms/form-root-error";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import type { GitBotCredentialSummary } from "@/lib/git/bot-token/store";
import { useRelativeTime } from "@/components/time/relative-time";

/** The two providers a bot credential exists for. */
type BotProvider = "gitlab" | "bitbucket";

/** The provider's name, as sentences spell it. */
const NAMES: Record<BotProvider, string> = { gitlab: "GitLab", bitbucket: "Bitbucket" };

/** Whose GitLab token the form saves: a group's, a project's, or a dedicated bot user's. */
type GitlabOwner = "group" | "project" | "user";

/** The form's values. GitLab uses owner, namespace and token; Bitbucket namespace, clientId and clientSecret. */
interface BotFormValues {
	owner: GitlabOwner;
	namespace: string;
	token: string;
	clientId: string;
	clientSecret: string;
}

/** The form schema for one provider: each field that provider needs is required, under its own name. */
function botFormSchema(provider: BotProvider) {
	return z
		.object({
			owner: z.enum(["group", "project", "user"]),
			namespace: z.string(),
			token: z.string(),
			clientId: z.string(),
			clientSecret: z.string(),
		})
		.superRefine((v, ctx) => {
			const need = (key: keyof BotFormValues, message: string) => {
				if (!v[key].trim()) ctx.addIssue({ code: "custom", path: [key], message });
			};
			if (provider === "gitlab") {
				need("namespace", "Enter the group or project path.");
				need("token", "Paste the access token.");
			} else {
				need("namespace", "Enter the workspace slug.");
				need("clientId", "Paste the consumer key.");
				need("clientSecret", "Paste the consumer secret.");
			}
		});
}

/** How a GitLab group or project access token is created, as the steps the person follows. */
const GITLAB_ACCESS_TOKEN_STEPS = [
	"Group and project access tokens need GitLab Premium on gitlab.com (any tier on a self-managed GitLab). On gitlab.com Free, choose Bot user instead.",
	"In GitLab, open the group (or the project) that holds your apps repositories, then Settings → Access tokens → Add new token.",
	"Role: Reporter. Scopes: read_repository and self_rotate, and nothing else. Any expiry date: Alethia replaces the token at once and then every day.",
	"Paste the token below with the group or project path, for example acme/platform.",
];

/** How a dedicated bot user's personal access token is created: the path for every tier, gitlab.com Free included. */
const GITLAB_BOT_USER_STEPS = [
	"Create a separate GitLab account used only by Alethia, with an address you control. Never use a person's own account.",
	"In the group (or the project) that holds your apps repositories, open Manage → Members → Invite members, and add the bot account with the Reporter role.",
	"Signed in as the bot account, open Edit profile → Personal access tokens → Add new token. Scopes: read_repository and self_rotate, and nothing else. Any expiry date.",
	"Paste the token below with the group or project path. Alethia uses your own GitLab connection once, to check that the bot account is a Reporter or Developer there and not a Maintainer, Owner or administrator.",
];

/** How a Bitbucket bot OAuth client (Bitbucket's former "OAuth consumer") is created. */
const BITBUCKET_STEPS = [
	"In Bitbucket, open Workspace settings → Apps and features → OAuth clients → Add client.",
	"Turn on the client credentials grant. If Bitbucket asks for a callback URL, enter any URL (it is not used). Permissions: Repositories → Read, and nothing else.",
	"Paste the client's Key as the consumer key and its Secret as the consumer secret below, with the workspace slug, as in bitbucket.org/<workspace>.",
];

/** One saved credential: what it covers, its state, and Remove. */
function BotCredentialRow({
	credential,
	denied,
	onRemove,
}: {
	credential: GitBotCredentialSummary;
	denied: string | null;
	onRemove: () => void;
}) {
	const rel = useRelativeTime();
	const revoked = credential.status === "revoked";
	const needsAttention = revoked || credential.lastError !== null;
	return (
		<div className="flex items-start gap-2 rounded-lg border border-border/50 px-3 py-2">
			<div className="min-w-0 flex-1 space-y-1">
				<div className="flex flex-wrap items-center gap-1.5">
					<span className="truncate font-mono text-xs text-foreground">{credential.namespace}</span>
					<StatusBadge
						status={needsAttention ? "needs_attention" : "active"}
						tier={revoked ? "failed" : needsAttention ? "pending" : "active"}
						label={revoked ? "Replace credential" : needsAttention ? "Needs attention" : "Renewing"}
					/>
				</div>
				<p className="text-ui-2xs leading-relaxed text-muted-foreground">
					{credential.kind === "gitlab_group_token"
						? "Group access token"
						: credential.kind === "gitlab_project_token"
							? "Project access token"
							: credential.kind === "gitlab_personal_token"
								? "Bot user's personal access token"
								: `OAuth consumer ${credential.clientId ?? ""}`}
					{credential.rotatedAt && ` · rotated ${rel(credential.rotatedAt)}`}
					{credential.lastUsedAt && ` · last used ${rel(credential.lastUsedAt)}`}
				</p>
				{credential.lastError && (
					<p className="text-ui-2xs leading-relaxed text-destructive">{credential.lastError}</p>
				)}
			</div>
			<DisabledReason reason={denied}>
				<Button
					size="sm"
					variant="ghost"
					className="size-7 p-0 text-destructive hover:text-destructive"
					title={`Remove the credential for ${credential.namespace}`}
					aria-label={`Remove the credential for ${credential.namespace}`}
					onClick={onRemove}
				>
					<Unlink className="size-3.5" aria-hidden />
				</Button>
			</DisabledReason>
		</div>
	);
}

/**
 * The GitLab or Bitbucket sheet's bot credential section (#9434): the org's credentials from which
 * ArgoCD's read-only tokens are minted and renewed in-cluster, and a form to add or replace one. A
 * GitLab token is rotated the moment it is saved, so the copy the person pasted stops working; a
 * Bitbucket consumer mints a two-hour token per renewal. Without one, a GitLab or Bitbucket apps repo is
 * read with the deploying person's own OAuth token, which expires within hours.
 */
export function GitBotCredentialSection({
	provider,
	credentials,
	denied,
}: {
	provider: BotProvider;
	credentials: GitBotCredentialSummary[];
	/** Why the viewer may not manage connectors, or null when they may. */
	denied: string | null;
}) {
	const name = NAMES[provider];
	const schema = useMemo(() => botFormSchema(provider), [provider]);
	const form = useForm<BotFormValues>({
		resolver: zodResolver(schema),
		defaultValues: { owner: "group", namespace: "", token: "", clientId: "", clientSecret: "" },
		mode: "onSubmit",
	});
	const [refusal, setRefusal] = useState<string | null>(null);
	const [saved, setSaved] = useState<GitBotCredentialSummary | null>(null);
	const [removing, setRemoving] = useState<GitBotCredentialSummary | null>(null);

	const save = useActionMutation(saveGitBotCredential, {
		invalidates: connectorKeys(),
		form: { instance: form, fields: ["namespace", "token", "clientId", "clientSecret"] },
		onRefusal: (error) => setRefusal(error.message),
		onSuccess: (credential) => {
			setSaved(credential);
			form.reset();
		},
	});
	const remove = useActionMutation(deleteGitBotCredential, {
		invalidates: connectorKeys(),
		successMessage: "Bot credential removed.",
	});

	/** Sends the credential for this provider. */
	const onSubmit = form.handleSubmit((values) => {
		setRefusal(null);
		setSaved(null);
		save.submit(
			provider === "gitlab"
				? { provider, owner: values.owner, namespace: values.namespace, token: values.token }
				: { provider, namespace: values.namespace, clientId: values.clientId, clientSecret: values.clientSecret },
		);
	});
	const owner = form.watch("owner");

	return (
		<div className="space-y-3" data-slot="git-bot-credentials">
			<SectionHeading level={3} title="Bot credential for ArgoCD" />
			<p className="text-ui-sm leading-relaxed text-muted-foreground">
				{`ArgoCD reads a private ${name} repository with a read-only token Alethia mints from this credential and renews inside the cluster. Without one, it uses the deploying person's own ${name} token, which expires a few hours after each deploy.`}
			</p>

			{credentials.length > 0 && (
				<div className="space-y-2">
					{credentials.map((c) => (
						<BotCredentialRow key={c.id} credential={c} denied={denied} onRemove={() => setRemoving(c)} />
					))}
				</div>
			)}

			{saved && (
				<div role="status">
					<StatusCallout variant="success" title="Saved and verified">
						{provider === "gitlab"
							? `Alethia rotated the token, so the one you pasted no longer works. Repositories under ${saved.namespace} renew on the next deploy.`
							: `Repositories in ${saved.namespace} renew on the next deploy.`}
					</StatusCallout>
				</div>
			)}
			{refusal && (
				<div role="alert">
					<StatusCallout variant="error" title="Not saved">
						{refusal}
					</StatusCallout>
				</div>
			)}

			<ol className="list-decimal space-y-1 pl-4 text-ui-sm leading-relaxed text-muted-foreground">
				{(provider === "bitbucket" ? BITBUCKET_STEPS : owner === "user" ? GITLAB_BOT_USER_STEPS : GITLAB_ACCESS_TOKEN_STEPS).map((step) => (
					<li key={step}>{step}</li>
				))}
			</ol>

			<Form {...form}>
				<form onSubmit={onSubmit} noValidate className="space-y-3">
					{provider === "gitlab" && (
						<SegmentedControl
							label="Token of a"
							options={[
								{ value: "group", label: "Group" },
								{ value: "project", label: "Project" },
								{ value: "user", label: "Bot user" },
							]}
							value={owner}
							onChange={(value) => form.setValue("owner", value)}
						/>
					)}
					<FormField
						control={form.control}
						name="namespace"
						render={({ field }) => (
							<FormItem>
								<FormLabel className="text-xs font-medium text-foreground">
									{provider === "bitbucket"
										? "Workspace"
										: owner === "group"
											? "Group path"
											: owner === "project"
												? "Project path"
												: "Group or project path"}
								</FormLabel>
								<FormControl>
									<Input
										autoComplete="off"
										placeholder={provider === "gitlab" ? "acme/platform" : "acme"}
										className="h-9 border-border/60 font-mono text-sm"
										{...field}
									/>
								</FormControl>
								<FormMessage className="text-xs" />
							</FormItem>
						)}
					/>
					{provider === "gitlab" ? (
						<FormField
							control={form.control}
							name="token"
							render={({ field }) => (
								<FormItem>
									<FormLabel className="text-xs font-medium text-foreground">
										{owner === "user" ? "Bot account's personal access token" : "Access token"}
									</FormLabel>
									<FormControl>
										<Input type="password" autoComplete="off" className="h-9 border-border/60 text-sm" {...field} />
									</FormControl>
									<FormMessage className="text-xs" />
								</FormItem>
							)}
						/>
					) : (
						<>
							<FormField
								control={form.control}
								name="clientId"
								render={({ field }) => (
									<FormItem>
										<FormLabel className="text-xs font-medium text-foreground">Consumer key</FormLabel>
										<FormControl>
											<Input autoComplete="off" className="h-9 border-border/60 font-mono text-sm" {...field} />
										</FormControl>
										<FormMessage className="text-xs" />
									</FormItem>
								)}
							/>
							<FormField
								control={form.control}
								name="clientSecret"
								render={({ field }) => (
									<FormItem>
										<FormLabel className="text-xs font-medium text-foreground">Consumer secret</FormLabel>
										<FormControl>
											<Input type="password" autoComplete="off" className="h-9 border-border/60 text-sm" {...field} />
										</FormControl>
										<FormMessage className="text-xs" />
									</FormItem>
								)}
							/>
						</>
					)}

					<FormRootError form={form} />

					<DisabledReason reason={denied} className="flex w-full">
						<Button type="submit" variant="outline" className="h-9 w-full text-xs font-medium" pending={save.isPending}>
							{save.isPending ? "Verifying…" : "Save bot credential"}
						</Button>
					</DisabledReason>
				</form>
			</Form>

			<StoredNote
				stored={
					provider === "gitlab"
						? "the bot token, encrypted at rest (AES-GCM). Alethia rotates it every day; each rotation revokes the previous token, and none lives longer than 7 days. Clusters get it read-only."
						: "the OAuth client's key and secret, the secret encrypted at rest (AES-GCM). Clusters only ever get a two-hour, read-only token minted from it."
				}
				revoke={
					provider === "gitlab"
						? "revoke the token in GitLab (the group's or project's access tokens, or the bot account's personal access tokens), or remove it here."
						: "delete the OAuth client in Bitbucket, or remove it here."
				}
			/>

			<ConfirmAction
				open={removing !== null}
				onOpenChange={(open) => {
					if (!open) setRemoving(null);
				}}
				title="Remove the bot credential?"
				description={
					removing
						? `ArgoCD stops getting new tokens for repositories under ${removing.namespace}. Tokens already in a cluster stay valid until they expire${provider === "gitlab" ? " (revoke the token in GitLab to end that sooner)" : ""}.`
						: ""
				}
				confirmLabel="Remove"
				pendingLabel="Removing…"
				severity={{ level: "confirm" }}
				mutation={remove}
				variables={removing ? { id: removing.id } : null}
			/>
		</div>
	);
}
