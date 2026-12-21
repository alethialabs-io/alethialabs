// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { cn } from "./utils";

/** Cloud + git providers Alethia renders a logo for. Kept in sync with the
 * `cloud_provider` / `git_provider` enums in the console DB schema. */
export type Provider =
	| "aws"
	| "gcp"
	| "azure"
	| "alibaba"
	| "digitalocean"
	| "hetzner"
	| "civo"
	| "github"
	| "gitlab"
	| "bitbucket"
	| "google";

export const PROVIDER_LABELS: Record<Provider, string> = {
	aws: "AWS",
	gcp: "GCP",
	azure: "Azure",
	alibaba: "Alibaba Cloud",
	digitalocean: "DigitalOcean",
	hetzner: "Hetzner",
	civo: "Civo",
	github: "GitHub",
	gitlab: "GitLab",
	bitbucket: "Bitbucket",
	google: "Google",
};

const CLOUD_PROVIDERS: Set<string> = new Set([
	"aws",
	"gcp",
	"azure",
	"alibaba",
	"digitalocean",
	"hetzner",
	"civo",
]);
const GIT_PROVIDERS: Set<string> = new Set(["github", "gitlab", "bitbucket"]);

/**
 * Providers whose owner supplies the mark as a vector in two renderings, one for light surfaces and
 * one for dark — the owner draws it in the page's ink, and an `<img>` cannot inherit
 * `currentColor`, so each theme shows its own file. Each file's source and retrieval date are in
 * `packages/assets/brand-marks.json`; `scripts/check-brand-marks.mjs` fails on a mark file that is
 * not listed there.
 *
 * - AWS: the identity introduced at re:Invent 2026 (bolder wordmark, smile in #FF6200), taken from
 *   the logo aws.amazon.com serves: wordmark #161D26 on light, white on dark.
 * - DigitalOcean: its current brand allows the logo in black or white only; the files are the
 *   favicon digitalocean.com serves, in its light (#000) and dark (#F4F5F5) fills.
 * - Bitbucket: Atlassian's current app tile (atlassian.design/foundations/logos), light and dark.
 */
export const VECTOR_MARKS: ReadonlyMap<string, { light: string; dark: string }> = new Map([
	["aws", { light: "/aws/aws-logo.svg", dark: "/aws/aws-logo-dark.svg" }],
	["digitalocean", { light: "/digitalocean/digitalocean-mark.svg", dark: "/digitalocean/digitalocean-mark-dark.svg" }],
	["bitbucket", { light: "/icons/bitbucket/bitbucket-tile-light.svg", dark: "/icons/bitbucket/bitbucket-tile-dark.svg" }],
]);

/**
 * GitHub's Invertocat as GitHub supplies it (brand.github.com, `GitHub_Logos.zip`,
 * `SVG/GitHub_Invertocat_Black.svg`): the one path, drawn here in `currentColor` because GitHub
 * permits the mark only in black or white and the page's ink is one of the two. The site footer's
 * GitHub link draws the same constant.
 */
export const GITHUB_MARK = {
	viewBox: "0 0 98 96",
	d: "M41.4395 69.3848C28.8066 67.8535 19.9062 58.7617 19.9062 46.9902C19.9062 42.2051 21.6289 37.0371 24.5 33.5918C23.2559 30.4336 23.4473 23.7344 24.8828 20.959C28.7109 20.4805 33.8789 22.4902 36.9414 25.2656C40.5781 24.1172 44.4062 23.543 49.0957 23.543C53.7852 23.543 57.6133 24.1172 61.0586 25.1699C64.0254 22.4902 69.2891 20.4805 73.1172 20.959C74.457 23.543 74.6484 30.2422 73.4043 33.4961C76.4668 37.1328 78.0937 42.0137 78.0937 46.9902C78.0937 58.7617 69.1934 67.6621 56.3691 69.2891C59.623 71.3945 61.8242 75.9883 61.8242 81.252L61.8242 91.2051C61.8242 94.0762 64.2168 95.7031 67.0879 94.5547C84.4102 87.9512 98 70.6289 98 49.1914C98 22.1074 75.9883 0 48.9043 0C21.8203 0 0 22.1074 0 49.1914C0 70.4375 13.4941 88.0469 31.6777 94.6504C34.2617 95.6074 36.75 93.8848 36.75 91.3008L36.75 83.6445C35.4102 84.2188 33.6875 84.6016 32.1562 84.6016C25.8398 84.6016 22.1074 81.1563 19.4277 74.7441C18.375 72.1602 17.2266 70.6289 15.0254 70.3418C13.877 70.2461 13.4941 69.7676 13.4941 69.1934C13.4941 68.0449 15.4082 67.1836 17.3223 67.1836C20.0977 67.1836 22.4902 68.9063 24.9785 72.4473C26.8926 75.2227 28.9023 76.4668 31.2949 76.4668C33.6875 76.4668 35.2187 75.6055 37.4199 73.4043C39.0469 71.7773 40.291 70.3418 41.4395 69.3848Z",
} as const;

/** Google's own gradient "G" (developers.google.com/identity/branding-guidelines, `g-logo.png`). */
export const GOOGLE_G_FILE = "/icons/google/g-logo.png";

/** The raster favicon for a cloud without a vector mark, at the nearest published size. */
function cloudIconPath(slug: string, size: number): string {
	const fileSize = size <= 16 ? 16 : size <= 32 ? 32 : size <= 48 ? 48 : 64;
	return `/${slug}/favicon_${fileSize}x${fileSize}.png`;
}

function gitIconPath(slug: string): string {
	return `/icons/${slug}/${slug}-32x32.png`;
}

interface ProviderIconProps {
	provider: Provider | string;
	size?: number;
	className?: string;
	/**
	 * The mark is decorative here because the provider is already named in adjacent
	 * text — so it contributes nothing to the accessible name.
	 *
	 * This matters more than it looks. GitHub and Google are inline SVGs and name
	 * nothing, but GitLab and Bitbucket are `<img>` with a real `alt`, so a button that
	 * pairs the icon with a label announced "GitLabGitLab" and "BitbucketBitbucket" —
	 * the name concatenates every descendant. Two of four sign-in tiles said their own
	 * name twice, and nothing anywhere objected.
	 *
	 * Leave it false wherever the icon stands ALONE (a connector row, a logo wall):
	 * there the alt text is the only thing naming it.
	 */
	decorative?: boolean;
	/**
	 * Render the brand mark desaturated (the grayscale design-system default). Set
	 * `false` to show the logo in its real colors — e.g. to signal a *connected*
	 * provider. GitHub/Google are inline `currentColor` marks and are unaffected.
	 */
	mono?: boolean;
}

export function ProviderIcon({
	provider,
	size = 16,
	className,
	mono = true,
	decorative = false,
}: ProviderIconProps) {
	const slug = provider?.toLowerCase();

	if (slug === "google") {
		return <GoogleIcon size={size} className={className} color={!mono} decorative={decorative} />;
	}

	if (slug === "github") {
		return <GitHubIcon size={size} className={className} />;
	}

	// Plain <img> (not next/image) so this stays framework-agnostic in the shared
	// UI package; the icons are tiny static PNGs served from /public. The design
	// system is grayscale, so brand-colored logos are desaturated via CSS unless
	// `mono` is false (e.g. a connected provider shown in full color).
	const vector = VECTOR_MARKS.get(slug);
	if (vector) {
		const alt = decorative ? "" : (PROVIDER_LABELS[slug as Provider] ?? slug);
		const tone = cn("object-contain", mono && "grayscale opacity-90", className);
		// Both carry the name: `display: none` takes the hidden one out of the accessibility tree,
		// so exactly one is ever announced.
		return (
			<>
				<img src={vector.light} alt={alt} width={size} height={size} className={cn(tone, "dark:hidden")} />
				<img src={vector.dark} alt={alt} width={size} height={size} className={cn(tone, "hidden dark:block")} />
			</>
		);
	}

	if (CLOUD_PROVIDERS.has(slug)) {
		// Detailed multi-tone marks (GCP/Azure/…): desaturate but keep the shape.
		return (
			<img
				src={cloudIconPath(slug, size)}
				alt={decorative ? "" : (PROVIDER_LABELS[slug as Provider] ?? slug)}
				width={size}
				height={size}
				className={cn(
					"object-contain",
					mono && "grayscale opacity-90",
					className,
				)}
			/>
		);
	}

	if (GIT_PROVIDERS.has(slug)) {
		// Simple single-color marks (GitLab): flatten to a theme-aware
		// monochrome silhouette (black on light, white on dark) — matches the
		// currentColor GitHub/Google marks on the auth screens.
		return (
			<img
				src={gitIconPath(slug)}
				alt={decorative ? "" : (PROVIDER_LABELS[slug as Provider] ?? slug)}
				width={size}
				height={size}
				className={cn(
					"object-contain",
					mono && "brightness-0 opacity-90 dark:invert",
					className,
				)}
			/>
		);
	}

	return null;
}

/** GitHub's Invertocat ({@link GITHUB_MARK}) in the page's ink. */
function GitHubIcon({ size, className }: { size: number; className?: string }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox={GITHUB_MARK.viewBox}
			fill="currentColor"
			className={className}
		>
			<path d={GITHUB_MARK.d} />
		</svg>
	);
}

/**
 * The Google "G". With `color`, Google's own gradient "G" file ({@link GOOGLE_G_FILE}) — Google's
 * sign-in branding guidelines require "the standard color gradient super G" on a "Sign in with
 * Google" control and forbid an outdated or monochrome G there, and the maintainer ruled every
 * sign-in surface shows identity-provider marks in their owners' colours (2026-11-21, recorded in
 * docs/legal/DESIGN_SYSTEM_AUDIT.md). Without it, the glyph in `currentColor` for grayscale
 * contexts, which are never a sign-in control.
 */
function GoogleIcon({
	size,
	className,
	color,
	decorative,
}: { size: number; className?: string; color: boolean; decorative: boolean }) {
	if (color) {
		return (
			<img
				src={GOOGLE_G_FILE}
				alt={decorative ? "" : "Google"}
				width={size}
				height={size}
				className={cn("object-contain", className)}
			/>
		);
	}
	return (
		<svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className}>
			<path fill="currentColor" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" />
			<path fill="currentColor" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
			<path fill="currentColor" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
			<path fill="currentColor" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
		</svg>
	);
}
