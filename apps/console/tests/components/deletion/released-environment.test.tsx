// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// After a release (#6927, the "After release" artboard): the status line a released environment's
// row carries, and the handover bundle downloaded again from that row — through the same action the
// release dialog uses, saved as the file the server named.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ download: vi.fn(), toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("sonner", () => ({ toast: h.toast }));
vi.mock("@/app/server/actions/deletion", () => ({ downloadHandoverBundle: h.download }));

import { releasedLine, useHandoverDownload } from "@/components/deletion/released-environment";

const P = "11111111-1111-4111-8111-111111111111";
const E = "22222222-2222-4222-8222-222222222222";

/** Wraps a hook in a fresh query client. */
function wrapper({ children }: { children: ReactNode }) {
	return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

describe("releasedLine", () => {
	it("says when it was released and what that means", () => {
		expect(releasedLine("2026-12-04T10:44:00.000Z")).toBe("Released 4 Dec 2026 · Alethia no longer manages it");
	});

	it("says only what it means when the release was never stamped", () => {
		expect(releasedLine(null)).toBe("Alethia no longer manages it");
	});
});

describe("useHandoverDownload", () => {
	const clicked: string[] = [];
	beforeEach(() => {
		clicked.length = 0;
		h.download.mockReset();
		// jsdom has no object URLs; the bytes are not what is under test.
		Object.assign(URL, { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() });
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
			clicked.push(this.download);
		});
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("asks the download action for that environment and saves the file it names", async () => {
		h.download.mockResolvedValue({
			ok: true,
			data: { fileName: "shop-prod-handover.tar.gz", base64: btoa("bytes"), sha256: "0".repeat(64), resources: 47, sizeBytes: 5 },
		});
		const { result } = renderHook(() => useHandoverDownload(), { wrapper });
		act(() => result.current.download(P, E));
		await waitFor(() => expect(clicked).toEqual(["shop-prod-handover.tar.gz"]));
		expect(h.download).toHaveBeenCalledWith({ projectId: P, environmentId: E });
	});

	it("saves nothing when the action refuses, and says why", async () => {
		h.download.mockResolvedValue({
			ok: false,
			error: { kind: "forbidden", message: "Downloading the handover bundle needs the Release environments permission." },
		});
		const { result } = renderHook(() => useHandoverDownload(), { wrapper });
		act(() => result.current.download(P, E));
		await waitFor(() => expect(h.toast.error).toHaveBeenCalled());
		expect(clicked).toEqual([]);
	});
});
