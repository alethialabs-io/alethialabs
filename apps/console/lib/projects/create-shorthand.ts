// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The create shorthand: a name, a region, an optional cloud account, and a template or finished scans
// (or neither, for a blank project). Turned into the design the Create project page builds for the
// same choices (`buildCreate`), so MCP's `create_project` and `alethia project create --template` /
// `--from-scan` make the same project the page makes. Each refusal names its argument, and each
// caller words its own fix.
//
// Pure apart from its two reads, which are injected: whether the caller may use a cloud account (and
// its cloud), and where the proposal of a set of scans stands (lib/proposals/server.ts, which applies
// who may use a scan, lib/proposals/scan-access.ts).

import { buildCreate } from "@/components/create-project/build-create";
import type { CloudProviderSlug } from "@/lib/cloud-providers";
import type { CreateTemplate } from "@/lib/projects/create-templates";
import { regionProblem } from "@/lib/projects/region-problem";


/** A shorthand create, as its caller read it. `fromScans` are job ids, as sent. */
export interface ShorthandInput {
	name: string;
	region: string;
	cloudAccount?: string;
	template?: CreateTemplate;
	fromScans?: readonly string[];
}

/** One refusal: the argument it is about, a code a script can branch on, and the sentence. */
export interface ShorthandProblem {
	field: "cloud_account" | "region" | "template" | "from_scans";
	code: "template_with_scans" | "cloud_account_unusable" | "cloud_account_required" | "region_unknown" | "scan_not_found" | "scan_running" | "scan_failed";
	message: string;
	fix: string;
}

/** The two reads the shorthand makes, as the caller. */
export interface ShorthandDeps {
	/** The cloud of the caller's usable cloud account `identityId`, or null when there is none. */
	cloudAccountProvider(identityId: string): Promise<CloudProviderSlug | null>;
	/** Where the proposal of scans `jobIds` stands; null when a scan is not one the caller may use. */
	scansProposal(
		jobIds: readonly string[],
	): Promise<{ state: "ready"; proposalId: string } | { state: "scanning" } | { state: "failed" } | null>;
}

/** The design a shorthand create makes, and the scans whose proposal is attached after it. */
export type ShorthandPlan =
	| {
			ok: true;
			design: ReturnType<typeof buildCreate>["input"];
			attach: { jobIds: readonly string[]; identityId: string | null; region: string } | null;
	  }
	| { ok: false; problem: ShorthandProblem };

/** A canonical UUID, as job and account ids are; anything else is answered as not found, never queried. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The scan ids of a request as a set: lower-cased, de-duplicated and sorted. Pure. */
export function scanSet(ids: readonly string[]): string[] {
	return [...new Set(ids.map((id) => id.toLowerCase()))].sort();
}

/** A refusal at `field`. */
function refused(field: ShorthandProblem["field"], code: ShorthandProblem["code"], message: string, fix: string): { ok: false; problem: ShorthandProblem } {
	return { ok: false, problem: { field, code, message, fix } };
}

/** Checks a shorthand create and builds its design, as the Create project page builds it. */
export async function planShorthandCreate(input: ShorthandInput, deps: ShorthandDeps): Promise<ShorthandPlan> {
	const { cloudAccount: account, region, template } = input;
	const scans = input.fromScans ? scanSet(input.fromScans) : undefined;
	if (template !== undefined && scans !== undefined) {
		return refused("template", "template_with_scans", "Start from a template or from scans, not both.", "Leave out the template or the scans.");
	}
	const accountUnusable = refused(
		"cloud_account",
		"cloud_account_unusable",
		"No usable cloud account with that id is visible to you.",
		"Pick one of your organization's connected cloud accounts.",
	);
	let provider: CloudProviderSlug | null = null;
	if (account !== undefined) {
		if (!UUID.test(account)) return accountUnusable;
		provider = await deps.cloudAccountProvider(account);
		if (provider === null) return accountUnusable;
	} else if (template !== undefined) {
		return refused(
			"cloud_account",
			"cloud_account_required",
			"A template needs a cloud account: its cluster is shaped for that account's cloud.",
			"Name one of your organization's connected cloud accounts.",
		);
	}
	// The create checks the region too (lib/projects/create.ts, the same function); here it is
	// answered at its own argument, before any scan is read.
	const unknownRegion = regionProblem(region, provider);
	if (unknownRegion) {
		return refused(
			"region",
			"region_unknown",
			unknownRegion.message,
			provider ? `Use one of: ${unknownRegion.valid.join(", ")}.` : "Use a region of the cloud you will connect.",
		);
	}
	if (scans !== undefined) {
		const notFound = refused(
			"from_scans",
			"scan_not_found",
			"A scan is not one you can use.",
			"Use scans you started, or scans of repositories the organization's GitHub App reads.",
		);
		if (!scans.every((id) => UUID.test(id))) return notFound;
		const proposal = await deps.scansProposal(scans);
		if (proposal === null) return notFound;
		if (proposal.state === "scanning") {
			return refused("from_scans", "scan_running", "A scan is still running.", "Wait for every scan to finish, then create again.");
		}
		if (proposal.state === "failed") {
			return refused("from_scans", "scan_failed", "The scans could not be turned into a proposal.", "Scan the repositories again, or create without them.");
		}
	}
	const plan = buildCreate({
		source: template ?? (scans !== undefined ? "import" : "blank"),
		name: input.name,
		provider: provider ?? "aws",
		identityId: account ?? "",
		region,
		repos: (scans ?? []).map((scanJobId) => ({ repoUrl: "", ref: "", scanJobId })),
		attemptId: "",
	});
	return {
		ok: true,
		design: plan.input,
		attach: plan.attach
			? { jobIds: plan.attach.scanJobIds, identityId: plan.attach.identityId, region: plan.attach.region }
			: null,
	};
}
