"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · the recommended rules (`?recommended=1`, alerts final design §2 and P2-3). What most
// platform teams turn on first, as six ordinary rules: each can be left out, each goes to Owners and
// admins by email and shows in-app, and the organization's own destinations can be added beside it.
//
// A rule the organization already has (by name) reads "Already on" and cannot be picked, so the
// button always says how many rules it will create. The rules appear on the map, which is the
// confirmation; the dialog closes and raises no toast.

import { useForm, useWatch } from "react-hook-form";
import { useTranslations } from "next-intl";
import { type ChannelDTO, turnOnRecommendedRules } from "@/app/server/actions/alerts";
import type { AlertsHub } from "@/components/alerts/alerts-hub";
import { useAlertsOverlay } from "@/components/alerts/alerts-overlay";
import { ChannelIcon } from "@/components/alerts/channel-icon";
import { FormRootError } from "@/components/forms/form-root-error";
import { MAP_SIGNALS } from "@/lib/alerts/map-catalogue";
import { RECOMMENDED_RULES, type RecommendedRule } from "@/lib/alerts/recommended";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { alertsKeys } from "@/lib/query/use-alerts-query";
import { Button } from "@repo/ui/button";
import { Checkbox } from "@repo/ui/checkbox";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@repo/ui/dialog";

/** The dialog's form: which rules, and which of the org's destinations besides Owners and admins. */
interface RecommendedValues {
	ids: string[];
	alsoTo: string[];
}

/** The destinations a recommended rule can also go to: the org's own, live ones. */
export function extraDestinations(channels: readonly ChannelDTO[]): ChannelDTO[] {
	return channels.filter((c) => c.audience !== "owners_and_admins" && c.enabled && !c.retired_reason);
}

/** The recommended rules the org already has, by name (the server's own test). */
export function alreadyOn(rules: readonly { name: string }[]): Set<string> {
	const names = new Set(rules.map((r) => r.name.trim().toLowerCase()));
	return new Set(RECOMMENDED_RULES.filter((r) => names.has(r.name.toLowerCase())).map((r) => r.id));
}

/** Mounts the recommended rules dialog when the URL names it. */
export function RecommendedDialog({ hub }: { hub: AlertsHub }) {
	const overlay = useAlertsOverlay();
	if (overlay.get("recommended") !== "1" || !hub.canManage || !hub.policiesKnown) return null;
	return <RecommendedForm hub={hub} onClose={() => overlay.go({ recommended: null })} />;
}

/** The dialog itself, once the org's rules are known. */
function RecommendedForm({ hub, onClose }: { hub: AlertsHub; onClose: () => void }) {
	const t = useTranslations("alerts.recommended");
	const tm = useTranslations("alerts.map");
	const tr = useTranslations("alerts.rule");
	const on = alreadyOn(hub.policies);
	const extras = extraDestinations(hub.channels);
	const form = useForm<RecommendedValues>({
		defaultValues: { ids: RECOMMENDED_RULES.filter((r) => !on.has(r.id)).map((r) => r.id), alsoTo: [] },
	});
	const ids = useWatch({ control: form.control, name: "ids" });
	const alsoTo = useWatch({ control: form.control, name: "alsoTo" });
	const turnOn = useActionMutation(turnOnRecommendedRules, {
		invalidates: alertsKeys(),
		form: { instance: form, fields: ["ids", "alsoTo"] },
		// The dialog closes onto the map, which now draws the rules.
		outcome: { on: "screen" },
		onSuccess: onClose,
	});
	// Cancel waits while the rules are being turned on; the confirm button carries the motion.
	const busy = turnOn.isPending;

	/** Adds or removes `id` from one of the two lists. */
	const flip = (field: keyof RecommendedValues, id: string) => {
		const cur = form.getValues(field);
		form.setValue(field, cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id], { shouldDirty: true });
	};
	const signalsOf = (r: RecommendedRule) =>
		r.event_patterns
			.map((k) => MAP_SIGNALS.find((s) => s.key === k))
			.flatMap((s) => (s ? [tm(`signal.${s.id}`)] : []))
			.join(", ");
	const n = ids.length;

	return (
		<Dialog open onOpenChange={(o) => !o && !turnOn.isPending && onClose()}>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>{t("title")}</DialogTitle>
					<DialogDescription>{t("description")}</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<form
						id="recommended-form"
						className="space-y-4"
						onSubmit={form.handleSubmit((v) =>
							turnOn.submit({ ids: v.ids, ...(v.alsoTo.length > 0 ? { alsoTo: v.alsoTo } : {}) }),
						)}
					>
						<fieldset className="divide-y divide-border rounded-lg border border-border">
							<legend className="sr-only">{t("rulesLegend")}</legend>
							{RECOMMENDED_RULES.map((r) => {
								const existing = on.has(r.id);
								const box = `rec-${r.id}`;
								return (
									<div key={r.id} className="flex items-start gap-3 px-3 py-2.5">
										<Checkbox
											id={box}
											className="mt-0.5"
											checked={existing || ids.includes(r.id)}
											disabled={existing || turnOn.isPending}
											onCheckedChange={() => flip("ids", r.id)}
										/>
										<label htmlFor={box} className="min-w-0 flex-1 text-ui-sm">
											<span className="block font-medium">{r.name}</span>
											<span className="block text-muted-foreground">{signalsOf(r)}</span>
										</label>
										<span className="shrink-0 text-ui-sm text-muted-foreground">
											{existing
												? t("alreadyOn")
												: r.match.stages?.includes("production")
													? tr("inProduction")
													: tr("anywhere")}
										</span>
									</div>
								);
							})}
						</fieldset>
						<p className="flex items-center gap-2 text-ui-sm text-muted-foreground">
							<ChannelIcon type="email" size={14} />
							{t("goesTo")}
						</p>
						{extras.length > 0 && (
							<fieldset className="space-y-2">
								<legend className="text-ui-sm font-medium">{t("alsoTo")}</legend>
								{extras.map((c) => {
									const box = `rec-to-${c.id}`;
									return (
										<div key={c.id} className="flex items-center gap-2">
											<Checkbox
												id={box}
												checked={alsoTo.includes(c.id)}
												disabled={busy}
												onCheckedChange={() => flip("alsoTo", c.id)}
											/>
											<ChannelIcon type={c.type} size={16} />
											<label htmlFor={box} className="text-ui-sm">
												{c.name}
											</label>
										</div>
									);
								})}
							</fieldset>
						)}
						<FormRootError form={form} />
					</form>
				</DialogBody>
				<DialogFooter className="items-center">
					<span className="text-ui-sm text-muted-foreground">{t("leftOff")}</span>
					<span className="grow" />
					<Button variant="ghost" disabled={busy} onClick={onClose}>
						{t("cancel")}
					</Button>
					<Button type="submit" form="recommended-form" pending={turnOn.isPending} disabled={n === 0}>
						{t("turnOn", { n })}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
