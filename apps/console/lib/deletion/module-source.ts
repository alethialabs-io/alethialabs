// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import "server-only";

// The module source a handover bundle carries (#6927): the project template for the environment's
// cloud, `infra/templates/project/<cloud>`, as this console was built with it, plus its
// `.terraform.lock.hcl`. next.config.ts traces the directory into the standalone build
// (`outputFileTracingIncludes`), where it sits at the same path relative to the app as in the repo,
// and the standalone server runs from the app's own directory — so one relative path serves both.
//
// A cloud with no template directory (a bring-your-own module, a cloud added later) yields no module:
// the README then says so, rather than the release being refused, because a refused release can leave
// an environment whose destroy keeps failing undeletable.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isEnumMember } from "@/lib/coerce";
import { cloudProvider } from "@/lib/db/schema/enums";
import type { HandoverFile } from "./handover";

/** Where the project templates sit relative to the console app's directory. */
const TEMPLATES_DIR = join(process.cwd(), "..", "..", "infra", "templates", "project");

/** The lock file's name, carried at the bundle's root rather than inside `module/`. */
const LOCK_FILE = ".terraform.lock.hcl";


/** Every regular file under `dir`, relative to `root`, skipping tofu's own working directories. */
function walk(root: string, dir: string, out: string[]): void {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === ".terraform") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walk(root, full, out);
		else if (entry.isFile()) out.push(relative(root, full));
	}
}

/** The template module for `cloud` as bundle files under `module/`, and its lock file, or nulls when absent. */
export function templateModule(cloud: string): { module: HandoverFile[]; lock: HandoverFile | null } {
	// Only a known cloud's name ever reaches the file system — never a string from elsewhere.
	if (!isEnumMember(cloud, cloudProvider.enumValues)) return { module: [], lock: null };
	const root = join(TEMPLATES_DIR, cloud);
	try {
		if (!statSync(root).isDirectory()) return { module: [], lock: null };
	} catch {
		return { module: [], lock: null };
	}
	const paths: string[] = [];
	walk(root, root, paths);
	const files: HandoverFile[] = [];
	let lock: HandoverFile | null = null;
	for (const path of paths) {
		const content = new Uint8Array(readFileSync(join(root, path)));
		const posix = path.split("\\").join("/");
		if (posix === LOCK_FILE) lock = { path: LOCK_FILE, content };
		else files.push({ path: `module/${posix}`, content });
	}
	return { module: files, lock };
}
