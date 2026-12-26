"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import { Calendar, Mail, Shield, User } from "lucide-react";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { useTranslations } from "next-intl";
import { z } from "zod";
import { PRIVACY_RESPONSE_DAYS } from "@/app/server/actions/privacy/response-period";
import { requestMyErasure } from "@/app/server/actions/privacy/self-serve";
import { ConfirmAction } from "@/components/confirm/confirm-action";
import { authClient } from "@/lib/auth/client";
import { useViewer } from "@/components/providers/viewer-provider";
import { formatDate } from "@repo/format";
import { Avatar, AvatarFallback, AvatarImage } from "@repo/ui/avatar";
import { Badge } from "@repo/ui/badge";
import { Button } from "@repo/ui/button";
import { InlineStatus, useInlineStatus } from "@repo/ui/inline-status";
import { Notice } from "@repo/ui/notice";
import { notify } from "@repo/ui/notify";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";
import { Input } from "@repo/ui/input";
import { Label } from "@repo/ui/label";
import { SectionHeading } from "@repo/ui/section-heading";
import {
	SecurityStepView,
	SIGN_IN_SECURITY_ANCHOR,
	SignInSecuritySection,
	useSecurityFlow,
} from "@/components/account/security/sign-in-security";
import { LEAVE_CODES_DESCRIPTION, LEAVE_CODES_TITLE } from "@/components/account/security/security-copy";
import { LanguageSwitch } from "@/components/i18n/language-switch";
import { ReleaseEmailsSetting } from "./release-emails-setting";
import { useFormatLocale } from "@/components/i18n/primitive-words";

/** Friendly labels for the auth providers surfaced as badges. */
const PROVIDER_LABELS: Record<string, string> = {
	google: "Google",
	github: "GitHub",
	gitlab: "GitLab",
	bitbucket: "Bitbucket",
};

const profileSchema = z.object({
	name: z.string().min(1, "Enter a display name").max(120),
});
type ProfileInput = z.infer<typeof profileSchema>;

/**
 * The signed-in user's linked sign-in providers, for the badges. better-auth answers
 * `{ data, error }` rather than throwing, so an error is rethrown here to land in the query's error
 * state instead of reading as "no providers".
 */
async function linkedProviders(): Promise<string[]> {
	const res = await authClient.listAccounts();
	if (res.error) throw new Error(res.error.message ?? "Could not list linked accounts");
	return (res.data ?? []).map((a) => a.providerId);
}

/**
 * The cache key for {@link linkedProviders}, per signed-in user. Not an oRPC key: this is
 * better-auth's own endpoint. One entry per person, however many copies of the dialog are mounted
 * (the sidebar, the mobile drawer and the icon rail each mount one) — and a different person signed
 * in to the same tab never reads the previous one's providers.
 */
function linkedProvidersKey(userId: string) {
	return ["auth", "linked-providers", userId] as const;
}

interface AccountSettingsDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/**
	 * A section to bring into view when the dialog opens: the sign-in policy's "Add a passkey" and
	 * "Set up a second factor" open the dialog at Sign-in security (EDN-E9-UI, #8656).
	 */
	focus?: "sign-in-security";
}

/**
 * The account/profile settings dialog opened from the sidebar account menu's gear. Shows
 * the user's account overview (avatar, name, email, linked auth providers, member-since),
 * lets them edit their display name (persisted via Better Auth `updateUser`), manage their second
 * factors (`SignInSecuritySection`, EDN-E9-UI #8656 — whose set-up steps replace the dialog's body
 * while they run, and whose recovery codes are never dismissed unsaved without asking), turn release
 * emails on or off on the hosted service (`ReleaseEmailsSetting`), choose the interface language
 * (`LanguageSwitch` — the console's only language choice), and exposes
 * the account danger zone, whose "Request deletion" button opens an erasure privacy case
 * about the signed-in user (`requestMyErasure`) behind a confirmation — a request a person
 * fulfils, not a deletion (#4273).
 */
export function AccountSettingsDialog({
	open,
	onOpenChange: setOpen,
	focus,
}: AccountSettingsDialogProps) {
	const { viewer: user } = useViewer();
	const t = useTranslations("shell.account");
	const formatLocale = useFormatLocale();
	// A Sign-in security step in place of the body; closing over unsaved recovery codes asks first.
	const security = useSecurityFlow();
	const [leaveOpen, setLeaveOpen] = useState(false);
	/** Closes the dialog, or asks first while unsaved recovery codes are on screen. */
	const onOpenChange = (next: boolean) => {
		if (!next && security.unsavedCodes()) {
			setLeaveOpen(true);
			return;
		}
		if (!next) security.setStep(null);
		setOpen(next);
	};
	// Opened at Sign-in security: bring it into view once its rows are drawn.
	useEffect(() => {
		if (!open || focus !== "sign-in-security") return;
		const timer = window.setTimeout(() => {
			document.getElementById(SIGN_IN_SECURITY_ANCHOR)?.scrollIntoView({ behavior: "smooth", block: "start" });
		}, 150);
		return () => window.clearTimeout(timer);
	}, [open, focus]);
	// Fetched once, and only when the dialog is first OPENED (#6114, F003): the dialog is mounted up
	// to three times by the shell, and each copy used to fetch on mount — three requests on every
	// page load for badges nobody had opened. The linked providers do not change while a page is
	// open, so the answer is kept for the session.
	const { data: providers = [] } = useQuery({
		queryKey: linkedProvidersKey(user?.id ?? ""),
		queryFn: linkedProviders,
		enabled: open && !!user,
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: Number.POSITIVE_INFINITY,
	});
	const [confirmOpen, setConfirmOpen] = useState(false);
	const [requesting, setRequesting] = useState(false);
	// Why the erasure request could not be made, inside the confirmation, which stays open (row 6).
	const [erasureProblem, setErasureProblem] = useState<string | null>(null);
	// The profile form's explicit save says "Saving…", "Saved" or why not beside its button (row 1).
	const profileStatus = useInlineStatus();

	const {
		register,
		handleSubmit,
		reset,
		formState: { errors, isSubmitting, isDirty },
	} = useForm<ProfileInput>({
		resolver: zodResolver(profileSchema),
		values: { name: user?.name ?? "" },
	});

	/**
	 * Persists the new display name and says so beside the Save button. better-auth signals the session
	 * change, and `useViewer()` follows the live session from then on, so the shell shows the new name.
	 */
	const onSubmit = handleSubmit(async (values) => {
		profileStatus.pending();
		try {
			const res = await authClient.updateUser({ name: values.name });
			// better-auth answers a refusal as `{ error }` rather than throwing; it is a failure.
			if (res.error) throw new Error(res.error.message ?? "Profile update refused");
			reset({ name: values.name });
			profileStatus.saved();
		} catch {
			profileStatus.failed(t("profileUpdateFailed"));
		}
	});

	/**
	 * Opens the erasure request for the signed-in user and says what happened — a request with a
	 * reference that was sent to the privacy inbox, never a deletion. A second press while one is
	 * open gets the existing reference back. A deployment with no privacy contact opens nothing, and
	 * the message says so rather than implying anyone was told. Answers `false` only when the request
	 * could not be made at all, which keeps the confirmation open, with the reason inside it.
	 */
	const onRequestErasure = async (): Promise<boolean> => {
		setRequesting(true);
		setErasureProblem(null);
		try {
			const result = await requestMyErasure();
			// The request goes to the privacy inbox, so its result is elsewhere (SPEC §2 row 3).
			if (result.outcome === "already_open") {
				notify.done(t("erasure.alreadyOpen", { reference: result.reference }), { subject: "account:erasure" });
			} else if (result.outcome === "opened") {
				notify.done(t("erasure.opened", { reference: result.reference }), { subject: "account:erasure" });
			} else {
				notify.problem(t("erasure.noContact"), { subject: "account:erasure" });
			}
			return true;
		} catch {
			setErasureProblem(t("erasure.failed"));
			return false;
		} finally {
			setRequesting(false);
		}
	};

	const shownProviders = providers.length > 0 ? providers : ["email"];

	return (
		<>
			<Dialog open={open} onOpenChange={onOpenChange}>
				<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
					<DialogHeader>
						<DialogTitle>{t("title")}</DialogTitle>
						<DialogDescription>
							{t("description")}
						</DialogDescription>
					</DialogHeader>

					{security.step && user ? (
						<SecurityStepView
							step={security.step}
							userId={user.id}
							email={user.email}
							onStep={security.setStep}
							onCodesSaved={security.setCodesSaved}
						/>
					) : (
					<>
					{/* Account overview */}
					<div className="flex items-start gap-4">
						<Avatar className="h-16 w-16 border border-border/50">
							{/* No placeholder image: a person with no picture gets the initial below, rather
							    than a request for an asset the console does not ship (S-11). */}
							{user?.image ? <AvatarImage src={user.image} alt={t("avatarAlt")} /> : null}
							<AvatarFallback className="bg-muted text-lg text-muted-foreground">
								{user?.email?.charAt(0).toUpperCase() || "U"}
							</AvatarFallback>
						</Avatar>
						<div className="grid flex-1 gap-4 sm:grid-cols-2">
							<div className="space-y-1">
								<Label className="flex items-center gap-1.5 text-ui-xs font-medium uppercase tracking-wider text-muted-foreground">
									<User className="h-3 w-3" />
									{t("displayName")}
								</Label>
								<p className="text-sm font-medium text-foreground">
									{user?.name || t("notSet")}
								</p>
							</div>
							<div className="space-y-1">
								<Label className="flex items-center gap-1.5 text-ui-xs font-medium uppercase tracking-wider text-muted-foreground">
									<Mail className="h-3 w-3" />
									{t("email")}
								</Label>
								<p className="truncate text-sm font-medium text-foreground">
									{user?.email || t("noEmail")}
								</p>
							</div>
							<div className="space-y-1">
								<Label className="flex items-center gap-1.5 text-ui-xs font-medium uppercase tracking-wider text-muted-foreground">
									<Shield className="h-3 w-3" />
									{t("authentication")}
								</Label>
								<div className="flex flex-wrap gap-1.5">
									{shownProviders.map((providerId) => (
										<Badge
											key={providerId}
											variant="secondary"
											className="h-5 border-border/50 bg-muted/50 px-2 py-0.5 text-ui-xs font-normal text-muted-foreground"
										>
											{providerId === "email" ? t("email") : (PROVIDER_LABELS[providerId] ?? providerId)}
										</Badge>
									))}
								</div>
							</div>
							<div className="space-y-1">
								<Label className="flex items-center gap-1.5 text-ui-xs font-medium uppercase tracking-wider text-muted-foreground">
									<Calendar className="h-3 w-3" />
									{t("memberSince")}
								</Label>
								<p className="text-sm font-medium text-foreground">
									{user?.createdAt ? formatDate(user.createdAt, "date", undefined, formatLocale) : t("unknown")}
								</p>
							</div>
						</div>
					</div>

					<div className="h-px bg-border" />

					{/* Edit display name */}
					<form onSubmit={onSubmit} className="space-y-4">
						<div className="grid gap-4 sm:max-w-sm">
							<div className="space-y-2">
								<Label htmlFor="account-name" className="text-xs">
									{t("displayName")}
								</Label>
								<Input
									id="account-name"
									placeholder={t("namePlaceholder")}
									className="h-9 text-sm"
									{...register("name", { onChange: () => profileStatus.reset() })}
								/>
								{errors.name && (
									<p className="text-xs text-destructive">
										{errors.name.type === "too_big" ? t("nameTooLong") : t("nameRequired")}
									</p>
								)}
							</div>
							<div className="space-y-2">
								<Label htmlFor="account-email" className="text-xs">
									{t("email")}
								</Label>
								<Input
									id="account-email"
									type="email"
									value={user?.email || ""}
									disabled
									className="h-9 bg-muted/50 text-sm text-muted-foreground"
								/>
								<p className="text-ui-xs text-muted-foreground">
									{t("emailFixed")}
								</p>
							</div>
						</div>
						<div className="flex items-center gap-3">
							<Button
								type="submit"
								size="sm"
								className="h-9 text-xs font-medium"
								disabled={isSubmitting || !isDirty}
							>
								{isSubmitting ? t("saving") : t("save")}
							</Button>
							<InlineStatus status={profileStatus} />
						</div>
					</form>

					{user ? <SignInSecuritySection userId={user.id} open={open} onStep={security.setStep} /> : null}

					{user ? <ReleaseEmailsSetting open={open} /> : null}

					{/* The console's ONE language choice (ruling 2026-12-09): no switch in the header,
					    the sidebar or the account menu. It saves to the profile; English until it is set. */}
					<div className="h-px bg-border" />
					<SectionHeading
						title={t("language.title")}
						level={4}
						description={t("language.description")}
						actions={<LanguageSwitch className="shrink-0" />}
					/>

					<div className="h-px bg-border" />

					{/* Danger zone — REQUESTS deletion; it deletes nothing (#4273).

					    The maintainer's ruling (2026-09-18, revised on #4273): this button opens an ERASURE
					    PRIVACY CASE about the signed-in user, with identity recorded as verified by the session,
					    and a person fulfils it. The case is emailed to the privacy inbox as it is opened, or it
					    is not opened at all (#4875) — which is what lets the copy say it was "sent to the
					    privacy team". It does not call `fulfilErasure` — which since #4854 DOES erase rows, and
					    which REFUSES THE SUBJECT: fulfilment is gated on standing over the case and being its
					    subject is not one of the grounds, because an erasure needs a second party. So the copy
					    and the gate say the same thing — a request is opened, a person reviews it, and nothing
					    is deleted at that moment. A self-service erasure would be a different mutation with its
					    own row in `destructive-actions.yaml`, its own confirmation and its own
					    `e2e/account-settings.spec.ts` coverage.

					    The settings dialog CLOSES before the confirmation opens, rather than stacking the
					    confirmation on top of it: `e2e/audit/destructive.spec.ts` finds the confirmation as the
					    FIRST dialog on the page, and a settings dialog still open underneath would be found
					    first. */}
					<div className="rounded-md border border-destructive/20 bg-destructive/5 p-4">
						<SectionHeading
							title={t("delete.title")}
							level={4}
							description={t("delete.description", { days: PRIVACY_RESPONSE_DAYS })}
							actions={
								<Button
									variant="destructive"
									size="sm"
									className="h-9 shrink-0 text-xs font-medium"
									disabled={requesting}
									onClick={() => {
										onOpenChange(false);
										setConfirmOpen(true);
									}}
								>
									{requesting ? t("delete.opening") : t("delete.button")}
								</Button>
							}
						/>
					</div>
					</>
					)}
				</DialogContent>
			</Dialog>
			<ConfirmAction
				open={leaveOpen}
				onOpenChange={setLeaveOpen}
				title={LEAVE_CODES_TITLE}
				description={LEAVE_CODES_DESCRIPTION}
				confirmLabel={t("leave")}
				severity={{ level: "confirm" }}
				run={() => {
					security.setCodesSaved(true);
					security.setStep(null);
					setOpen(false);
				}}
			/>
			<ConfirmAction
				open={confirmOpen}
				onOpenChange={(next) => {
					if (!next) setErasureProblem(null);
					setConfirmOpen(next);
				}}
				notice={
					erasureProblem && (
						<Notice tone="problem" raised>
							{erasureProblem}
						</Notice>
					)
				}
				title={t("delete.confirmTitle")}
				description={
					user?.email
						? t("delete.confirmDescription", { email: user.email })
						: t("delete.confirmDescriptionNoEmail")
				}
				confirmLabel={t("delete.confirm")}
				pendingLabel={t("delete.confirmPending")}
				severity={{ level: "confirm" }}
				run={onRequestErasure}
			/>
		</>
	);
}
