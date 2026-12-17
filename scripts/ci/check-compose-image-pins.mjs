#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// No production compose overlay may run an image the registry can change under it (#9546).
//
// On 2026-12-17 the tunnel overlay pinned `cloudflare/cloudflared:latest`. A deploy's `compose pull`
// fetched a new upstream release, the main `up -d` recreated cloudflared, and that cut the SSH
// session the deploy itself ran over: compose died mid-`up` and production was down for over an
// hour. A `:latest` tag means "whatever upstream pushed last", so any deploy can recreate the
// container, not only the one that meant to.
//
// WHAT IS CHECKED, per file (the two overlays the production deploy layers):
//
//   deploy/prod/docker-compose.tunnel.yml   every image, with any `${VAR:-default}` resolved to its
//                                           default, must be `<name>:<tag>@sha256:<64 hex>`, and the
//                                           tag must not be `latest`. A `${VAR}` with no default is
//                                           refused: nothing would say what runs.
//   deploy/prod/docker-compose.prod.yml     no LITERAL `:latest` and no untagged literal image. A
//                                           `${ALETHIA_IMAGE_TAG:-latest}` default is allowed: the
//                                           deploy always writes that key (the sha it promotes),
//                                           and the images are our own. A third-party image (not
//                                           ghcr.io/alethialabs-io/) must be digest-pinned, as in
//                                           the tunnel overlay.
//
// THE BOUNDARY. Images are read line-wise: a service is a two-space key under `services:`, its
// image the four-space `image:` line. An image set any other way (an anchor, a merge key, a
// four-space line under another top-level key) is not read. A service-level `image:` that this
// parser does not find fails the check only if the file has NO image lines at all, because then
// the parser, not the file, is wrong.
//
//   node scripts/ci/check-compose-image-pins.mjs              # the two production overlays
//   node scripts/ci/check-compose-image-pins.mjs --self-test  # hermetic fixtures, each must hold

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FIRST_PARTY = "ghcr.io/alethialabs-io/";
const PINNED = /^[a-z0-9][a-z0-9._\/-]*(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})@sha256:[0-9a-f]{64}$/;

/** The two production overlays, and which rule each is held to. */
const FILES = [
  { path: "deploy/prod/docker-compose.tunnel.yml", strict: true },
  { path: "deploy/prod/docker-compose.prod.yml", strict: false },
];

/** Every `<service> <image>` pair in a compose file's text (see THE BOUNDARY above). */
export function images(text) {
  const out = [];
  let inServices = false;
  let svc = null;
  for (const line of text.split("\n")) {
    if (/^services:\s*$/.test(line)) { inServices = true; continue; }
    if (/^[^\s#]/.test(line)) { inServices = false; svc = null; continue; }
    if (!inServices) continue;
    const s = line.match(/^ {2}([A-Za-z0-9][A-Za-z0-9_.-]*):\s*$/);
    if (s) { svc = s[1]; continue; }
    const i = line.match(/^ {4}image:\s*(.+?)\s*$/);
    if (i && svc) out.push({ service: svc, image: i[1].replace(/^["']|["']$/g, "") });
  }
  return out;
}

/** The reference with every `${VAR:-default}` / `${VAR-default}` replaced by its default; null if a `${VAR}` has none. */
export function resolveDefaults(ref) {
  let missing = false;
  const out = ref.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}/g, (_, _v, def) => {
    if (def === undefined) { missing = true; return ""; }
    return def;
  });
  return missing ? null : out;
}

/** The tag of a resolved image reference ("" when it has none). */
function tagOf(ref) {
  const noDigest = ref.split("@")[0];
  const last = noDigest.split("/").pop();
  return last.includes(":") ? last.split(":").pop() : "";
}

/** Findings for one file's text; `strict` is the tunnel overlay's rule. */
export function check(text, strict, label) {
  const found = images(text);
  const problems = [];
  if (found.length === 0) problems.push(`${label}: no service image found; the parser no longer reads this file`);
  for (const { service, image } of found) {
    const literal = image.replace(/\$\{[^}]*\}/g, "");
    if (/:latest(@|$)/.test(literal)) {
      problems.push(`${label}: service ${service} uses a literal :latest tag (${image})`);
      continue;
    }
    const resolved = resolveDefaults(image);
    if (resolved === null) {
      problems.push(`${label}: service ${service} takes its image from a variable with no default (${image})`);
      continue;
    }
    const thirdParty = !resolved.startsWith(FIRST_PARTY);
    if (strict || thirdParty) {
      if (!PINNED.test(resolved)) {
        problems.push(`${label}: service ${service} is not pinned to <name>:<version>@sha256:<digest> (${resolved})`);
      } else if (tagOf(resolved) === "latest") {
        problems.push(`${label}: service ${service} pins a digest under the :latest tag (${resolved}); name the version`);
      }
    } else if (!image.includes("${") && !tagOf(resolved) && !resolved.includes("@")) {
      problems.push(`${label}: service ${service} has no tag, which means :latest (${image})`);
    }
  }
  return problems;
}

/** Hermetic cases: each fixture must produce findings exactly when `bad` says so. */
function selfTest() {
  const D = "@sha256:" + "a".repeat(64);
  const svc = (img) => `name: x\nservices:\n  one:\n    image: ${img}\n    restart: always\n`;
  const cases = [
    { name: "tunnel: literal :latest", text: svc("cloudflare/cloudflared:latest"), strict: true, bad: true },
    { name: "tunnel: quoted :latest", text: svc('"cloudflare/cloudflared:latest"'), strict: true, bad: true },
    { name: "tunnel: untagged", text: svc("cloudflare/cloudflared"), strict: true, bad: true },
    { name: "tunnel: version without digest", text: svc("cloudflare/cloudflared:2026.12.1"), strict: true, bad: true },
    { name: "tunnel: latest with digest", text: svc(`cloudflare/cloudflared:latest${D}`), strict: true, bad: true },
    { name: "tunnel: variable default :latest", text: svc('"${X:-cloudflare/cloudflared:latest}"'), strict: true, bad: true },
    { name: "tunnel: variable with no default", text: svc('"${X}"'), strict: true, bad: true },
    { name: "tunnel: short digest", text: svc("cloudflare/cloudflared:2026.12.1@sha256:abc"), strict: true, bad: true },
    { name: "tunnel: version + digest", text: svc(`cloudflare/cloudflared:2026.12.1${D}`), strict: true, bad: false },
    { name: "tunnel: variable default version + digest", text: svc(`"\${X:-cloudflare/cloudflared:2026.12.1${D}}"`), strict: true, bad: false },
    { name: "tunnel: no images at all", text: "services:\n  one:\n    restart: always\n", strict: true, bad: true },
    { name: "prod: first-party default :latest is the deploy's tag", text: svc('"ghcr.io/alethialabs-io/console:${ALETHIA_IMAGE_TAG:-latest}"'), strict: false, bad: false },
    { name: "prod: literal :latest", text: svc("ghcr.io/alethialabs-io/console:latest"), strict: false, bad: true },
    { name: "prod: third-party tag without digest", text: svc("caddy:2-alpine"), strict: false, bad: true },
    { name: "prod: third-party pinned", text: svc(`caddy:2.10-alpine${D}`), strict: false, bad: false },
    { name: "prod: first-party untagged literal", text: svc("ghcr.io/alethialabs-io/console"), strict: false, bad: true },
    { name: "a second service is read too", text: `services:\n  a:\n    image: x/y:1${D}\n  b:\n    image: x/z:latest\n`, strict: true, bad: true },
  ];
  let failed = 0;
  for (const c of cases) {
    const problems = check(c.text, c.strict, c.name);
    const ok = (problems.length > 0) === c.bad;
    console.log(`${ok ? "ok  " : "FAIL"} ${c.name}${problems.length ? ` -> ${problems.join("; ")}` : ""}`);
    if (!ok) failed += 1;
  }
  // The live files must pass, or the self-test is passing over a guard that would red the real run.
  for (const f of FILES) {
    const problems = check(readFileSync(join(ROOT, f.path), "utf8"), f.strict, f.path);
    console.log(`${problems.length ? "FAIL" : "ok  "} live ${f.path}${problems.length ? ` -> ${problems.join("; ")}` : ""}`);
    if (problems.length) failed += 1;
  }
  if (failed) {
    console.error(`check-compose-image-pins self-test: ${failed} case(s) failed`);
    process.exit(1);
  }
  console.log("check-compose-image-pins self-test: every case holds");
}

/** Check the two production overlays; exit 1 on any finding. */
function main() {
  if (process.argv.includes("--self-test")) return selfTest();
  const problems = FILES.flatMap((f) => check(readFileSync(join(ROOT, f.path), "utf8"), f.strict, f.path));
  if (problems.length) {
    for (const p of problems) console.error(`::error::${p}`);
    console.error("A production image must not change without a commit that changes it (#9546). Pin it: crane digest <image>:<version>.");
    process.exit(1);
  }
  console.log(`compose image pins: ${FILES.map((f) => f.path).join(", ")} pin every image`);
}

main();
