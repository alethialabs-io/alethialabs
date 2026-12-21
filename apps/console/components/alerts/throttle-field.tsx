"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Notify at most once per …" control: common presets plus a custom value (minutes).
// Value is the policy `throttle_seconds` (0 = every event). Repeats of the same event
// subject within the window collapse into a single notification.

import { useId } from "react";
import { useTranslations } from "next-intl";
import { Input } from "@repo/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@repo/ui/select";

const PRESETS = [
	{ value: 0, label: "every" },
	{ value: 300, label: "min5" },
	{ value: 900, label: "min15" },
	{ value: 3600, label: "hour1" },
	{ value: 21600, label: "hour6" },
	{ value: 86400, label: "day1" },
] as const;
const MAX = 604_800; // 7 days (matches the schema cap)

interface ThrottleFieldProps {
	value: number;
	onChange: (seconds: number) => void;
}

/** Throttle/grouping window selector with a custom minutes option. */
export function ThrottleField({ value, onChange }: ThrottleFieldProps) {
	const t = useTranslations("alerts.throttle");
	const id = useId();
	const isPreset = PRESETS.some((p) => p.value === value);
	const mode = isPreset ? String(value) : "custom";

	return (
		<div className="space-y-2">
			<Select
				value={mode}
				onValueChange={(v) => {
					if (v === "custom") onChange(value > 0 ? value : 600);
					else onChange(Number(v));
				}}
			>
				<SelectTrigger className="w-full">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{PRESETS.map((p) => (
						<SelectItem key={p.value} value={String(p.value)}>
							{t(p.label)}
						</SelectItem>
					))}
					<SelectItem value="custom">{t("custom")}</SelectItem>
				</SelectContent>
			</Select>
			{mode === "custom" && (
				<div className="flex items-center gap-2">
					<Input
						aria-label={t("customLabel")}
						id={id}
						type="number"
						min={1}
						max={MAX / 60}
						value={Math.max(1, Math.round(value / 60))}
						onChange={(e) => {
							const mins = Math.min(
								MAX / 60,
								Math.max(1, Number(e.target.value) || 1),
							);
							onChange(mins * 60);
						}}
						className="w-24"
					/>
					<span className="text-muted-foreground text-sm">{t("minutes")}</span>
				</div>
			)}
		</div>
	);
}
