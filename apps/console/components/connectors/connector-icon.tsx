"use client";
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { cn } from "@repo/ui/utils";
import Image from "next/image";
import { useState } from "react";

// EVERY MARK IS RENDERED AS ITS OWNER SUPPLIES IT (#3907 for the connector marks; extended to the
// cloud marks on 2026-12-21, when trademark terms were ruled to outrank the grayscale preference —
// AWS's guidelines §9 forbid "changing the proportion, color, or font", and Microsoft, Google and
// the rest say the same). No filter, desaturation or opacity is applied, connected or not; a
// disconnected connector says so in its status dot and text. Where an owner publishes a monochrome
// or light/dark pair, that pair is what is drawn (DARK_VARIANTS). Each brand's colour rule is in
// packages/assets/brand-marks.json, and scripts/check-brand-marks.mjs (rule `mark-filter`) fails on
// a filter class in this file or passed to it.

/**
 * Marks whose owner supplies a separate file for dark backgrounds. GitHub publishes the Invertocat
 * in black and in white (brand.github.com, `GitHub_Logos.zip`) and permits only those colours, so
 * the dark theme swaps to GitHub's white file rather than inverting the black one in CSS. AWS's
 * 2026 mark is drawn the same way on aws.amazon.com: a dark wordmark on light, a white one on dark.
 */
const DARK_VARIANTS: Readonly<Record<string, string>> = {
	"/icons/github/GitHub_Invertocat_Black.png": "/icons/github/GitHub_Invertocat_White.png",
	// AWS draws its wordmark in the page's ink (#161D26 on light, white on dark) with the smile in
	// #FF6200 on both — the same pair `ProviderIcon` renders (VECTOR_MARKS in @repo/ui).
	"/aws/aws-logo.svg": "/aws/aws-logo-dark.svg",
	// The rest are each owner's own light/dark pair (packages/assets/brand-marks.json): Docker's
	// Ether and Zero marks, HashiCorp's Vault LogoMark onLight/onDark, DigitalOcean's black and
	// white favicon, Atlassian's light and dark Bitbucket tiles.
	"/icons/dockerhub/docker-mark-ether.svg": "/icons/dockerhub/docker-mark-zero.svg",
	"/icons/vault/Vault-LogoMark_onLight.svg": "/icons/vault/Vault-LogoMark_onDark.svg",
	"/digitalocean/digitalocean-mark.svg": "/digitalocean/digitalocean-mark-dark.svg",
	"/icons/bitbucket/bitbucket-tile-light.svg": "/icons/bitbucket/bitbucket-tile-dark.svg",
};

/**
 * Marks whose owner's grant covers ONLY a use that identifies the project and hyperlinks to it,
 * mapped to the page it must link to. HashiCorp allows its project logos on a website without
 * separate permission "so long as they are used only to identify and hyperlink to main page of
 * the specific HashiCorp project website" — so the Vault mark is always a link to Vault, and where
 * it cannot be one (inside a pick tile or a select option, which are controls themselves), the
 * monogram renders instead of the mark.
 */
const LINKED_MARKS: Readonly<Record<string, string>> = {
	"/icons/vault/Vault-LogoMark_onLight.svg": "https://developer.hashicorp.com/vault",
};

/**
 * Renders a connector's icon, falling back to a clean monogram tile if the image
 * is missing or fails to load (e.g. a cloud whose logo hasn't been added to
 * public/<slug>/ yet). Keeps the connectors UI from breaking on a 404. The mark is always drawn
 * in its owner's colours (see the note at the top of this file).
 *
 * `canLink` says the icon is NOT inside another control, so a mark whose owner requires it to
 * hyperlink to the project (Vault) may render as that link. Without it such a mark renders the
 * monogram.
 */
export function ConnectorIcon({
	src,
	name,
	size = 28,
	canLink = false,
}: {
	src?: string | null;
	name: string;
	size?: number;
	canLink?: boolean;
}) {
	const [errored, setErrored] = useState(false);
	const linkTo = src ? LINKED_MARKS[src] : undefined;

	if (!src || errored || (linkTo !== undefined && !canLink)) {
		return (
			<span
				className="font-semibold text-muted-foreground select-none"
				style={{ fontSize: Math.round(size * 0.5) }}
				aria-hidden
			>
				{name.charAt(0).toUpperCase()}
			</span>
		);
	}

	const tone = "object-contain";
	const darkSrc = DARK_VARIANTS[src];
	const mark = darkSrc ? (
		<>
			<Image
				src={src}
				alt={name}
				width={size}
				height={size}
				className={cn(tone, "dark:hidden")}
				onError={() => setErrored(true)}
			/>
			{/* Both carry the name: `display: none` takes the hidden one out of the accessibility
			    tree, so exactly one is ever announced. */}
			<Image
				src={darkSrc}
				alt={name}
				width={size}
				height={size}
				className={cn(tone, "hidden dark:block")}
				onError={() => setErrored(true)}
			/>
		</>
	) : (
		<Image
			src={src}
			alt={name}
			width={size}
			height={size}
			className={tone}
			onError={() => setErrored(true)}
		/>
	);

	if (linkTo === undefined) return mark;
	return (
		<a
			href={linkTo}
			target="_blank"
			rel="noopener noreferrer"
			title={`${name} project site`}
			className="inline-flex"
		>
			{mark}
		</a>
	);
}
