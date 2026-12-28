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
	| "ovh"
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
	ovh: "OVHcloud",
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
	"ovh",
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
}

/**
 * A cloud, git host or identity provider's mark, ALWAYS as its owner supplies it (trademark terms
 * outrank the grayscale preference, 2026-12-21): no CSS filter, desaturation or opacity is ever
 * applied, and there is no prop to ask for one. Where an owner publishes a monochrome rendering
 * (GitHub, DigitalOcean) that IS the file drawn. Each brand's colour rule is recorded in
 * `packages/assets/brand-marks.json`, and `scripts/check-brand-marks.mjs` (rule `mark-filter`)
 * fails on a filter class passed to this component. A muted state (a cloud with no account yet)
 * is said in the surrounding text, never by altering the mark.
 */
export function ProviderIcon({
	provider,
	size = 16,
	className,
	decorative = false,
}: ProviderIconProps) {
	const slug = provider?.toLowerCase();

	if (slug === "google") {
		return <GoogleIcon size={size} className={className} decorative={decorative} />;
	}

	if (slug === "github") {
		return <GitHubIcon size={size} className={className} />;
	}

	// Plain <img> (not next/image) so this stays framework-agnostic in the shared UI package; the
	// files are served from /public by the asset sync.
	const vector = VECTOR_MARKS.get(slug);
	if (vector) {
		const alt = decorative ? "" : (PROVIDER_LABELS[slug as Provider] ?? slug);
		const tone = cn("object-contain", className);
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
		return (
			<img
				src={cloudIconPath(slug, size)}
				alt={decorative ? "" : (PROVIDER_LABELS[slug as Provider] ?? slug)}
				width={size}
				height={size}
				className={cn("object-contain", className)}
			/>
		);
	}

	if (GIT_PROVIDERS.has(slug)) {
		// GitLab's tanuki in its own colours: GitLab's terms forbid altering the mark, so it is no
		// longer flattened to a silhouette.
		return (
			<img
				src={gitIconPath(slug)}
				alt={decorative ? "" : (PROVIDER_LABELS[slug as Provider] ?? slug)}
				width={size}
				height={size}
				className={cn("object-contain", className)}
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
 * The Google "G": Google's own gradient file ({@link GOOGLE_G_FILE}), everywhere. Google's sign-in
 * branding guidelines require "the standard color gradient super G" and forbid an outdated or
 * monochrome G, and Google's brand terms forbid altering its marks, so there is no grayscale glyph.
 */
function GoogleIcon({ size, className, decorative }: { size: number; className?: string; decorative: boolean }) {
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
