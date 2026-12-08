// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The chart's scheduled backup (templates/backup-cronjob.yaml, editions spec H9 §1.3 D6). It runs in
// the console-migrate image after the `dump` init container has written roles.sql and postgres.dump
// into WORK/b, and writes the same archive deploy/helm/backup.sh and deploy/selfhost/backup.sh write:
// MANIFEST, SHA256SUMS, env (the instance Secret, mounted at SECRET_DIR, plus ALETHIA_VERSION),
// roles.sql, postgres.dump and objects.tar.gz, in one tar with a .sha256 beside it.
//
// The object store's volume is mounted read-only at STORE_DIR (the pod is scheduled on the store's
// node). It is copied while the store's StatefulSet is scaled to zero, and the store is scaled back to
// one afterwards, also when the copy fails. The only API calls are the scale and reading the store's
// pod; the Role allows nothing else.
//
// Then the archive goes to TARGET: `pvc` (TARGET_DIR, keeping the newest KEEP archives) or `s3` (one
// PUT per file, AWS Signature V4, path-style, to S3_ENDPOINT/S3_BUCKET/S3_PREFIX). Nothing here
// prints a secret value.

import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";

const env = process.env;
const WORK = env.WORK_DIR || "/work";
const STAGE = path.join(WORK, "b");
const TIMEOUT_MS = Number(env.TIMEOUT_SECONDS || 180) * 1000;
const SA = "/var/run/secrets/kubernetes.io/serviceaccount";
const S3_SINGLE_PUT_LIMIT = 5 * 1024 ** 3;

/** Logs one progress line. */
function log(msg) {
	console.log(`▸ ${msg}`);
}

/** Runs a command, throwing with its stderr when it fails. */
function run(cmd, args) {
	const r = spawnSync(cmd, args, { stdio: ["ignore", "inherit", "pipe"] });
	if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${String(r.stderr || r.error || "").trim()}`);
}

/** Resolves after ms milliseconds. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The hex SHA-256 of a file, streamed. */
function sha256File(file) {
	return new Promise((resolve, reject) => {
		const h = createHash("sha256");
		fs.createReadStream(file)
			.on("data", (d) => h.update(d))
			.on("end", () => resolve(h.digest("hex")))
			.on("error", reject);
	});
}

/** One HTTP(S) request; resolves to {status, body}. A string or Buffer body, or a file to stream. */
function request(url, { method = "GET", headers = {}, body, file, ca } = {}) {
	return new Promise((resolve, reject) => {
		const u = new URL(url);
		const mod = u.protocol === "https:" ? https : http;
		const req = mod.request(u, { method, headers, ca }, (res) => {
			const chunks = [];
			res.on("data", (c) => chunks.push(c));
			res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
		});
		req.on("error", reject);
		req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`${method} ${u.host} timed out`)));
		if (file) fs.createReadStream(file).on("error", reject).pipe(req);
		else req.end(body);
	});
}

/** A Kubernetes API call with the pod's projected ServiceAccount token. */
async function api(method, apiPath, body, contentType = "application/json") {
	const host = env.KUBERNETES_SERVICE_HOST;
	const port = env.KUBERNETES_SERVICE_PORT || "443";
	const headers = { authorization: `Bearer ${fs.readFileSync(`${SA}/token`, "utf8").trim()}`, accept: "application/json" };
	let payload;
	if (body !== undefined) {
		payload = JSON.stringify(body);
		headers["content-type"] = contentType;
		headers["content-length"] = Buffer.byteLength(payload);
	}
	const res = await request(`https://${host.includes(":") ? `[${host}]` : host}:${port}${apiPath}`, {
		method,
		headers,
		body: payload,
		ca: fs.readFileSync(`${SA}/ca.crt`),
	});
	let json = null;
	try {
		json = JSON.parse(res.body);
	} catch {
		json = null;
	}
	return { status: res.status, json };
}

const NS = env.NAMESPACE;
const STS = env.STORE_STS;
const POD = `${STS}-0`;

/** Scales the object store's StatefulSet to n replicas. */
async function scaleStore(n) {
	const r = await api(
		"PATCH",
		`/apis/apps/v1/namespaces/${NS}/statefulsets/${STS}/scale`,
		{ spec: { replicas: n } },
		"application/merge-patch+json",
	);
	if (r.status !== 200) throw new Error(`scaling statefulset/${STS} to ${n} failed: HTTP ${r.status}`);
}

/** Waits until the store's pod is gone. */
async function waitStoreGone() {
	const until = Date.now() + TIMEOUT_MS;
	while (Date.now() < until) {
		const r = await api("GET", `/api/v1/namespaces/${NS}/pods/${POD}`);
		if (r.status === 404) return;
		await sleep(2000);
	}
	throw new Error(`pod/${POD} did not stop within ${TIMEOUT_MS / 1000}s`);
}

/**
 * Waits until the store serves again: its pod is Ready, its volume server has registered with the
 * master (no stored object can be read before that) and the S3 port answers, as the compose backup
 * waits for.
 */
async function waitStoreServing() {
	const until = Date.now() + TIMEOUT_MS;
	while (Date.now() < until) {
		const r = await api("GET", `/api/v1/namespaces/${NS}/pods/${POD}`);
		const ready = r.json?.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True");
		const ip = r.json?.status?.podIP;
		if (ready && ip) {
			const host = ip.includes(":") ? `[${ip}]` : ip;
			try {
				const dir = await request(`http://${host}:9333/dir/status`);
				const s3 = await request(`http://${host}:8333/`);
				if (dir.status === 200 && dir.body.includes('"Url"') && s3.status) return;
			} catch {
				// not serving yet
			}
		}
		await sleep(2000);
	}
	throw new Error(`the object store is not serving objects ${TIMEOUT_MS / 1000}s after it was scaled up again`);
}

/** Writes env from the mounted instance Secret, plus ALETHIA_VERSION; returns the Secret's keys. */
function writeEnv(version) {
	const dir = env.SECRET_DIR;
	const keys = fs
		.readdirSync(dir)
		.filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
		.sort();
	if (keys.length === 0) throw new Error("the instance Secret is empty");
	if (keys.includes("ALETHIA_VERSION")) throw new Error("the instance Secret holds ALETHIA_VERSION; the version is the chart's to set");
	const lines = keys.map((k) => {
		const v = fs.readFileSync(path.join(dir, k), "utf8");
		if (v.includes("\n")) throw new Error(`the instance Secret's ${k} holds a line break, which an env line cannot hold`);
		return `${k}=${v}\n`;
	});
	fs.writeFileSync(path.join(STAGE, "env"), `${lines.join("")}ALETHIA_VERSION=${version}\n`, { mode: 0o600 });
	return keys;
}

/** Percent-encodes one S3 key segment as Signature V4 requires (RFC 3986 unreserved kept). */
const s3Encode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** PUTs one file to S3 with an AWS Signature V4 header and an unsigned payload. */
async function s3Put(file, key) {
	const size = fs.statSync(file).size;
	if (size > S3_SINGLE_PUT_LIMIT) throw new Error(`${path.basename(file)} is larger than 5 GiB, the limit of one S3 PUT; use backup.target=pvc`);
	const base = new URL(env.S3_ENDPOINT);
	const objectPath = `${base.pathname.replace(/\/$/, "")}/${s3Encode(env.S3_BUCKET)}/${key.split("/").map(s3Encode).join("/")}`;
	const url = new URL(objectPath, base);
	const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
	const day = amzDate.slice(0, 8);
	const region = env.S3_REGION || "us-east-1";
	const headers = { host: url.host, "x-amz-content-sha256": "UNSIGNED-PAYLOAD", "x-amz-date": amzDate };
	if (env.AWS_SESSION_TOKEN) headers["x-amz-security-token"] = env.AWS_SESSION_TOKEN;
	const signed = Object.keys(headers).sort();
	const canonical = ["PUT", objectPath, "", signed.map((h) => `${h}:${headers[h]}\n`).join(""), signed.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
	const scope = `${day}/${region}/s3/aws4_request`;
	const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
	const hmac = (k, d) => createHmac("sha256", k).update(d).digest();
	const kSign = hmac(hmac(hmac(hmac(`AWS4${env.AWS_SECRET_ACCESS_KEY}`, day), region), "s3"), "aws4_request");
	headers.authorization = `AWS4-HMAC-SHA256 Credential=${env.AWS_ACCESS_KEY_ID}/${scope}, SignedHeaders=${signed.join(";")}, Signature=${hmac(kSign, toSign).toString("hex")}`;
	headers["content-length"] = size;
	const res = await request(url.toString(), { method: "PUT", headers, file });
	if (res.status !== 200) throw new Error(`S3 PUT ${key} failed: HTTP ${res.status} ${res.body.replace(/\s+/g, " ").slice(0, 200)}`);
}

/** Copies the archive and its .sha256 to the PVC target and prunes beyond KEEP. */
function toPvc(archive, name) {
	const dir = env.TARGET_DIR;
	for (const f of [`${name}.tar.sha256`, `${name}.tar`]) {
		const tmp = path.join(dir, `.partial-${f}`);
		fs.copyFileSync(path.join(path.dirname(archive), f), tmp);
		fs.renameSync(tmp, path.join(dir, f));
	}
	const keep = Number(env.KEEP || 0);
	if (keep > 0) {
		const all = fs
			.readdirSync(dir)
			.filter((f) => /^alethia-backup-.*\.tar$/.test(f))
			.sort();
		for (const old of all.slice(0, Math.max(0, all.length - keep))) {
			fs.rmSync(path.join(dir, old), { force: true });
			fs.rmSync(path.join(dir, `${old}.sha256`), { force: true });
			log(`Pruned ${old} (backup.keep=${keep})`);
		}
	}
}

/** The backup, start to finish. */
async function main() {
	const version = env.ALETHIA_VERSION;
	if (!/^[A-Za-z0-9._-]+$/.test(version || "")) throw new Error("ALETHIA_VERSION is not an image tag");
	for (const f of ["roles.sql", "postgres.dump"]) {
		if (!fs.existsSync(path.join(STAGE, f)) || fs.statSync(path.join(STAGE, f)).size === 0) throw new Error(`the dump step left no ${f}`);
	}
	log("Exporting the instance Secret…");
	const secretKeys = writeEnv(version);

	log("Copying the object store (scaled to zero for the copy)…");
	await scaleStore(0);
	let copyError = null;
	try {
		await waitStoreGone();
		run("tar", ["-C", env.STORE_DIR, "-czf", path.join(STAGE, "objects.tar.gz"), "."]);
	} catch (e) {
		copyError = e;
	}
	await scaleStore(1);
	if (copyError) throw copyError;
	await waitStoreServing();

	const stamp = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
	const name = `alethia-backup-${stamp}-${version}`;
	const files = ["env", "roles.sql", "postgres.dump", "objects.tar.gz"];
	const manifest = [
		"format 1",
		`created ${stamp}`,
		`alethia_version ${version}`,
		`commit ${env.ALETHIA_COMMIT || "unknown"}`,
		`project ${env.RELEASE}`,
		`db_user ${env.DB_USER}`,
		`db_name ${env.DB_NAME}`,
		"source helm",
		`namespace ${NS}`,
		`secret_keys ${secretKeys.join(" ")}`,
		`files ${files.join(" ")}`,
	];
	fs.writeFileSync(path.join(STAGE, "MANIFEST"), `${manifest.join("\n")}\n`);
	const sums = [];
	for (const f of ["MANIFEST", ...files]) sums.push(`${await sha256File(path.join(STAGE, f))}  ${f}\n`);
	fs.writeFileSync(path.join(STAGE, "SHA256SUMS"), sums.join(""));
	const archive = path.join(WORK, `${name}.tar`);
	run("tar", ["-C", STAGE, "-cf", archive, "MANIFEST", "SHA256SUMS", ...files]);
	fs.writeFileSync(`${archive}.sha256`, `${await sha256File(archive)}  ${name}.tar\n`);

	if (env.TARGET === "s3") {
		const prefix = env.S3_PREFIX || "";
		await s3Put(archive, `${prefix}${name}.tar`);
		await s3Put(`${archive}.sha256`, `${prefix}${name}.tar.sha256`);
		log(`Backup written: s3 ${env.S3_BUCKET}/${prefix}${name}.tar`);
	} else {
		toPvc(archive, name);
		log(`Backup written: ${env.TARGET_DIR}/${name}.tar`);
	}
	console.log("  Restore: copy the archive and its .sha256 out, then: sh deploy/helm/restore.sh -n NAMESPACE -r RELEASE <archive>.tar");
}

main().catch((e) => {
	console.error(`✗ ${e.message}`);
	process.exit(1);
});
