// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Upload an attachment to a support case. The authorize gate (authorizeUserId + org
// match) is the wall; the writes then run on the service DB (route context, no RLS).

import { formatBytes } from "@repo/format";
import { NextResponse } from "next/server";
import {
	ATTACHMENT_HINT,
	MAX_ATTACHMENT_BYTES,
	resolveAttachmentType,
} from "@/components/support/attachment-policy";
import { getOwner } from "@/lib/auth/owner";
import { getActiveScope } from "@/lib/auth/scope";
import { apiSignInPolicyRefusal, requestSignInPolicyDecision } from "@/lib/auth/step-up";
import { authorizeUserId } from "@/lib/authz/guard";
import { SUPPORT_ATTACHMENTS_BUCKET } from "@/lib/config/storage";
import { getServiceDb } from "@/lib/db";
import { supportCaseAttachments, supportCases } from "@/lib/db/schema";
import { storage } from "@/lib/storage";
import { eq } from "drizzle-orm";
import { log } from "@/lib/observability/log";

/** Collapses a filename to a path-safe storage segment. */
function safeName(name: string): string {
	return name.replace(/[^\w.-]+/g, "_").slice(0, 200) || "file";
}

export async function POST(
	req: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const owner = await getOwner();
	if (!owner) return new Response("Unauthorized", { status: 401 });

	const { id: caseId } = await params;

	const forbid = await authorizeUserId(owner, "reply", {
		type: "support_case",
		id: caseId,
	});
	if (forbid) return forbid;

	const actor = await getActiveScope(owner);
	const db = getServiceDb();

	const [caseRow] = await db
		.select({ id: supportCases.id, org_id: supportCases.org_id })
		.from(supportCases)
		.where(eq(supportCases.id, caseId))
		.limit(1);
	if (!caseRow || caseRow.org_id !== actor.orgId) {
		return NextResponse.json({ error: "Case not found" }, { status: 404 });
	}
	// The org's sign-in policy, for the request's session (lib/auth/step-up.ts), before anything is stored.
	const policy = await requestSignInPolicyDecision(req, owner, caseRow.org_id);
	if (policy.kind !== "ok") return apiSignInPolicyRefusal(policy, caseRow.org_id);

	const form = await req.formData();
	const file = form.get("file");
	if (!(file instanceof File)) {
		return NextResponse.json(
			{ error: "Missing 'file' field" },
			{ status: 400 },
		);
	}

	if (file.size <= 0) {
		return NextResponse.json({ error: "Empty file" }, { status: 400 });
	}
	if (file.size > MAX_ATTACHMENT_BYTES) {
		return NextResponse.json(
			{ error: `File too large (max ${formatBytes(MAX_ATTACHMENT_BYTES)})` },
			{ status: 413 },
		);
	}

	// The picker's own allowlist (`attachment-policy.ts`): the browser's type, or the extension
	// when the browser reported none. What is stored is the resolved type, never an unlisted one.
	const contentType = resolveAttachmentType(file.name, file.type);
	if (contentType === null) {
		return NextResponse.json(
			{ error: `This file type can't be attached. ${ATTACHMENT_HINT}` },
			{ status: 415 },
		);
	}

	const messageIdRaw = form.get("messageId");
	const messageId =
		typeof messageIdRaw === "string" && messageIdRaw.length > 0
			? messageIdRaw
			: null;

	const attachmentId = crypto.randomUUID();
	const fileName = file.name || "file";
	const storageKey = `support/${caseRow.org_id}/${caseId}/${attachmentId}/${safeName(fileName)}`;

	try {
		await storage.put(
			SUPPORT_ATTACHMENTS_BUCKET,
			storageKey,
			new Uint8Array(await file.arrayBuffer()),
			contentType,
		);
	} catch (uploadErr: unknown) {
		// The storage error is logged, not returned: the person is told what to do instead.
		log.error("Support attachment upload error", { err: uploadErr });
		return NextResponse.json(
			{ error: "The file couldn't be stored. Try again in a moment." },
			{ status: 500 },
		);
	}

	await db.insert(supportCaseAttachments).values({
		id: attachmentId,
		case_id: caseId,
		message_id: messageId,
		uploaded_by: owner,
		file_name: fileName,
		content_type: contentType,
		size_bytes: file.size,
		storage_key: storageKey,
	});

	return NextResponse.json(
		{
			id: attachmentId,
			file_name: fileName,
			size_bytes: file.size,
			content_type: contentType,
		},
		{ status: 201 },
	);
}
