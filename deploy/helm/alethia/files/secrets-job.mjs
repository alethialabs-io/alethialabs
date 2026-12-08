// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The chart's `secrets` Job (templates/secrets-job.yaml; editions spec H9 §1.3 D1). It does in the
// cluster what deploy/install.sh does on a VM with fill_required_secrets: every `required` entry of
// deploy/selfhost/secrets.manifest that is missing or empty in the instance Secret gets a freshly
// generated value. A key that holds a value is never rewritten. The Secret is created when it is
// absent.
//
// Why Node and not deploy/selfhost/secrets.sh: the Job runs in the console-migrate image, which has
// the manifest (at the image's own version) and Node, but no `openssl` binary, and every manifest
// generator is an openssl command. Each generator id is therefore implemented here with node:crypto,
// producing the same shape as the openssl command. deploy/helm/check.sh holds the two equal: it runs
// each manifest generator and the matching function below, and compares the shapes. An id the
// manifest uses and this file does not implement fails the Job before anything is written.
//
// It prints secret NAMES only, never a value.
//
// Modes:
//   node secrets-job.mjs                 run the Job (in a pod; reads the ServiceAccount token)
//   node secrets-job.mjs --generate ID   print one value made by generator ID
//   node secrets-job.mjs --shape ID      read a value on stdin, print its shape (check.sh)
//   node secrets-job.mjs --generators    print the generator ids this file implements
//
// Env (Job mode): SECRET_NAME, POD_NAMESPACE, SECRET_LABELS (JSON object), and optionally
// SECRETS_MANIFEST (default /app/deploy/selfhost/secrets.manifest, its path in the image).

import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";

/** Generators by manifest id. Each returns one value with the shape the openssl command prints. */
const GENERATORS = {
	hex16: () => randomBytes(16).toString("hex"),
	hex24: () => randomBytes(24).toString("hex"),
	hex32: () => randomBytes(32).toString("hex"),
	"base64-32": () => randomBytes(32).toString("base64"),
	// `openssl genpkey … | openssl base64 -A`: the PKCS#8 PEM, base64-encoded on one line.
	"rsa-2048-pem": () =>
		Buffer.from(
			generateKeyPairSync("rsa", {
				modulusLength: 2048,
				privateKeyEncoding: { type: "pkcs8", format: "pem" },
				publicKeyEncoding: { type: "spki", format: "pem" },
			}).privateKey,
		).toString("base64"),
	"ec-p256-pem": () =>
		Buffer.from(
			generateKeyPairSync("ec", {
				namedCurve: "P-256",
				privateKeyEncoding: { type: "pkcs8", format: "pem" },
				publicKeyEncoding: { type: "spki", format: "pem" },
			}).privateKey,
		).toString("base64"),
	// The 32-byte seed (last 32 bytes of the PKCS#8 DER) followed by the 32-byte public key (last 32
	// bytes of the SPKI DER), base64 on one line, exactly as the manifest's openssl pipeline builds it.
	"ed25519-raw": () => {
		const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
			privateKeyEncoding: { type: "pkcs8", format: "der" },
			publicKeyEncoding: { type: "spki", format: "der" },
		});
		return Buffer.concat([privateKey.subarray(-32), publicKey.subarray(-32)]).toString("base64");
	},
};

/** The PKCS#8 DER prefix of an Ed25519 private key; the 32-byte seed follows it. */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** shape(id, value) — a description of VALUE's form that two correct generators share and a wrong one does not. */
function shape(id, value) {
	const v = value.trim();
	if (/^hex\d+$/.test(id)) return /^[0-9a-f]+$/.test(v) ? `hex:${v.length / 2}` : "hex:invalid";
	const raw = Buffer.from(v, "base64");
	if (raw.toString("base64") !== v) return `${id}:not-canonical-base64`;
	if (id.startsWith("base64-")) return `base64:${raw.length}`;
	if (id.endsWith("-pem")) {
		const pem = raw.toString("utf8");
		const header = pem.split("\n")[0];
		const key = createPrivateKey(pem);
		const d = key.asymmetricKeyDetails ?? {};
		return `pem:${header}:${key.asymmetricKeyType}:${d.modulusLength ?? d.namedCurve ?? "?"}:${pem.endsWith("\n") ? "nl" : "no-nl"}`;
	}
	if (id === "ed25519-raw") {
		if (raw.length !== 64) return `ed25519-raw:${raw.length}-bytes`;
		const key = createPrivateKey({
			key: Buffer.concat([ED25519_PKCS8_PREFIX, raw.subarray(0, 32)]),
			format: "der",
			type: "pkcs8",
		});
		const pub = createPublicKey(key).export({ type: "spki", format: "der" }).subarray(-32);
		return pub.equals(raw.subarray(32)) ? "ed25519-raw:seed+pub" : "ed25519-raw:pub-mismatch";
	}
	return `${id}:unknown`;
}

/** requiredSecrets(manifestText) — [{ name, generator }] for every `required` secret, read as secrets.sh reads it. */
function requiredSecrets(text) {
	return text
		.split("\n")
		.filter((l) => !/^\s*#/.test(l))
		.map((l) => l.trim().split(/\s+/))
		.filter((f) => f[0] === "secret" && f[3] === "required")
		.map((f) => ({ name: f[1], generator: f[2] }));
}

// The ServiceAccount mount; SA_DIR overrides it only so the Job can be exercised outside a pod.
const SA = process.env.SA_DIR || "/var/run/secrets/kubernetes.io/serviceaccount";

/** api(method, path, body, contentType) — one call to the Kubernetes API as the pod's ServiceAccount. */
function api(method, path, body, contentType = "application/json") {
	const token = readFileSync(`${SA}/token`, "utf8").trim();
	const payload = body === undefined ? undefined : JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = request(
			{
				host: process.env.KUBERNETES_SERVICE_HOST,
				port: process.env.KUBERNETES_SERVICE_PORT || 443,
				method,
				path,
				ca: readFileSync(`${SA}/ca.crt`),
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "application/json",
					...(payload === undefined ? {} : { "Content-Type": contentType, "Content-Length": Buffer.byteLength(payload) }),
				},
				timeout: 30_000,
			},
			(res) => {
				let data = "";
				res.setEncoding("utf8");
				res.on("data", (c) => {
					data += c;
				});
				res.on("end", () => {
					let json = null;
					try {
						json = data ? JSON.parse(data) : null;
					} catch {
						json = null;
					}
					resolve({ status: res.statusCode ?? 0, json });
				});
			},
		);
		req.on("timeout", () => req.destroy(new Error(`${method} ${path}: timed out`)));
		req.on("error", reject);
		if (payload !== undefined) req.write(payload);
		req.end();
	});
}

/** fail(message) — print MESSAGE (never a value) and exit non-zero. */
function fail(message) {
	console.error(`secrets: ${message}`);
	process.exit(1);
}

/** describe(res) — the API's status reason, without the request body. */
function describe(res) {
	return `HTTP ${res.status}${res.json?.reason ? ` ${res.json.reason}` : ""}${res.json?.message ? `: ${res.json.message}` : ""}`;
}

/** runJob() — create the instance Secret, or add the required keys it lacks; never rewrite a key that holds a value. */
async function runJob() {
	const manifest = process.env.SECRETS_MANIFEST || "/app/deploy/selfhost/secrets.manifest";
	const name = process.env.SECRET_NAME || fail("SECRET_NAME is not set");
	const ns = process.env.POD_NAMESPACE || readFileSync(`${SA}/namespace`, "utf8").trim();
	const labels = JSON.parse(process.env.SECRET_LABELS || "{}");
	let text;
	try {
		text = readFileSync(manifest, "utf8");
	} catch (e) {
		fail(`cannot read the secrets manifest at ${manifest}: ${e.message}`);
	}
	const wanted = requiredSecrets(text);
	if (wanted.length === 0) fail(`${manifest} lists no required secret`);
	const unknown = [...new Set(wanted.map((w) => w.generator).filter((g) => !Object.hasOwn(GENERATORS, g)))];
	if (unknown.length) fail(`the manifest uses generators this Job does not implement: ${unknown.join(" ")}`);

	const path = `/api/v1/namespaces/${encodeURIComponent(ns)}/secrets/${encodeURIComponent(name)}`;
	// A concurrent writer (another revision's Job, an operator) makes a write conflict; read again and retry.
	for (let attempt = 1; attempt <= 5; attempt++) {
		const got = await api("GET", path);
		if (got.status === 404) {
			const data = Object.fromEntries(wanted.map((w) => [w.name, Buffer.from(GENERATORS[w.generator]()).toString("base64")]));
			const created = await api("POST", `/api/v1/namespaces/${encodeURIComponent(ns)}/secrets`, {
				apiVersion: "v1",
				kind: "Secret",
				type: "Opaque",
				metadata: {
					name,
					labels,
					annotations: {
						"alethia.io/managed-by": "the chart's secrets Job; never by Helm",
						"alethia.io/note":
							"helm uninstall leaves this Secret in place. It holds ALETHIA_CRED_ENCRYPTION_KEY: deleting it makes every stored credential unreadable.",
					},
				},
				data,
			});
			if (created.status === 201) {
				console.log(`secrets: created Secret ${name} with ${wanted.length} generated keys: ${wanted.map((w) => w.name).join(" ")}`);
				return;
			}
			if (created.status === 409) continue;
			fail(`could not create Secret ${name}: ${describe(created)}`);
		}
		if (got.status !== 200) fail(`could not read Secret ${name}: ${describe(got)}`);
		const have = got.json?.data ?? {};
		const missing = wanted.filter((w) => !have[w.name]);
		if (missing.length === 0) {
			console.log(`secrets: Secret ${name} already holds every required key; nothing written`);
			return;
		}
		// A merge patch adds only the missing keys. resourceVersion makes it conditional: if the Secret
		// changed since the read, the API answers 409 and nothing is written.
		const patched = await api(
			"PATCH",
			path,
			{
				metadata: { resourceVersion: got.json.metadata.resourceVersion },
				data: Object.fromEntries(missing.map((w) => [w.name, Buffer.from(GENERATORS[w.generator]()).toString("base64")])),
			},
			"application/merge-patch+json",
		);
		if (patched.status === 200) {
			console.log(`secrets: added ${missing.length} missing keys to Secret ${name}: ${missing.map((w) => w.name).join(" ")}`);
			return;
		}
		if (patched.status === 409) continue;
		fail(`could not update Secret ${name}: ${describe(patched)}`);
	}
	fail(`Secret ${name} kept changing under the Job; gave up after 5 attempts`);
}

/** readStdin() — all of stdin as a string. */
async function readStdin() {
	let s = "";
	for await (const c of process.stdin) s += c;
	return s;
}

const [mode, id] = process.argv.slice(2);
if (mode === "--generators") {
	console.log(Object.keys(GENERATORS).join("\n"));
} else if (mode === "--generate") {
	if (!Object.hasOwn(GENERATORS, id)) fail(`unknown generator ${id}`);
	console.log(GENERATORS[id]());
} else if (mode === "--shape") {
	const value = await readStdin();
	let s;
	try {
		s = shape(id, value);
	} catch (e) {
		s = `${id}:unparseable:${e.code ?? e.message}`;
	}
	console.log(s);
} else if (mode === undefined) {
	await runJob();
} else {
	fail(`unknown mode ${mode}`);
}
