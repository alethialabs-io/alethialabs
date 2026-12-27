// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Brand glyphs for the alert-channel transports. Slack uses its 4-colour mark; Google Chat is
// Google's own 2026 file; the other brand marks are single-path (brand colour). Webhook/Email/Teams/incident.io fall back to lucide
// glyphs (Teams has no open brand icon). A brand mark is ALWAYS in its owner's colours, verified or
// not (trademark terms forbid recolouring; packages/assets/brand-marks.json, rule `mark-filter` in
// scripts/check-brand-marks.mjs): an unverified channel says so in its status, not by greying the
// mark. Only the lucide glyphs, which are not brands, are muted while inactive.

import { Mail, MessagesSquare, Siren, Webhook } from "lucide-react";
import type { AlertChannelType } from "@/lib/db/schema/enums";
import { cn } from "@repo/ui/utils";

// Single-path brand marks (simple-icons) + their brand colour.
const BRAND: Partial<
	Record<AlertChannelType, { viewBox: string; d: string; color: string }>
> = {
	rocketchat: {
		viewBox: "0 0 24 24",
		color: "#F5455C",
		d: "M22.909 8.381c-.651-1.01-1.564-1.905-2.71-2.66-2.215-1.457-5.127-2.259-8.197-2.259-1.027 0-2.038.09-3.018.266a9.978 9.978 0 0 0-2.075-1.53C4.11.803 1.646 1.323.4 1.77a.598.598 0 0 0-.233.977c.879.907 2.332 2.698 1.974 4.327C.753 8.493 0 10.203 0 11.982c0 1.815.752 3.524 2.142 4.942.357 1.63-1.096 3.421-1.975 4.328a.597.597 0 0 0 .233.977c1.245.448 3.71.968 6.508-.427a10.031 10.031 0 0 0 2.075-1.53 17.06 17.06 0 0 0 3.018.265c3.071 0 5.983-.801 8.197-2.257 1.147-.755 2.06-1.65 2.71-2.661C23.633 14.493 24 13.28 24 12.017c.001-1.297-.366-2.508-1.091-3.636zM11.875 18.437c-1.328 0-2.594-.171-3.748-.48l-.844.81a7.716 7.716 0 0 1-1.556 1.154 6.118 6.118 0 0 1-2.2.621c.042-.074.079-.149.119-.224.844-1.553 1.073-2.948.683-4.186-1.382-1.086-2.212-2.476-2.212-3.99 0-3.476 4.369-6.294 9.757-6.294s9.757 2.818 9.757 6.294c.001 3.477-4.367 6.295-9.756 6.295zm-3.229-6.315c0 .788-.644 1.427-1.438 1.427a1.433 1.433 0 0 1-1.438-1.427c0-.788.644-1.426 1.438-1.426.794 0 1.438.638 1.438 1.426zm4.627 0c0 .788-.644 1.427-1.438 1.427a1.433 1.433 0 0 1-1.438-1.427c0-.788.644-1.426 1.438-1.426.794 0 1.438.638 1.438 1.426zm4.63 0c0 .788-.645 1.427-1.439 1.427a1.433 1.433 0 0 1-1.438-1.427c0-.788.644-1.426 1.438-1.426.794 0 1.438.638 1.438 1.426z",
	},
	discord: {
		viewBox: "0 0 24 24",
		color: "#5865F2",
		d: "M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z",
	},
	mattermost: {
		viewBox: "0 0 24 24",
		color: "#0058CC",
		d: "M12.081 0C7.048-.034 2.339 3.125.637 8.153c-2.125 6.276 1.24 13.086 7.516 15.21 6.276 2.125 13.086-1.24 15.21-7.516 1.727-5.1-.172-10.552-4.311-13.557l.126 2.547c2.065 2.282 2.88 5.512 1.852 8.549-1.534 4.532-6.594 6.915-11.3 5.321-4.708-1.593-7.28-6.559-5.745-11.092 1.031-3.046 3.655-5.121 6.694-5.67l1.642-1.94A4.87 4.87 0 0 0 12.08 0zm3.528 1.094a.284.284 0 0 0-.123.024l-.004.001a.33.33 0 0 0-.109.071c-.145.142-.657.828-.657.828L13.6 3.4l-1.3 1.585-2.232 2.776s-1.024 1.278-.798 2.851c.226 1.574 1.396 2.34 2.304 2.648.907.307 2.302.408 3.438-.704 1.135-1.112 1.098-2.75 1.098-2.75l-.087-3.56-.07-2.05-.047-1.775s.01-.856-.02-1.057a.33.33 0 0 0-.035-.107l-.006-.012-.007-.011a.277.277 0 0 0-.229-.14z",
	},
	pagerduty: {
		viewBox: "0 0 24 24",
		color: "#06AC38",
		d: "M16.965 1.18C15.085.164 13.769 0 10.683 0H3.73v14.55h6.926c2.743 0 4.8-.164 6.61-1.37 1.975-1.303 3.004-3.484 3.004-6.007 0-2.716-1.262-4.896-3.305-5.994zm-5.5 10.326h-4.21V3.113l3.977-.027c3.62-.028 5.43 1.234 5.43 4.128 0 3.113-2.248 4.292-5.197 4.292zM3.73 17.61h3.525V24H3.73Z",
	},
};

/** Google Chat's current icon (Workspace 2026 set), as Google serves it. */
const GOOGLE_CHAT_FILE = "/icons/googlechat/chat_2026_192px.svg";

// Lucide fallbacks (no open brand mark) + their tint when active.
const GLYPH: Partial<
	Record<AlertChannelType, { Icon: typeof Mail; color?: string }>
> = {
	webhook: { Icon: Webhook },
	email: { Icon: Mail },
	teams: { Icon: MessagesSquare, color: "#6264A7" },
	// No verified incident.io mark in packages/assets/brand-marks.json yet, so a glyph in ink (not a
	// brand colour): adding the real mark is an entry there, with its source.
	incident_io: { Icon: Siren },
};

interface ChannelIconProps {
	type: AlertChannelType;
	size?: number;
	/** Verified. Mutes the lucide fallback glyphs when false; never alters a brand mark. Defaults to true. */
	active?: boolean;
	className?: string;
}

/** Transport icon: the brand's mark as supplied, or a lucide glyph muted while inactive. */
export function ChannelIcon({
	type,
	size = 20,
	active = true,
	className,
}: ChannelIconProps) {
	if (type === "slack") {
		return (
			<svg
				viewBox="0 0 122.8 122.8"
				width={size}
				height={size}
				className={cn("shrink-0", className)}
				aria-hidden="true"
			>
				<path
					fill="#E01E5A"
					d="M25.8 77.6c0 7.1-5.8 12.9-12.9 12.9S0 84.7 0 77.6s5.8-12.9 12.9-12.9h12.9v12.9zm6.5 0c0-7.1 5.8-12.9 12.9-12.9s12.9 5.8 12.9 12.9v32.3c0 7.1-5.8 12.9-12.9 12.9s-12.9-5.8-12.9-12.9V77.6z"
				/>
				<path
					fill="#36C5F0"
					d="M45.2 25.8c-7.1 0-12.9-5.8-12.9-12.9S38.1 0 45.2 0s12.9 5.8 12.9 12.9v12.9H45.2zm0 6.5c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9H12.9C5.8 58.1 0 52.3 0 45.2s5.8-12.9 12.9-12.9h32.3z"
				/>
				<path
					fill="#2EB67D"
					d="M97 45.2c0-7.1 5.8-12.9 12.9-12.9s12.9 5.8 12.9 12.9-5.8 12.9-12.9 12.9H97V45.2zm-6.5 0c0 7.1-5.8 12.9-12.9 12.9s-12.9-5.8-12.9-12.9V12.9C64.7 5.8 70.5 0 77.6 0s12.9 5.8 12.9 12.9v32.3z"
				/>
				<path
					fill="#ECB22E"
					d="M77.6 97c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9-12.9-5.8-12.9-12.9V97h12.9zm0-6.5c-7.1 0-12.9-5.8-12.9-12.9s5.8-12.9 12.9-12.9h32.3c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9H77.6z"
				/>
			</svg>
		);
	}

	// Google Chat is drawn from Google's own file: its 2026 icon is a gradient bubble that no single
	// path can carry (packages/assets/brand-marks.json records the source).
	if (type === "googlechat") {
		return (
			// eslint-disable-next-line @next/next/no-img-element -- a tiny static SVG; next/image adds nothing here
			<img
				src={GOOGLE_CHAT_FILE}
				alt=""
				aria-hidden="true"
				width={size}
				height={size}
				className={cn("shrink-0 object-contain", className)}
			/>
		);
	}

	const brand = BRAND[type];
	if (brand) {
		return (
			<svg
				viewBox={brand.viewBox}
				width={size}
				height={size}
				fill="currentColor"
				className={cn("shrink-0", className)}
				style={{ color: brand.color }}
				aria-hidden="true"
			>
				<path d={brand.d} />
			</svg>
		);
	}

	const glyph = GLYPH[type] ?? { Icon: Webhook };
	const Glyph = glyph.Icon;
	return (
		<Glyph
			size={size}
			className={cn(
				"shrink-0",
				!active && "text-muted-foreground",
				active && !glyph.color && "text-foreground",
				className,
			)}
			style={active && glyph.color ? { color: glyph.color } : undefined}
			aria-hidden="true"
		/>
	);
}
