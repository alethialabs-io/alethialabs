// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The S3 destination, keyless (editions identity spec §7.1, Q22): Alethia's own OIDC issuer mints a
// short-lived assertion, STS `AssumeRoleWithWebIdentity` exchanges it for temporary credentials of
// the customer's role, and the batch is written with one Signature Version 4 `PutObject`. No
// long-lived key is stored anywhere.
//
// Written against the wire protocol rather than the AWS SDK so the enterprise package carries no
// SDK dependency: `AssumeRoleWithWebIdentity` is an unsigned form POST, and a `PutObject` is one
// signed PUT.

import { createHash, createHmac } from "node:crypto";

/** The audience AWS STS expects of a web-identity token (`providerAudience("aws")`). */
export const AWS_TOKEN_AUDIENCE = "sts.amazonaws.com";

/**
 * The `sub` of the assertion an organization's audit stream presents. It names the organization, so
 * a role's trust policy that pins it can be assumed only by that organization's stream — never by
 * another organization that learned the role ARN.
 */
export function auditStreamSubject(orgId: string): string {
  return `alethia:audit-stream:org:${orgId}`;
}

/** Temporary credentials from STS. */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /** When they expire, in epoch milliseconds. */
  expiresAt: number;
}

/** A region of the standard (and GovCloud) AWS partitions: `eu-central-1`, `us-gov-west-1`. */
export const AWS_REGION = /^(?:us|eu|ap|ca|sa|me|af|il|mx)(?:-gov)?-[a-z]+-\d{1,2}$/;

/** An S3 bucket name (the general-purpose rules: 3–63 characters, lowercase, digits, dots, hyphens). */
export const S3_BUCKET = /^(?=.{3,63}$)[a-z0-9][a-z0-9.-]*[a-z0-9]$/;

/** An IAM role ARN. */
export const IAM_ROLE_ARN = /^arn:aws(?:-us-gov)?:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;

/** What an STS exchange came to. */
export type AssumeRoleResult =
  | { ok: true; credentials: AwsCredentials }
  /** `rejected`: the role, its trust policy or the token was refused; it stays refused until fixed. */
  | { ok: false; rejected: boolean; error: string };

/** A minimal HTTP client: the status and the body text. */
export type TextFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ status: number; text: string }>;

/** The text of the first `<tag>…</tag>` in an XML document, or null. */
function xmlText(xml: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return match?.[1] ?? null;
}

/** STS error codes that mean the request will keep being refused until someone changes something. */
const REJECTED_CODES = new Set([
  "AccessDenied",
  "InvalidIdentityToken",
  "IDPRejectedClaim",
  "ExpiredToken",
  "ExpiredTokenException",
  "MalformedPolicyDocument",
  "ValidationError",
  "InvalidParameterValue",
  "RegionDisabledException",
]);

/**
 * Exchanges a web-identity `token` for temporary credentials of `roleArn` through the regional STS
 * endpoint of `region`. A refusal by STS (a role that does not trust the issuer or the subject, a
 * missing role) is `rejected`; a network failure, throttling or a 5xx is not.
 */
export async function assumeRoleWithWebIdentity(
  fetchText: TextFetch,
  input: { region: string; roleArn: string; token: string; sessionName: string; now: number },
): Promise<AssumeRoleResult> {
  if (!AWS_REGION.test(input.region)) return { ok: false, rejected: true, error: "the region is not an AWS region" };
  const body = new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: input.roleArn,
    RoleSessionName: input.sessionName,
    WebIdentityToken: input.token,
    DurationSeconds: "900",
  }).toString();
  let response: { status: number; text: string };
  try {
    response = await fetchText(`https://sts.${input.region}.amazonaws.com/`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/xml" },
      body,
    });
  } catch (err) {
    return { ok: false, rejected: false, error: `AWS STS could not be reached: ${errorMessage(err)}` };
  }
  if (response.status >= 200 && response.status < 300) {
    const accessKeyId = xmlText(response.text, "AccessKeyId");
    const secretAccessKey = xmlText(response.text, "SecretAccessKey");
    const sessionToken = xmlText(response.text, "SessionToken");
    const expiration = xmlText(response.text, "Expiration");
    if (!accessKeyId || !secretAccessKey || !sessionToken) {
      return { ok: false, rejected: false, error: "AWS STS answered without credentials" };
    }
    const parsed = expiration ? Date.parse(expiration) : Number.NaN;
    const expiresAt = Number.isFinite(parsed) ? parsed : input.now + 15 * 60_000;
    return { ok: true, credentials: { accessKeyId, secretAccessKey, sessionToken, expiresAt } };
  }
  const code = xmlText(response.text, "Code") ?? `HTTP ${response.status}`;
  const rejected = REJECTED_CODES.has(code) || response.status === 403;
  return { ok: false, rejected, error: `AWS STS refused the role (${code})` };
}

/** The message of an unknown error. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Lowercase hex SHA-256. */
export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** HMAC-SHA256 as raw bytes. */
function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/** RFC 3986 encoding as SigV4 wants it: every byte but the unreserved set is %XX, uppercase. */
function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** A path encoded segment by segment, keeping the `/` separators (S3 does not double-encode). */
export function encodeS3Path(path: string): string {
  return path.split("/").map(uriEncode).join("/");
}

/** `20130524T000000Z` and `20130524` for an instant. */
function amzDates(now: number): { amzDate: string; day: string } {
  const amzDate = new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return { amzDate, day: amzDate.slice(0, 8) };
}

/** One request to sign. `path` is already encoded; `headers` must include `host`. */
export interface SigV4Request {
  method: string;
  path: string;
  /** The canonical query string (already sorted and encoded); empty for none. */
  query: string;
  headers: Record<string, string>;
  payloadHash: string;
  region: string;
  service: string;
  credentials: Pick<AwsCredentials, "accessKeyId" | "secretAccessKey">;
  now: number;
}

/**
 * The `Authorization` header of a Signature Version 4 request, and the `x-amz-date` it signed. The
 * caller sends exactly the headers it passed plus `x-amz-date`.
 */
export function signV4(req: SigV4Request): { authorization: string; amzDate: string } {
  const { amzDate, day } = amzDates(req.now);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) headers[name.toLowerCase()] = value.trim();
  headers["x-amz-date"] = amzDate;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [req.method, req.path, req.query, canonicalHeaders, signedHeaders, req.payloadHash].join("\n");
  const scope = `${day}/${req.region}/${req.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${req.credentials.secretAccessKey}`, day);
  const kRegion = hmac(kDate, req.region);
  const kService = hmac(kRegion, req.service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${req.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    amzDate,
  };
}

/** The URL and signed headers of an S3 `PutObject`. */
export function signedPutObject(input: {
  bucket: string;
  region: string;
  key: string;
  body: string;
  contentType: string;
  credentials: AwsCredentials;
  now: number;
}): { url: string; headers: Record<string, string> } {
  // A bucket with a dot cannot be addressed virtual-host style over TLS (the wildcard certificate
  // covers one label), so it is addressed path style.
  const pathStyle = input.bucket.includes(".");
  const host = pathStyle ? `s3.${input.region}.amazonaws.com` : `${input.bucket}.s3.${input.region}.amazonaws.com`;
  const path = encodeS3Path(pathStyle ? `/${input.bucket}/${input.key}` : `/${input.key}`);
  const payloadHash = sha256Hex(input.body);
  const headers: Record<string, string> = {
    host,
    "content-type": input.contentType,
    "x-amz-content-sha256": payloadHash,
    "x-amz-security-token": input.credentials.sessionToken,
  };
  const { authorization, amzDate } = signV4({
    method: "PUT",
    path,
    query: "",
    headers,
    payloadHash,
    region: input.region,
    service: "s3",
    credentials: input.credentials,
    now: input.now,
  });
  const sent: Record<string, string> = { ...headers, "x-amz-date": amzDate, authorization };
  // `host` is set by the HTTP client from the URL; it is signed but not sent by hand.
  delete sent.host;
  return { url: `https://${host}${path}`, headers: sent };
}
