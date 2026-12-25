// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE HANDOVER BUNDLE (CON-L14, #6927). Before an environment is released the person downloads what
// they need to manage it themselves: the tofu state, the module source it was applied from, the
// provider lock file, and a README saying how to move the state to their own backend. Then Alethia
// stops managing it and destroys nothing (Terraform's `removed { destroy = false }`, CloudFormation's
// `DeletionPolicy: Retain`).
//
// The archive is BYTE-DETERMINISTIC: the same files always give the same bytes, so the same sha256.
// That is what lets the release be bound to the bundle without storing it: the dialog downloads it,
// shows its digest, and sends the digest back with the release; the server rebuilds the bundle from
// the same inputs and refuses a release whose digest does not match — the state moved since the
// download, or the person never had it. The Activity entry records the digest.
//
// Determinism, concretely: entries sorted by path; every mtime, uid and gid is 0; one file mode; no
// user or group names; and the gzip header's OS byte is set to 255 ("unknown"), because zlib writes
// the host's (3 on Linux, 19 on macOS) and a digest must not depend on where it was computed.
//
// This file is pure: bytes in, bytes out. Reading the state and the module source is the caller's.

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

/** One file in the bundle: its path inside the archive and its bytes. */
export interface HandoverFile {
	path: string;
	content: Uint8Array;
}

/** A tar block is 512 bytes; every header and every file body is padded to one. */
const BLOCK = 512;

/** The mode every entry carries: a plain readable file. */
const FILE_MODE = 0o644;

/** Writes `value` as a NUL-terminated, zero-padded octal field of `width` bytes into `header` at `offset`. */
function octal(header: Uint8Array, offset: number, width: number, value: number): void {
	const digits = value.toString(8).padStart(width - 1, "0");
	if (digits.length > width - 1) throw new Error(`tar: ${value} does not fit a ${width}-byte field`);
	header.set(new TextEncoder().encode(digits), offset);
	header[offset + width - 1] = 0;
}

/** Writes `text` into `header` at `offset`, refusing one longer than `width`. */
function text(header: Uint8Array, offset: number, width: number, value: string): void {
	const bytes = new TextEncoder().encode(value);
	if (bytes.length > width) throw new Error(`tar: "${value}" is longer than ${width} bytes`);
	header.set(bytes, offset);
}

/**
 * Splits a path into USTAR's `prefix` (≤155 bytes) and `name` (≤100 bytes) at a slash, or refuses a
 * path that cannot be represented — never truncates, because a truncated path is a different file.
 */
function splitPath(path: string): { prefix: string; name: string } {
	if (new TextEncoder().encode(path).length <= 100) return { prefix: "", name: path };
	for (let i = path.length - 1; i > 0; i--) {
		if (path[i] !== "/") continue;
		const prefix = path.slice(0, i);
		const name = path.slice(i + 1);
		const fits = new TextEncoder().encode(prefix).length <= 155 && new TextEncoder().encode(name).length <= 100;
		if (fits && name.length > 0) return { prefix, name };
	}
	throw new Error(`tar: the path "${path}" is too long for a USTAR header`);
}

/** The 512-byte USTAR header for a regular file at `path` of `size` bytes. */
function header(path: string, size: number): Uint8Array {
	const h = new Uint8Array(BLOCK);
	const { prefix, name } = splitPath(path);
	text(h, 0, 100, name);
	octal(h, 100, 8, FILE_MODE);
	octal(h, 108, 8, 0); // uid
	octal(h, 116, 8, 0); // gid
	octal(h, 124, 12, size);
	octal(h, 136, 12, 0); // mtime
	h.fill(0x20, 148, 156); // the checksum field counts as spaces while it is summed
	h[156] = 0x30; // typeflag '0': a regular file
	text(h, 257, 6, "ustar");
	text(h, 263, 2, "00");
	text(h, 345, 155, prefix);
	let sum = 0;
	for (const byte of h) sum += byte;
	const digits = sum.toString(8).padStart(6, "0");
	text(h, 148, 6, digits);
	h[154] = 0;
	h[155] = 0x20;
	return h;
}

/** A USTAR archive of `files`, sorted by path, ending in the two zero blocks the format requires. */
export function tarArchive(files: readonly HandoverFile[]): Uint8Array {
	const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const seen = new Set<string>();
	const parts: Uint8Array[] = [];
	for (const file of sorted) {
		if (seen.has(file.path)) throw new Error(`tar: "${file.path}" appears twice`);
		if (file.path.startsWith("/") || file.path.split("/").includes("..")) {
			throw new Error(`tar: "${file.path}" is not a relative path inside the bundle`);
		}
		seen.add(file.path);
		parts.push(header(file.path, file.content.length), file.content);
		const pad = (BLOCK - (file.content.length % BLOCK)) % BLOCK;
		if (pad > 0) parts.push(new Uint8Array(pad));
	}
	parts.push(new Uint8Array(BLOCK * 2));
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

/** Gzips `bytes` with a header that does not depend on the host: mtime 0 and OS byte 255. */
export function gzipDeterministic(bytes: Uint8Array): Uint8Array {
	const gz = new Uint8Array(gzipSync(bytes, { level: 9 }));
	gz[9] = 255;
	return gz;
}

/** The hex sha256 of `bytes`. */
export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** The bundle's bytes (a .tar.gz) and their digest. */
export interface HandoverBundle {
	bytes: Uint8Array;
	sha256: string;
}

/** Builds the bundle from its files. The same files always give the same bytes and digest. */
export function handoverBundle(files: readonly HandoverFile[]): HandoverBundle {
	const bytes = gzipDeterministic(tarArchive(files));
	return { bytes, sha256: sha256Hex(bytes) };
}

/** What the README says about the environment being handed over. */
export interface HandoverFacts {
	/** `project/environment`. */
	ref: string;
	/** The cloud, as the console names it (e.g. "AWS"). */
	cloud: string;
	/** The account as the console shows it (e.g. "123456789012"), or null when unknown. */
	account: string | null;
	/** Managed resource instances in the state. */
	resources: number;
	/** The template version the project was created with (`projects.iac_version`). */
	iacVersion: string;
	/** Whether `module/` and the lock file are in the bundle (false for a cloud with no template). */
	moduleIncluded: boolean;
}

/**
 * The bundle's README: what was handed over, that it keeps running and billing, and how to move the
 * state to a backend the person controls. Plain Markdown, no personal data — it names the
 * environment and the account, never a person.
 */
export function handoverReadme(f: HandoverFacts): string {
	const where = f.account ? `${f.cloud} ${f.account}` : f.cloud;
	return `# Handover: ${f.ref}

Alethia no longer manages this environment and destroyed nothing. Its ${f.resources} resources keep
running in ${where}, and ${f.cloud} keeps billing you for them. You manage them yourself from now on.

## What is in this bundle

| File | What it is |
| --- | --- |
| \`tofu.tfstate\` | The OpenTofu state, as Alethia last wrote it. It can hold sensitive values: store it like a secret. |
${
	f.moduleIncluded
		? `| \`module/\` | The module source the environment was applied from (template version ${f.iacVersion}). |
| \`.terraform.lock.hcl\` | The provider versions and checksums that module was locked to. |
`
		: `
The module source is not in this bundle: this environment's cloud has no Alethia template, so the
module it was applied from is your own. Use that module, at the version last deployed.
`
}
## Move the state to your own backend

1. Copy \`module/\` and \`.terraform.lock.hcl\` into a directory you control.
2. Add a \`backend\` block for the backend you want (for example S3, GCS or azurerm) to that directory.
3. Put \`tofu.tfstate\` in the directory and run \`tofu init -migrate-state\`. Answer yes when OpenTofu
   asks to copy the existing state to the new backend.
4. Run \`tofu plan\` with the same input values the environment was deployed with. A plan with no
   changes means the module, the inputs and the state agree.

Until you do, nothing manages these resources. Do not run \`tofu destroy\` unless you mean to remove
them: Alethia will not stop you, and cannot undo it.
`;
}

/** What the README says about a runner being handed over (#9932). */
export interface RunnerHandoverFacts {
	/** The runner's name. */
	ref: string;
	/** The cloud, as the console names it (e.g. "AWS"). */
	cloud: string;
	/** The account as the console shows it, or null when unknown. */
	account: string | null;
	/** Managed resource instances in the runner's state. */
	resources: number;
}

/**
 * The README of a runner's handover bundle: that its infrastructure keeps running and billing, that
 * the runner itself keeps working as a registered runner, and how to take over or remove what it
 * runs on. No personal data — it names the runner and the account, never a person.
 */
export function runnerHandoverReadme(f: RunnerHandoverFacts): string {
	const where = f.account ? `${f.cloud} ${f.account}` : f.cloud;
	return `# Handover: runner ${f.ref}

Alethia no longer manages this runner's infrastructure and destroyed nothing. Its ${f.resources}
resources keep running in ${where}, and ${f.cloud} keeps billing you for them. You manage them
yourself from now on.

The runner itself keeps working: it still connects to Alethia and runs jobs, now listed as a runner
you registered. Alethia will not update or destroy it any more.

## What is in this bundle

| File | What it is |
| --- | --- |
| \`tofu.tfstate\` | The OpenTofu state of the runner's infrastructure, as Alethia last wrote it. It can hold sensitive values: store it like a secret. |

## Take it over

1. Put \`tofu.tfstate\` in a directory with the runner module you want to manage it with, and a
   \`backend\` block for a backend you control.
2. Run \`tofu init -migrate-state\`, then \`tofu plan\`. A plan with no changes means the module and
   the state agree.

## Remove it

Remove the runner from the Runners page in Alethia, then delete its resources in ${f.cloud} — with
\`tofu destroy\` against this state, or from the cloud's own console. Alethia will not stop you, and
cannot undo it.
`;
}
