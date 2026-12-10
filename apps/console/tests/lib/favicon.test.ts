// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// alethialabs-io/web#104: `GET https://alethialabs.io/favicon.ico` answered 307 → /login, so a
// browser that asks for the conventional path (tabs, bookmarks, crawlers) got the sign-in HTML.
//
// The chain, each link asserted below:
//   1. `/favicon.ico` is not a marketing-zone path, so the edge router sends it to the CONSOLE.
//   2. The console's proxy skips it — no session is read, nothing redirects there.
//   3. With no `app/favicon.ico`, the path fell through to the `[org]` page, which sends an anonymous
//      visitor to /login. A static `app/favicon.ico` is a metadata route Next serves as
//      `image/x-icon`, ahead of any dynamic segment.
//
// WHAT THIS DOES NOT PROVE: that the deployed edge serves it — that is `curl -sI` against the host.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { MARKETING_PATHS } from "@/lib/marketing-zone";
import { config } from "@/proxy";

const CONSOLE = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ICO = readFileSync(join(CONSOLE, "app", "favicon.ico"));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** One ICONDIR entry: its declared edge and the PNG bytes it points at. */
interface IcoImage {
	edge: number;
	bytes: Buffer;
}

/** Reads the ICO directory (ICONDIR + ICONDIRENTRY[]) and returns each image it declares. */
function icoImages(ico: Buffer): IcoImage[] {
	const count = ico.readUInt16LE(4);
	return Array.from({ length: count }, (_, i) => {
		const entry = 6 + i * 16;
		const width = ico.readUInt8(entry) || 256;
		const size = ico.readUInt32LE(entry + 8);
		const offset = ico.readUInt32LE(entry + 12);
		return { edge: width, bytes: ico.subarray(offset, offset + size) };
	});
}

describe("/favicon.ico without a session", () => {
	it("is routed to the console, not the marketing zone", () => {
		expect(MARKETING_PATHS).not.toContain("/favicon.ico");
	});

	it("is skipped by the console proxy, so no session is consulted", () => {
		const matcher = new RegExp(`^${config.matcher[0]}$`);
		expect(matcher.test("/favicon.ico")).toBe(false);
	});

	it("is a real icon file in app/, which Next serves as image/x-icon", () => {
		// ICONDIR: reserved 0, type 1 (icon).
		expect(ICO.readUInt16LE(0)).toBe(0);
		expect(ICO.readUInt16LE(2)).toBe(1);
		const images = icoImages(ICO);
		expect(images.map((img) => img.edge).sort((a, b) => a - b)).toEqual([16, 32]);
		for (const img of images) {
			expect(img.bytes.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
			// IHDR width, big-endian at byte 16 of the PNG, must match what the directory declares.
			expect(img.bytes.readUInt32BE(16)).toBe(img.edge);
		}
	});
});
