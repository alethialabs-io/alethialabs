#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Third-party brand marks (cloud, git-host, connector and other vendors' logos) have ONE home:
// `packages/assets/static/`, which `scripts/sync-public-assets.mjs` copies into each app's public/
// at build. Every mark there has a recorded source in `packages/assets/brand-marks.json`.
//
// WHY THIS EXISTS. On 2026-12-21 AWS's logo had changed (re:Invent 2026) and the old one was in two
// places: the package and a stale, tracked copy in apps/console/public/ that the gitignore said was
// never committed. The tracked copy also still served three marks a 2026-09-30 ruling had deleted
// from the package (docs/legal/DESIGN_SYSTEM_AUDIT.md). A mark kept in two places is updated in one.
//
// WHAT FAILS (each rule has a self-test case in both directions):
//   · unlisted     — a tracked image under packages/assets/static/ (outside `brand/`, Alethia's own
//                    marks, and `mkt-assets/`) that brand-marks.json does not list, or a tracked
//                    image ANYWHERE under apps/ or packages/ whose file name names a vendor
//                    (BRAND_WORDS) that is not listed. Listing it records where it came from. A
//                    file under a `diagrams/` directory is our own drawing about a product
//                    (`gitops-argocd.svg`), not the product's mark, and is not read.
//   · entry        — a brand-marks.json entry whose file is not tracked, or that lacks `brand`,
//                    `owner`, an https `source`, a `retrieved` date (YYYY-MM-DD) or `guidelines`.
//   · copy         — a tracked file under apps/<app>/public/<dir>/ where <dir> is a top-level
//                    directory of packages/assets/static: that is the sync's output, gitignored, and
//                    a committed copy goes stale (and keeps serving) the moment the package changes.
//   · package      — a dependency on, or an import from, a brand-icon library (simple-icons,
//                    react-icons, …), or a lucide brand glyph (`Github`, `Linkedin`, …): those draw
//                    a vendor's mark from a copy nobody here sourced or updates.
//   · email-mark   — an email template (packages/email/src, apps/<app>/emails, apps/<app>/lib/email)
//                    that draws Alethia's mark itself — an inline `<svg>`, or the bracket path
//                    `M11 6 H6.5` — instead of `EmailLockup` (packages/email/src/components/lockup.tsx),
//                    the PNG packages/brand renders from the website's AlethiaLockup. Gmail strips
//                    inline SVG, and a second drawing is how the email and the website came to show
//                    two different logos (2026-12-21).
//   · mark-filter  — a CSS filter, desaturation or opacity (`grayscale`, `brightness-*`, `invert`,
//                    `saturate-*`, `sepia`, `hue-rotate-*`, `contrast-*`, `opacity-*`, `filter:`)
//                    on a vendor mark: inside a component that draws marks (MARK_COMPONENT_FILES),
//                    in the opening tag of one (`<ProviderIcon className="grayscale">`), or a `mono`
//                    prop asking for one; or a brand-marks.json entry whose `colour` rule is missing
//                    or permits a filter. Trademark terms outrank the grayscale preference
//                    (2026-12-21): every owner on record forbids recolouring (AWS §9: "changing the
//                    proportion, color, or font"), and where an owner publishes a monochrome or
//                    light/dark rendering, THAT file is what is drawn — never a filtered colour one.
//   · dangling     — a literal path into the synced tree (`"/aws/…svg"`, `"/icons/x/x-32x32.png"`)
//                    in tracked source or JSON that resolves to no file in packages/assets/static.
//
// WHAT IS NOT CHECKED, so nobody reads this as more than it is:
//   · inline SVG path data in components (alert channels, agent apps, the footer's social glyphs,
//     ProviderIcon's GitHub and Google): text, not files. Those marks are listed per component in
//     brand-marks.json's `inline` section, by hand;
//   · whether a listed mark is still its vendor's CURRENT mark — that is a dated research question,
//     answered in the manifest's `retrieved` field, not by a script;
//   · a filter on an ANCESTOR of a mark (`<div className="grayscale"><ProviderIcon …/></div>`) or
//     a stylesheet rule that reaches one: only the mark components and their own opening tags are
//     read. A wrapper filter is the same defect; this reads tags, not the cascade;
//   · a path built at run time (`/icons/${id}/…`): this reads text, not values;
//   · tests and `scripts/` directories, whose fixtures name paths that deliberately do not exist.
//
// Usage:  node scripts/check-brand-marks.mjs [--self-test]

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./check-single-keydown.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const STATIC = "packages/assets/static/";
/** The components that draw vendor marks. None may apply a filter, desaturation or opacity. */
export const MARK_COMPONENT_FILES = [
	"packages/ui/src/provider-icon.tsx",
	"apps/console/components/connectors/connector-icon.tsx",
	"apps/console/components/connectors/git-provider-icon.tsx",
	"apps/console/components/alerts/channel-icon.tsx",
	"apps/console/components/agents/agent-icon.tsx",
];
/** Their JSX names, whose opening tags are read at every call site. */
export const MARK_COMPONENTS = ["ProviderIcon", "GitProviderIcon", "ConnectorIcon", "ChannelIcon", "AgentIcon", "Prov"];
/** A class token or style that alters how a mark looks. */
export const FILTER = /(?<![\w-])(?:[a-z0-9-]+:)*(?:grayscale|invert|sepia|(?:brightness|saturate|contrast|hue-rotate|opacity)-[\w.[\]%/]+)(?![\w-])|\bfilter\s*:|\bmono=\{/;
/** The colour rules a brand-marks.json entry may record. */
export const COLOUR_RULES = ["official-colours", "official-monochrome"];

/** Every opening tag of a mark component in `code`, as `{ name, tag, offset }`. */
export function markTags(code) {
	const out = [];
	const re = new RegExp(`<(${MARK_COMPONENTS.join("|")})\\b`, "g");
	for (const m of code.matchAll(re)) {
		// The tag runs to its first unbraced `>`.
		let depth = 0;
		let end = m.index + m[0].length;
		for (; end < code.length; end++) {
			const c = code[end];
			if (c === "{") depth++;
			else if (c === "}") depth--;
			else if (c === ">" && depth === 0) break;
		}
		out.push({ name: m[1], tag: code.slice(m.index, end + 1), offset: m.index });
	}
	return out;
}

/** The one email component allowed to draw the lockup (as the rendered PNG). */
export const EMAIL_LOCKUP_FILE = "packages/email/src/components/lockup.tsx";

/** Is this source file an email template or email component? */
export function isEmailSource(path) {
	return (
		path.startsWith("packages/email/src/") ||
		/^apps\/[^/]+\/emails\//.test(path) ||
		/^apps\/[^/]+\/lib\/email\//.test(path)
	);
}
export const MANIFEST = "packages/assets/brand-marks.json";
/** Directories under STATIC that hold Alethia's own marks or site art, not a vendor's. */
export const OWN_DIRS = ["brand/", "mkt-assets/"];

const IMAGE = /\.(svg|png|ico|webp|jpe?g|gif|avif)$/i;
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|json)$/;

/** Words that, in an image's file name, say it is a vendor's mark. Lower-case, whole tokens. */
export const BRAND_WORDS = [
	"aws", "amazon", "gcp", "google", "azure", "microsoft", "entra", "alibaba", "aliyun", "hetzner",
	"digitalocean", "civo", "github", "gitlab", "bitbucket", "atlassian", "cloudflare", "datadog",
	"docker", "dockerhub", "grafana", "prometheus", "vault", "hashicorp", "kubernetes", "k8s", "argo",
	"argocd", "helm", "karpenter", "openai", "anthropic", "claude", "slack", "discord", "okta",
	"stripe", "linkedin", "twitter", "youtube", "mattermost", "pagerduty", "teams",
];

/** Brand-icon libraries: a vendor mark drawn from them is a copy nobody here sourced. */
export const ICON_PACKAGES = [
	"simple-icons",
	"react-icons",
	"@icons-pack/react-simple-icons",
	"@thesvg/react",
	"@lobehub/icons",
	"devicons-react",
];

/** lucide's (deprecated) brand glyphs, as import names. */
export const LUCIDE_BRANDS = [
	"Chrome", "Codepen", "Codesandbox", "Dribbble", "Facebook", "Figma", "Framer", "Github",
	"Gitlab", "Instagram", "Linkedin", "Pocket", "Slack", "Trello", "Twitch", "Twitter", "Youtube",
];

/** Is this an image file (by extension)? */
function isImage(path) {
	return IMAGE.test(path);
}

/** Does this image's file name carry a vendor word as a whole token? */
export function namesABrand(path) {
	const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase().replace(IMAGE, "");
	const tokens = base.split(/[^a-z0-9]+/).filter(Boolean);
	return tokens.some((t) => BRAND_WORDS.includes(t));
}

/** Is this source file one the content rules read (not a test, fixture or script)? */
export function readsSource(path) {
	if (!SOURCE.test(path)) return false;
	if (!(path.startsWith("apps/") || path.startsWith("packages/") || path.startsWith("ee/"))) return false;
	if (/(^|\/)(tests|__tests__|e2e|testdata|fixtures|scripts|node_modules|\.next|dist)\//.test(path)) return false;
	if (/\.(test|spec)\.[a-z]+$/.test(path)) return false;
	if (/(^|\/)(CHANGELOG\.md|package-lock\.json)$/.test(path)) return false;
	return true;
}

/** The top-level directories of the synced tree, from the tracked file list. */
export function syncedDirs(tracked) {
	const dirs = new Set();
	for (const p of tracked) {
		if (!p.startsWith(STATIC)) continue;
		const rest = p.slice(STATIC.length);
		const slash = rest.indexOf("/");
		if (slash > 0) dirs.add(rest.slice(0, slash));
	}
	return dirs;
}

/** Validates one manifest entry's fields; returns a list of what is missing or malformed. */
function entryProblems(e) {
	const out = [];
	for (const k of ["brand", "owner", "guidelines"]) if (typeof e[k] !== "string" || !e[k].trim()) out.push(`no ${k}`);
	if (typeof e.source !== "string" || !e.source.startsWith("https://")) out.push("source is not an https URL");
	if (typeof e.retrieved !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(e.retrieved)) out.push("retrieved is not YYYY-MM-DD");
	if (!Array.isArray(e.files) || e.files.length === 0) out.push("no files");
	return out;
}

/** Validates an entry's colour rule; returns what is wrong with it. */
function colourProblems(e) {
	const c = e.colour;
	if (!c || typeof c !== "object") return ["no colour rule"];
	const out = [];
	if (!COLOUR_RULES.includes(c.rule)) out.push(`colour.rule is not one of ${COLOUR_RULES.join(", ")}`);
	if (c.filter !== "forbidden") out.push('colour.filter is not "forbidden" (no owner on record permits one; a brand that does needs its own rendering path, not a filter on a shared component)');
	if (typeof c.basis !== "string" || !c.basis.trim()) out.push("colour.basis (the owner's words) is empty");
	return out;
}

/**
 * Every finding for a tree: `tracked` is the repo-relative tracked file list, `read(path)` returns a
 * tracked file's text, `manifest` is brand-marks.json parsed. Pure, so the self-test can seed a tree.
 */
export function check({ tracked, read, manifest }) {
	const findings = [];
	const trackedSet = new Set(tracked);
	const listed = new Set();
	for (const e of manifest.marks ?? []) {
		const problems = entryProblems(e);
		for (const pr of problems) findings.push({ rule: "entry", path: MANIFEST, detail: `${e.brand ?? "?"}: ${pr}` });
		for (const pr of colourProblems(e)) findings.push({ rule: "mark-filter", path: MANIFEST, detail: `${e.brand ?? "?"}: ${pr}` });
		for (const f of e.files ?? []) {
			listed.add(f);
			if (!trackedSet.has(f)) findings.push({ rule: "entry", path: MANIFEST, detail: `${e.brand ?? "?"}: ${f} is not a tracked file` });
		}
	}

	const dirs = syncedDirs(tracked);
	for (const p of tracked) {
		if (isImage(p) && p.startsWith(STATIC) && !OWN_DIRS.some((d) => p.startsWith(STATIC + d)) && !listed.has(p)) {
			findings.push({ rule: "unlisted", path: p, detail: `a vendor mark with no entry in ${MANIFEST}` });
		} else if (
			isImage(p) &&
			!p.startsWith(STATIC) &&
			(p.startsWith("apps/") || p.startsWith("packages/")) &&
			namesABrand(p) &&
			!/(^|\/)diagrams\//.test(p) &&
			!listed.has(p)
		) {
			findings.push({ rule: "unlisted", path: p, detail: `its name says it is a vendor mark, and ${MANIFEST} does not list it` });
		}
		const pub = /^apps\/[^/]+\/public\/([^/]+)\//.exec(p);
		if (pub && dirs.has(pub[1])) {
			findings.push({ rule: "copy", path: p, detail: `a committed copy of ${STATIC}${pub[1]}/ — the build syncs it; git rm --cached it` });
		}
	}

	const pkgDep = new RegExp(`"(${ICON_PACKAGES.map((x) => x.replace(/[/@.-]/g, "\\$&")).join("|")})"\\s*:`);
	const pkgImport = new RegExp(`from\\s+["'](${ICON_PACKAGES.map((x) => x.replace(/[/@.-]/g, "\\$&")).join("|")})(/[^"']*)?["']`);
	const lucideImport = /import\s*\{([^}]*)\}\s*from\s*["']lucide-react["']/g;
	const assetPath = new RegExp(`["'\`](/(?:${[...dirs].map((d) => d.replace(/[.-]/g, "\\$&")).join("|") || "\\0"})/[^"'\`\\s$]+\\.(?:svg|png|ico|webp|jpe?g))["'\`]`, "g");

	for (const p of tracked) {
		const isPkgJson = /(^|\/)package\.json$/.test(p) && (p.startsWith("apps/") || p.startsWith("packages/") || p.startsWith("ee/") || p === "package.json");
		if (!isPkgJson && !readsSource(p)) continue;
		const text = read(p);
		if (isPkgJson) {
			const m = pkgDep.exec(text);
			if (m) findings.push({ rule: "package", path: p, detail: `depends on ${m[1]}` });
			continue;
		}
		const im = pkgImport.exec(text);
		if (im) findings.push({ rule: "package", path: p, detail: `imports ${im[1]}` });
		for (const m of text.matchAll(lucideImport)) {
			const names = m[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0].replace(/Icon$/, ""));
			for (const n of names) if (LUCIDE_BRANDS.includes(n)) findings.push({ rule: "package", path: p, detail: `imports lucide's ${n} brand glyph` });
		}
		if (/\.(tsx|jsx)$/.test(p)) {
			const code = stripComments(text);
			if (MARK_COMPONENT_FILES.includes(p)) {
				const m = FILTER.exec(code);
				if (m) findings.push({ rule: "mark-filter", path: p, detail: `draws vendor marks and applies \`${m[0]}\` — render each mark as its owner supplies it` });
			} else {
				for (const { name, tag } of markTags(code)) {
					const m = FILTER.exec(tag);
					if (m) findings.push({ rule: "mark-filter", path: p, detail: `<${name}> is given \`${m[0]}\` — trademark terms forbid altering a vendor mark` });
				}
			}
		}
		if (isEmailSource(p) && p !== EMAIL_LOCKUP_FILE && /\.(tsx|jsx)$/.test(p)) {
			if (/<svg[\s>]/.test(text) || /M11 6 H6\.5/.test(text)) {
				findings.push({ rule: "email-mark", path: p, detail: "draws Alethia's mark itself; use <EmailLockup /> from @repo/email/components/lockup" });
			}
		}
		for (const m of text.matchAll(assetPath)) {
			if (!trackedSet.has(STATIC + m[1].slice(1))) findings.push({ rule: "dangling", path: p, detail: `${m[1]} is not a file in ${STATIC}` });
		}
	}
	return findings;
}

/** Prints the findings and returns the exit code (1 when anything was found). */
export function report(findings, out = console.log, err = console.error) {
	for (const f of findings) err(`✗ [${f.rule}] ${f.path}: ${f.detail}`);
	if (findings.length === 0) {
		out(`✓ check-brand-marks: every vendor mark has one home (${STATIC}) and a recorded source`);
		return 0;
	}
	err(`\n✗ check-brand-marks: ${findings.length} finding(s). A vendor mark lives once, in ${STATIC}, with an entry in ${MANIFEST}.`);
	return 1;
}

/** The tracked file list of the repository. */
function trackedFiles(root) {
	return execFileSync("git", ["ls-files", "-z"], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
		.toString()
		.split("\0")
		.filter(Boolean);
}

/** Each case seeds a tree and names the rules it must produce. The exit code is the test. */
function selfTest() {
	const good = {
		brand: "AWS",
		owner: "Amazon Web Services, Inc.",
		source: "https://aws.amazon.com/",
		retrieved: "2026-12-21",
		guidelines: "https://aws.amazon.com/trademark-guidelines/",
		files: ["packages/assets/static/aws/aws-logo.svg"],
		colour: { rule: "official-colours", filter: "forbidden", basis: "§9: no changing the proportion, color, or font" },
	};
	const base = ["packages/assets/static/aws/aws-logo.svg", "packages/assets/static/brand/alethia-mark.svg"];
	const cases = [
		["a clean tree", { tracked: base, files: {}, marks: [good] }, []],
		["an unlisted vendor mark in the package", { tracked: [...base, "packages/assets/static/gcp/favicon_16x16.png"], files: {}, marks: [good] }, ["unlisted"]],
		["Alethia's own marks need no entry", { tracked: [...base, "packages/assets/static/brand/alethia-lockup.svg"], files: {}, marks: [good] }, []],
		["a brand-named image outside the package", { tracked: [...base, "apps/docs/public/img/deploy-to-azure.svg"], files: {}, marks: [good] }, ["unlisted"]],
		["...is fine once listed", { tracked: [...base, "apps/docs/public/img/deploy-to-azure.svg"], files: {}, marks: [good, { ...good, brand: "Azure", files: ["apps/docs/public/img/deploy-to-azure.svg"] }] }, []],
		["a docs diagram about a product is not its mark", { tracked: [...base, "apps/docs/public/diagrams/concepts/gitops-argocd.svg"], files: {}, marks: [good] }, []],
		["a non-brand image outside the package", { tracked: [...base, "apps/docs/public/diagrams/realtime.svg"], files: {}, marks: [good] }, []],
		["a brand word inside another word is not a brand", { tracked: [...base, "apps/docs/public/img/vaulted-ceiling.png", "apps/docs/public/img/awsome.png"], files: {}, marks: [good] }, []],
		["a listed file that is not tracked", { tracked: base, files: {}, marks: [{ ...good, files: ["packages/assets/static/aws/gone.svg"] }] }, ["entry", "unlisted"]],
		["an entry with no source date", { tracked: base, files: {}, marks: [{ ...good, retrieved: "Dec 2026" }] }, ["entry"]],
		["an entry with an http source", { tracked: base, files: {}, marks: [{ ...good, source: "http://aws.amazon.com/" }] }, ["entry"]],
		["a committed copy of the synced tree", { tracked: [...base, "apps/console/public/aws/aws-logo.svg"], files: {}, marks: [good] }, ["unlisted", "copy"]],
		["an app's own public dir is fine", { tracked: [...base, "apps/console/public/connector-terraform/aws.tf"], files: {}, marks: [good] }, []],
		["a simple-icons dependency", { tracked: [...base, "apps/console/package.json"], files: { "apps/console/package.json": '{"dependencies":{"simple-icons":"^16"}}' }, marks: [good] }, ["package"]],
		["a react-icons import", { tracked: [...base, "apps/console/x.tsx"], files: { "apps/console/x.tsx": 'import { SiAmazonwebservices } from "react-icons/si";' }, marks: [good] }, ["package"]],
		["a lucide brand glyph", { tracked: [...base, "packages/brand/src/x.tsx"], files: { "packages/brand/src/x.tsx": 'import { ArrowUpRight, GithubIcon } from "lucide-react";' }, marks: [good] }, ["package"]],
		["ordinary lucide glyphs", { tracked: [...base, "packages/brand/src/x.tsx"], files: { "packages/brand/src/x.tsx": 'import { ArrowUpRight, Mail, GitBranch } from "lucide-react";' }, marks: [good] }, []],
		["a dangling mark path", { tracked: [...base, "apps/console/x.tsx"], files: { "apps/console/x.tsx": 'const src = "/aws/favicon_64x64.png";' }, marks: [good] }, ["dangling"]],
		["a dangling path in a catalog JSON", { tracked: [...base, "packages/core/categories/catalog.json"], files: { "packages/core/categories/catalog.json": '{"icon_url": "/aws/favicon_64x64.png"}' }, marks: [good] }, ["dangling"]],
		["a resolving mark path", { tracked: [...base, "apps/console/x.tsx"], files: { "apps/console/x.tsx": 'const src = "/aws/aws-logo.svg";' }, marks: [good] }, []],
		["a run-time path is not read", { tracked: [...base, "apps/console/x.tsx"], files: { "apps/console/x.tsx": "const src = `/aws/${n}.svg`;" }, marks: [good] }, []],
		["an email template drawing the mark", { tracked: [...base, "packages/email/src/components/header.tsx"], files: { "packages/email/src/components/header.tsx": '<svg viewBox="0 0 32 32"><path d="M11 6 H6.5 V26 H11" /></svg>' }, marks: [good] }, ["email-mark"]],
		["an app's email template with an inline svg", { tracked: [...base, "apps/marketing/emails/release.tsx"], files: { "apps/marketing/emails/release.tsx": "<svg width={22} />" }, marks: [good] }, ["email-mark"]],
		["the email lockup component may", { tracked: [...base, "packages/email/src/components/lockup.tsx"], files: { "packages/email/src/components/lockup.tsx": "<svg />" }, marks: [good] }, []],
		["an email template using EmailLockup", { tracked: [...base, "apps/console/emails/invite.tsx"], files: { "apps/console/emails/invite.tsx": "<EmailLayout><EmailLockup /></EmailLayout>" }, marks: [good] }, []],
		["a console component with an svg is not an email", { tracked: [...base, "apps/console/components/x.tsx"], files: { "apps/console/components/x.tsx": '<svg><path d="M11 6 H6.5 V26 H11" /></svg>' }, marks: [good] }, []],
		["an entry with no colour rule", { tracked: base, files: {}, marks: [{ ...good, colour: undefined }] }, ["mark-filter"]],
		["an entry that permits a filter", { tracked: base, files: {}, marks: [{ ...good, colour: { ...good.colour, filter: "permitted" } }] }, ["mark-filter"]],
		["grayscale passed to ProviderIcon", { tracked: [...base, "apps/console/x.tsx"], files: { "apps/console/x.tsx": '<ProviderIcon provider="aws" className="grayscale" />' }, marks: [good] }, ["mark-filter"]],
		["a variant-prefixed opacity on a multi-line tag", { tracked: [...base, "packages/brand/src/x.tsx"], files: { "packages/brand/src/x.tsx": '<ProviderIcon\n  provider={p}\n  className={cn("shrink-0", "dark:opacity-55")}\n/>' }, marks: [good] }, ["mark-filter"]],
		["a mono prop on ConnectorIcon", { tracked: [...base, "apps/console/x.tsx"], files: { "apps/console/x.tsx": "<ConnectorIcon src={s} name={n} mono={!ok} />" }, marks: [good] }, ["mark-filter"]],
		["a filter inside a mark component", { tracked: [...base, "packages/ui/src/provider-icon.tsx"], files: { "packages/ui/src/provider-icon.tsx": 'const tone = cn("object-contain", mono && "grayscale");' }, marks: [good] }, ["mark-filter"]],
		["brightness-0 in a mark component", { tracked: [...base, "apps/console/components/alerts/channel-icon.tsx"], files: { "apps/console/components/alerts/channel-icon.tsx": '<img className="brightness-0 dark:invert" />' }, marks: [good] }, ["mark-filter"]],
		["a comment naming grayscale is not code", { tracked: [...base, "packages/ui/src/provider-icon.tsx"], files: { "packages/ui/src/provider-icon.tsx": "// no grayscale here\nconst a = 1;" }, marks: [good] }, []],
		["a plain ProviderIcon", { tracked: [...base, "apps/console/x.tsx"], files: { "apps/console/x.tsx": '<ProviderIcon provider="aws" size={16} className="shrink-0" />' }, marks: [good] }, []],
		["grayscale on something that is not a mark", { tracked: [...base, "apps/console/x.tsx"], files: { "apps/console/x.tsx": '<div className="grayscale opacity-50"><ProviderIcon provider="aws" /></div>' }, marks: [good] }, []],
		["a similarly named component is not a mark", { tracked: [...base, "apps/console/x.tsx"], files: { "apps/console/x.tsx": '<ProviderIconGrid className="opacity-50" />' }, marks: [good] }, []],
		["tests are not read", { tracked: [...base, "apps/console/tests/x.test.tsx"], files: { "apps/console/tests/x.test.tsx": '"/aws/nope.png"' }, marks: [good] }, []],
	];
	let failed = 0;
	for (const [name, t, want] of cases) {
		const got = check({ tracked: t.tracked, read: (p) => t.files[p] ?? "", manifest: { marks: t.marks } })
			.map((f) => f.rule)
			.sort();
		if (JSON.stringify(got) !== JSON.stringify([...want].sort())) {
			failed++;
			console.error(`✗ self-test: ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
		}
	}
	const quiet = () => {};
	if (report([{ rule: "copy", path: "x", detail: "y" }], quiet, quiet) !== 1 || report([], quiet, quiet) !== 0) {
		failed++;
		console.error("✗ self-test: report() does not exit 1 on a finding and 0 on none");
	}
	if (failed) {
		console.error(`check-brand-marks --self-test: ${failed} failure(s)`);
		return 1;
	}
	console.log(`✓ check-brand-marks --self-test: ${cases.length} cases behave, both directions`);
	return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.includes("--self-test")) process.exit(selfTest());
	const tracked = trackedFiles(ROOT);
	const manifest = JSON.parse(readFileSync(join(ROOT, MANIFEST), "utf8"));
	process.exit(report(check({ tracked, read: (p) => readFileSync(join(ROOT, p), "utf8"), manifest })));
}
