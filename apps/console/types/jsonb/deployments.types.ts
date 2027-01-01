// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Typed JSONB shapes for the deployment columns (lib/db/schema/deployments.ts, #10690). Re-exported from
// types/jsonb.types.ts; import them from "@/types/jsonb.types" like every other JSONB shape.
//
// Each is the stored copy of one delivery-contract value (packages/core/delivery/contract/types.go) as
// the contract's JSON spells it. What holds the field names equal is not a claim here: it is
// tests/lib/db/deployments-vocabulary.test.ts, which compares each shape's keys with a value the Go
// contract marshalled into packages/core/delivery/contract/testdata/vocabulary.json. (This file is
// not enrolled in the Go mirror lock, packages/core/jsonbmirror, and makes no claim that lock reads.)

/** contract.Image: one container image of a revision. Stored in `deployment_revisions.images`. */
export interface DeliveryImage {
	container: string;
	repository: string;
	tag?: string;
	/** "sha256:<64 hex>", absent when the engine cannot see the digest. */
	digest?: string;
}

/** contract.Condition: one engine-reported warning or error. Stored in `deployments.conditions`. */
export interface DeliveryCondition {
	severity: "warning" | "error";
	message: string;
	/** RFC 3339, as the contract marshals time.Time. */
	since: string;
}
