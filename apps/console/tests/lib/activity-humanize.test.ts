// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Unit tests for the Activity humanizer: that a raw row becomes the right bold-able segments
// ({actor, lead, target, denied, detail}) across allowed/denied actions, member lifecycle,
// resource-name resolution, and the actor fallback chain.

import { describe, expect, it } from "vitest";
import type { ActivityRow } from "@/app/server/actions/activity";
import {
	type ActivityContext,
	describeEvent,
} from "@/components/settings/activity/humanize-event";
import { SYSTEM_ACTOR_ID } from "@/lib/authz/system-actor";
import type { ReleaseActivityDetails } from "@/types/jsonb.types";

/** A context that resolves a single known project, nothing else. */
const ctx: ActivityContext = {
	resolveName: (type, id) =>
		type === "project" && id === "project-1" ? "my-api" : null,
};

/** Builds an ActivityRow with sensible allowed-action defaults. */
function row(over: Partial<ActivityRow> = {}): ActivityRow {
	return {
		id: "1",
		actorId: "u-1",
		actorName: "Boris Petrov",
		actorEmail: "boris@x.io",
		actorImage: null,
		actorUsername: null,
		action: "create",
		resourceType: "project",
		resourceId: "project-1",
		resourceName: null,
		decision: true,
		reason: null,
		ts: "2026-06-20T10:00:00.000Z",
		...over,
	};
}

describe("describeEvent — allowed actions", () => {
	it("splits a resource action into verb lead + bold target", () => {
		const e = describeEvent(row(), ctx);
		expect(e).toMatchObject({ lead: "created", target: "project my-api", denied: false });
	});

	it("falls back to an indefinite noun when the resource name is unknown", () => {
		const e = describeEvent(row({ resourceId: "unknown" }), ctx);
		expect(e.target).toBe("a project");
	});

	it("maps alert management to 'updated' + 'alert settings'", () => {
		const e = describeEvent(
			row({ action: "manage_alerts", resourceType: "alert", resourceId: null }),
			ctx,
		);
		expect(e).toMatchObject({ lead: "updated", target: "alert settings", denied: false });
	});

	it("describes member lifecycle without a duplicate noun", () => {
		const join = describeEvent(
			row({ action: "join", resourceType: "member", resourceId: "u-1" }),
			ctx,
		);
		expect(join).toMatchObject({ lead: "joined", target: "the organization" });

		const roleChange = describeEvent(
			row({ action: "role_change", resourceType: "member" }),
			ctx,
		);
		expect(roleChange).toMatchObject({ lead: "had their role changed", target: null });
	});
});

describe("describeEvent — recorded resource names (#6735)", () => {
	it("names a DELETED project from the name recorded with the event", () => {
		// The live lookup cannot see the project any more — it resolves nothing for this id.
		const e = describeEvent(
			row({ action: "destroy", resourceId: "project-gone", resourceName: "qa-proj" }),
			ctx,
		);
		expect(e).toMatchObject({ lead: "deleted", target: "project qa-proj" });
	});

	it("prefers the recorded name over the live one (the name it had when it happened)", () => {
		const e = describeEvent(row({ action: "edit", resourceName: "old-name" }), ctx);
		expect(e.target).toBe("project old-name");
	});

	it("falls back to the live lookup for a row recorded before names were", () => {
		const e = describeEvent(row({ action: "edit", resourceName: null }), ctx);
		expect(e.target).toBe("project my-api");
	});

	it("says a card was added for a recorded card save (#6733)", () => {
		const e = describeEvent(
			row({ action: "add_payment_method", resourceType: "billing", resourceId: null }),
			ctx,
		);
		expect(e).toMatchObject({ lead: "added", target: "a payment method" });
	});
});

describe("describeEvent — denials", () => {
	it("renders 'was denied' + the attempted action, with the reason as detail", () => {
		const e = describeEvent(
			row({
				action: "export_activity",
				resourceType: "activity",
				resourceId: null,
				decision: false,
				reason: "Activity export requires the Enterprise plan",
			}),
			ctx,
		);
		expect(e).toMatchObject({
			denied: true,
			lead: "was denied",
			target: "an activity-log export",
			detail: "Activity export requires the Enterprise plan",
		});
	});
});

describe("describeEvent — actor fallback", () => {
	it("uses the name and surfaces the email on the detail line", () => {
		const e = describeEvent(row({ actorName: "Boris Petrov", actorEmail: "boris@x.io" }), ctx);
		expect(e.actor).toBe("Boris Petrov");
		expect(e.detail).toBe("boris@x.io");
	});

	it("falls back to username, then email local-part", () => {
		expect(
			describeEvent(row({ actorName: null, actorUsername: "ada", actorEmail: "ada@x.io" }), ctx)
				.actor,
		).toBe("ada");
		expect(
			describeEvent(row({ actorName: null, actorUsername: null, actorEmail: "borislav@tovr.eu" }), ctx)
				.actor,
		).toBe("borislav");
	});

	it("does not repeat the email as detail when it is already the label", () => {
		const e = describeEvent(
			row({ actorName: null, actorUsername: null, actorEmail: "borislav@tovr.eu" }),
			ctx,
		);
		// Label is the local-part "borislav"; the full email is still useful below it.
		expect(e.detail).toBe("borislav@tovr.eu");
	});
});

describe("describeEvent — a missing cluster (#6736)", () => {
	const evidence = "Drift scan at 2026-11-09T00:00:00.000Z found deleted: aws_eks_cluster.main";

	it("names Alethia as the actor of its own finding, and shows the evidence", () => {
		const e = describeEvent(
			row({
				actorId: SYSTEM_ACTOR_ID,
				actorName: null,
				actorEmail: null,
				action: "cluster_missing",
				resourceType: "environment",
				resourceId: "env-1",
				resourceName: "shop / production",
				reason: evidence,
			}),
			ctx,
		);
		expect(e).toEqual({
			actor: "Alethia",
			lead: "found the cluster deleted outside Alethia in",
			target: "environment shop / production",
			denied: false,
			detail: evidence,
			record: null,
		});
	});

	it("names the person who marked it destroyed, with the evidence they decided on", () => {
		const reason = `Recorded as destroyed without a cloud call. Evidence: ${evidence}`;
		const e = describeEvent(
			row({ action: "mark_destroyed", resourceType: "environment", resourceId: "env-1", resourceName: "shop / production", reason }),
			ctx,
		);
		expect([e.actor, e.lead, e.target, e.detail]).toEqual([
			"Boris Petrov",
			"marked as destroyed",
			"environment shop / production",
			reason,
		]);
	});
});

describe("describeEvent — a release (#6927)", () => {
	const SHA = "9c1e" + "0".repeat(56) + "a07b";
	const details: ReleaseActivityDetails = {
		kind: "release",
		reason: "Moving prod to our own Terraform pipeline.",
		resources: 47,
		cloud_identity_id: "ci-1",
		bundle_sha256: SHA,
		approval_id: null,
	};

	it("reads as the design's entry: who released which environment, and the record on the row", () => {
		const e = describeEvent(row({ action: "release", resourceName: "shop/prod", details }), ctx);
		expect(e).toMatchObject({ lead: "released environment", target: "shop/prod", denied: false });
		expect(e.record).toBe(
			"47 resources handed over · bundle sha256 9c1e…a07b · released by a person, no approval · reason: Moving prod to our own Terraform pipeline.",
		);
	});

	it("says when the release ran under an agent's approval", () => {
		const e = describeEvent(row({ action: "release", resourceName: "shop/prod", details: { ...details, resources: 1, approval_id: "a-1" } }), ctx);
		expect(e.record).toContain("1 resource handed over");
		expect(e.record).toContain("ran under an approval");
	});

	it("names the bundle download, which carries no record", () => {
		const e = describeEvent(row({ action: "download_handover", resourceName: "shop/prod" }), ctx);
		expect(e).toMatchObject({ lead: "downloaded the handover bundle of", target: "shop/prod", record: null });
	});

	it("a denied release shows its refusal, not a record", () => {
		const e = describeEvent(row({ action: "release", decision: false, reason: "no", details }), ctx);
		expect(e.denied).toBe(true);
		expect(e.record).toBeNull();
	});
});
