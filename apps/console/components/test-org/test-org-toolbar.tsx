"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The staff-only test-organization toolbar (#7985): a badge reading "Test org · <plan>" that opens
// the switcher. Internal UI. It is rendered only for platform staff on a flagged organization
// (./staff-test-org-toolbar.tsx decides that on the server); the action it calls checks both again.

import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Button } from "@repo/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@repo/ui/form";
import {
	Popover,
	PopoverContent,
	PopoverDescription,
	PopoverHeader,
	PopoverTitle,
	PopoverTrigger,
} from "@repo/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@repo/ui/select";
import { FormRootError } from "@/components/forms/form-root-error";
import { switchTestOrgPlan } from "@/app/server/actions/test-org";
import { useActionMutation } from "@/lib/actions/use-action-mutation";
import { TEST_ORG_USAGE_PRESETS } from "@/lib/test-org/usage-presets";
import {
	AI_TIER_IDS,
	AI_TIER_OPTIONS,
	PLAN_IDS,
	PLAN_OPTIONS,
	type SwitchOption,
	testOrgBadgeLabel,
	USAGE_OPTIONS,
} from "@/lib/test-org/options";

const schema = z.object({
	plan: z.enum(PLAN_IDS),
	aiTier: z.enum(AI_TIER_IDS),
	usage: z.enum(TEST_ORG_USAGE_PRESETS),
});

type SwitchValues = z.infer<typeof schema>;

/** The fields the form renders, in order. */
const FIELDS = ["plan", "aiTier", "usage"] as const;

/** Each field's label and choices. */
const FIELD_META: Record<(typeof FIELDS)[number], { label: string; options: SwitchOption<string>[] }> = {
	plan: { label: "Plan", options: PLAN_OPTIONS },
	aiTier: { label: "AI tier", options: AI_TIER_OPTIONS },
	usage: { label: "Usage", options: USAGE_OPTIONS },
};

/** The badge and its switcher, seeded with the organization's current state. */
export function TestOrgToolbar({ current }: { current: SwitchValues }) {
	const router = useRouter();
	const [open, setOpen] = useState(false);
	const form = useForm<SwitchValues>({ resolver: zodResolver(schema), defaultValues: current });

	const apply = useActionMutation(switchTestOrgPlan, {
		// A plan switch changes what nearly every screen shows (entitlements, limits, meters,
		// upsells), so every cached read is refetched rather than a list that would drift.
		invalidates: [[]],
		form: { instance: form, fields: FIELDS },
		successMessage: (d) => `${testOrgBadgeLabel(d.plan)} applied`,
		closes: setOpen,
		// The badge and the shell are server-rendered from the plan; re-render them too.
		onSuccess: () => router.refresh(),
	});

	return (
		<div className="fixed bottom-4 left-4 z-sticky-bar">
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverTrigger
					render={
						<Button variant="outline" size="sm" className="border-dashed shadow-sm">
							{testOrgBadgeLabel(current.plan)}
						</Button>
					}
				/>
				<PopoverContent side="top" align="start" className="w-80">
					<PopoverHeader>
						<PopoverTitle>Test organization</PopoverTitle>
						<PopoverDescription>
							Staff only. Applies the plan off-provider, the way a complimentary grant does.
						</PopoverDescription>
					</PopoverHeader>
					<Form {...form}>
						<form onSubmit={form.handleSubmit((v) => apply.submit(v))} className="space-y-3">
							{FIELDS.map((name) => (
								<FormField
									key={name}
									control={form.control}
									name={name}
									render={({ field }) => (
										<FormItem>
											<FormLabel>{FIELD_META[name].label}</FormLabel>
											<Select value={field.value} onValueChange={field.onChange}>
												<FormControl>
													<SelectTrigger className="w-full">
														<SelectValue />
													</SelectTrigger>
												</FormControl>
												<SelectContent>
													{FIELD_META[name].options.map((o) => (
														<SelectItem key={o.value} value={o.value}>
															{o.label}
														</SelectItem>
													))}
												</SelectContent>
											</Select>
											<FormMessage />
										</FormItem>
									)}
								/>
							))}
							<FormRootError form={form} />
							<Button type="submit" className="w-full" pending={apply.isPending}>
								Apply
							</Button>
						</form>
					</Form>
				</PopoverContent>
			</Popover>
		</div>
	);
}
