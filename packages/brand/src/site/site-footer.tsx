// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { LEGAL_ENTITY } from "@repo/legal/entity";
import { PrivacySettingsButton } from "@repo/privacy/privacy-settings-button";
import { ArrowUpRight } from "lucide-react";
import { SiteLink } from "./site-link";
import type { CSSProperties } from "react";

import { AlethiaLockup } from "../lockup";
import { eyebrow, mono, Wrap } from "./primitives";
import { SITE_TEXT, type SiteLinkKey, type SiteLocale, type SiteText } from "./site-text";

/**
 * The site footer: the lockup and four short link columns, the social icons, then a legal row.
 *
 * Every column is a typed `const` array rendered by one loop. The five-column
 * directory this family once replaced resolved its 32 labels through a 30-branch
 * `if` chain that THREW at render time on any label it did not know — a footer
 * that could take the whole page down. A list of `{ label, href }` cannot.
 *
 * The legal row is deliberately not trimmed further. `Imprint` must stay easily
 * reachable under EU/BG law, and consent must stay as easy to withdraw as it was
 * to give — so `PrivacySettingsButton` is not a link we can drop for tidiness.
 * The legal documents that are not named here are listed on `/legal` and
 * cross-linked from `LegalShell`, so none of them is orphaned.
 */

const GITHUB_URL = "https://github.com/alethialabs-io/alethialabs";
const X_URL = "https://x.com/thealethialabs";
const YOUTUBE_URL = "https://www.youtube.com/@thealethialabs";
const LINKEDIN_URL = "https://www.linkedin.com/company/alethialabs/";

interface FooterLink {
	key: SiteLinkKey;
	href: string;
	external?: boolean;
}

interface FooterColumn {
	title: "footerProduct" | "footerUpdates" | "company" | "footerLegal";
	links: FooterLink[];
}

const COLUMNS: FooterColumn[] = [
	{
		title: "footerProduct",
		links: [
			// Docs is its own surface, so it opens in a new tab as the header's link does.
			{ key: "docs", href: "/docs", external: true },
			{ key: "pricing", href: "/pricing" },
			{ key: "enterprise", href: "/enterprise" },
			{ key: "openSource", href: "/open-source" },
		],
	},
	{
		// Every link here is on this site. Releases and the changelog used to send readers to GitHub's
		// raw release list, which is written for engineers; the social accounts are icons below.
		title: "footerUpdates",
		links: [
			{ key: "releases", href: "/releases" },
			{ key: "news", href: "/news" },
			{ key: "changelog", href: "/news/changelog" },
		],
	},
	{
		title: "company",
		links: [
			{ key: "about", href: "/about" },
			{ key: "contact", href: "/contact" },
			{ key: "security", href: "/security" },
		],
	},
	{
		title: "footerLegal",
		links: [
			{ key: "privacy", href: "/privacy" },
			{ key: "terms", href: "/terms" },
			{ key: "refunds", href: "/refunds" },
			{ key: "imprint", href: "/imprint" },
			{ key: "allLegal", href: "/legal" },
		],
	},
];

/** One account elsewhere, drawn as its mark. `path` is a 24×24 single-path glyph. */
interface SocialLink {
	label: string;
	href: string;
	path: string;
}

/**
 * The company's accounts, as icon links. Each mark is the platform's own glyph, drawn in the
 * current ink colour like every other mark on a grayscale site.
 */
const SOCIAL: SocialLink[] = [
	{
		label: "GitHub",
		href: GITHUB_URL,
		path: "M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.37-3.88-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.71 1.26 3.37.96.1-.75.4-1.26.73-1.55-2.56-.29-5.25-1.28-5.25-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.42-2.7 5.39-5.27 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5Z",
	},
	{
		label: "LinkedIn",
		href: LINKEDIN_URL,
		path: "M20.45 20.45h-3.56v-5.57c0-1.33-.02-3.04-1.85-3.04-1.85 0-2.14 1.45-2.14 2.94v5.67H9.35V9h3.41v1.56h.05c.48-.9 1.64-1.85 3.37-1.85 3.6 0 4.27 2.37 4.27 5.46v6.28ZM5.34 7.43a2.06 2.06 0 1 1 0-4.13 2.06 2.06 0 0 1 0 4.13ZM7.12 20.45H3.56V9h3.56v11.45ZM22.22 0H1.77C.79 0 0 .77 0 1.73v20.54C0 23.23.79 24 1.77 24h20.45c.98 0 1.78-.77 1.78-1.73V1.73C24 .77 23.2 0 22.22 0Z",
	},
	{
		label: "X",
		href: X_URL,
		path: "M18.24 2.25h3.31l-7.23 8.26 8.5 11.24h-6.66l-5.21-6.82-5.97 6.82H1.67l7.73-8.84L1.25 2.25h6.83l4.71 6.23 5.45-6.23Zm-1.16 17.52h1.83L7.08 4.13H5.12l11.96 15.64Z",
	},
	{
		label: "YouTube",
		href: YOUTUBE_URL,
		path: "M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8ZM9.6 15.6V8.4l6.3 3.6-6.3 3.6Z",
	},
];

const LINK: CSSProperties = {
	display: "inline-flex",
	alignItems: "center",
	gap: 4,
	fontSize: 13,
	textDecoration: "none",
	transition: "color var(--dur-1) var(--ease)",
};

const LINK_CLASS = "text-text-secondary hover:text-text-primary focus-visible:text-text-primary";

/** One footer link, named in `text`'s language; an off-site one opens in a new tab and says so. */
function FooterAnchor({ link: { key, href, external }, text }: { link: FooterLink; text: SiteText }) {
	const label = text.links[key];
	if (external) {
		return (
			<a href={href} target="_blank" rel="noreferrer" className={LINK_CLASS} style={LINK}>
				{label}
				<ArrowUpRight aria-hidden size={12} strokeWidth={1.8} style={{ opacity: 0.7 }} />
				<span className="sr-only"> {text.opensInNewTab}</span>
			</a>
		);
	}
	return (
		<SiteLink href={href} className={LINK_CLASS} style={LINK}>
			{label}
		</SiteLink>
	);
}

/** The social icon row: one square, bordered link per account, each opening in a new tab. */
function SocialIcons({ text }: { text: SiteText }) {
	return (
		<ul aria-label={text.elsewhere(LEGAL_ENTITY.tradingName)} style={{ listStyle: "none", margin: "40px 0 0", padding: 0, display: "flex", gap: 8 }}>
			{SOCIAL.map((s) => (
				<li key={s.label}>
					<a
						href={s.href}
						target="_blank"
						rel="noreferrer"
						aria-label={`${s.label} ${text.opensInNewTab}`}
						title={s.label}
						className="inline-flex size-9 items-center justify-center border border-border bg-surface text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary focus-visible:text-text-primary"
					>
						<svg aria-hidden="true" width={16} height={16} viewBox="0 0 24 24" fill="currentColor">
							<path d={s.path} />
						</svg>
					</a>
				</li>
			))}
		</ul>
	);
}

/** Public site footer, in `locale`'s words. Rendered by every route through `SiteShell`. */
export function SiteFooter({ locale = "en" }: { locale?: SiteLocale }) {
	const text = SITE_TEXT[locale];
	return (
		<footer
			style={{
				borderTop: "1px solid var(--border)",
				background: "var(--surface)",
				paddingTop: 48,
				paddingBottom: 36,
			}}
		>
			<Wrap>
				<div className="flex flex-col gap-10 md:flex-row md:justify-between">
					<div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
						<SiteLink
							href="/"
							aria-label={text.home}
							style={{ textDecoration: "none", color: "inherit", alignSelf: "flex-start" }}
						>
							<AlethiaLockup size={24} />
						</SiteLink>
						<p style={{ margin: 0, fontSize: 13, color: "var(--text-tertiary)" }}>
							{text.tagline}
						</p>
					</div>

					<nav
						aria-label={text.navFooter}
						className="grid grid-cols-2 gap-x-12 gap-y-8 sm:grid-cols-4"
					>
						{COLUMNS.map((col) => (
							<div key={col.title} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								<p style={{ ...eyebrow, fontSize: 10 }}>{text[col.title]}</p>
								<ul
									style={{
										listStyle: "none",
										margin: 0,
										padding: 0,
										display: "flex",
										flexDirection: "column",
										gap: 8,
									}}
								>
									{col.links.map((it) => (
										<li key={it.key}>
											<FooterAnchor link={it} text={text} />
										</li>
									))}
								</ul>
							</div>
						))}
					</nav>
				</div>

				<SocialIcons text={text} />

				<div style={{ height: 1, background: "var(--border)", margin: "20px 0" }} />

				<div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
					<p style={{ ...eyebrow, ...mono, fontSize: 10, margin: 0 }}>
						© 2026 {LEGAL_ENTITY.tradingName}
					</p>
					<PrivacySettingsButton
						className="vx-clamp vx-clamp--tight"
						style={{
							...eyebrow,
							fontSize: 10,
							color: "var(--text-tertiary)",
							padding: "3px 2px",
							background: "none",
							border: 0,
							cursor: "pointer",
						}}
					/>
				</div>
			</Wrap>
		</footer>
	);
}
