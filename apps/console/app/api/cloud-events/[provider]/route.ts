// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The cloud event ingestion endpoint, retired until it has per-connection credentials.
//
// A forwarder in the customer's cloud was meant to POST normalized asset-change events here between
// inventory sweeps. That forwarder never shipped in any setup flow, and the endpoint had no way to bind
// a request to exactly one connection. It is retired rather than left half-finished: every provider
// answers 410 Gone, and no request body is read. The hourly inventory sweep keeps the inventory fresh
// in the meantime. The forwarder templates live, unsupported, under `infra/connector/<cloud>/events/`.
//
// Bringing it back is a design decision, not a flag: the next version must authenticate each forwarder
// as one connection (its own credential, or the cloud's workload identity) and check the provider and
// account against that connection.

import { NextResponse } from "next/server";

/** The one answer this endpoint gives, for every provider and every request. */
function gone(): NextResponse {
	return NextResponse.json(
		{ error: "cloud event ingestion is not available; the inventory is refreshed by the hourly sweep" },
		{ status: 410 },
	);
}

/** POST: retired; answers 410 without reading the request. */
export async function POST(): Promise<NextResponse> {
	return gone();
}
