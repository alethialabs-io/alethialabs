// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Whether a person's edit of a proposed change is a configuration the component can take
// (contract refusal `invalid_payload`). It is validated with the same per-component schema the
// project form uses, so an edit cannot hold what the canvas itself would refuse.

import type { z } from "zod";
import {
	bucketItemSchema,
	cacheItemSchema,
	clusterSchema,
	databaseItemSchema,
	dnsSchema,
	helmRegistryItemSchema,
	networkSchema,
	nosqlItemSchema,
	queueItemSchema,
	registryItemSchema,
	repositoriesSchema,
	secretItemSchema,
	serviceItemSchema,
	sourceRepoItemSchema,
	topicItemSchema,
} from "@/lib/validations/project-form.schema";
import type { ProposalChange } from "./contract";

/** The project form's schema for each component type a change can carry (`diffConfig`'s types). */
const COMPONENT_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
	network: networkSchema,
	cluster: clusterSchema,
	dns: dnsSchema,
	repositories: repositoriesSchema,
	database: databaseItemSchema,
	cache: cacheItemSchema,
	queue: queueItemSchema,
	topic: topicItemSchema,
	nosql: nosqlItemSchema,
	secret: secretItemSchema,
	bucket: bucketItemSchema,
	registry: registryItemSchema,
	helm_registry: helmRegistryItemSchema,
	service: serviceItemSchema,
	source_repo: sourceRepoItemSchema,
};

/**
 * Why `payload` cannot replace `change`'s payload, or null when it can. A named component must keep
 * its name: the name is part of the change's key, and a rename is a different component.
 */
export function editedPayloadProblem(change: ProposalChange, payload: Record<string, unknown>): string | null {
	const schema = Object.hasOwn(COMPONENT_SCHEMAS, change.component_type)
		? COMPONENT_SCHEMAS[change.component_type]
		: undefined;
	if (!schema) return `a ${change.component_type} change cannot be edited`;
	const parsed = schema.safeParse(payload);
	if (!parsed.success) return parsed.error.message;
	const proposedName = change.payload.name;
	if (typeof proposedName === "string" && payload.name !== proposedName) {
		return `the name must stay ${proposedName}`;
	}
	return null;
}
