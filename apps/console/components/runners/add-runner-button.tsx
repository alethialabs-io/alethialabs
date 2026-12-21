"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only


import { Button } from "@repo/ui/button";
import { DisabledReason } from "@repo/ui/disabled-reason";
import { AddRunnerDialog } from "@/components/runners/add-runner-dialog";
import { Plus } from "lucide-react";
import { useState } from "react";
import { useTranslations } from "next-intl";

/** Opens the Add runner dialog. With `disabledReason`, the button is disabled and says why. */
export function AddRunnerButton({ disabledReason = null }: { disabledReason?: string | null }) {
	const [open, setOpen] = useState(false);

	const t = useTranslations("runners.list");
	return (
		<>
			<DisabledReason reason={disabledReason}>
				<Button
					size="sm"
					className="h-9 gap-1.5 text-xs font-medium"
					onClick={() => setOpen(true)}
				>
					<Plus className="h-3.5 w-3.5" />
					{t("add")}
				</Button>
			</DisabledReason>
			<AddRunnerDialog open={open} onOpenChange={setOpen} />
		</>
	);
}
