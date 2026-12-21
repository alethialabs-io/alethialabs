// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from "vitest";
import { WORKLOAD_SUBJECT } from "./broker";
import {
  connectorWorkloadSubject,
  isConnectorWorkloadSubject,
  isOrganizationScopedSubject,
} from "./subject";

const ORG_A = "0b9f3c3e-6a39-4f7e-9d43-1c2b8e5f7a10";
const ORG_B = "5d0c2f7a-1e4b-4c8d-a2f6-9b3e7c1d0e22";

describe("connectorWorkloadSubject", () => {
  it("names the organization in the subject", () => {
    expect(connectorWorkloadSubject(ORG_A)).toBe(
      `alethia:connector:org:${ORG_A}`,
    );
  });

  it("gives two organizations two different subjects", () => {
    expect(connectorWorkloadSubject(ORG_A)).not.toBe(
      connectorWorkloadSubject(ORG_B),
    );
  });

  it("is canonical: case and surrounding space do not make a second subject", () => {
    expect(connectorWorkloadSubject(` ${ORG_A.toUpperCase()} `)).toBe(
      `alethia:connector:org:${ORG_A}`,
    );
  });

  it.each(["", "   ", "not-a-uuid", `${ORG_A}x`, `org:${ORG_A}`, "*"])(
    "refuses %j rather than mint a subject",
    (id) => {
      expect(() => connectorWorkloadSubject(id)).toThrow(
        /valid organization id/,
      );
    },
  );
});

describe("subject shapes", () => {
  it("recognises a connector subject, and only a connector subject", () => {
    expect(isConnectorWorkloadSubject(connectorWorkloadSubject(ORG_A))).toBe(
      true,
    );
    expect(isConnectorWorkloadSubject(`alethia:audit-stream:org:${ORG_A}`)).toBe(
      false,
    );
  });

  it("treats every alethia:<purpose>:org:<uuid> subject as organization-scoped", () => {
    expect(isOrganizationScopedSubject(connectorWorkloadSubject(ORG_A))).toBe(
      true,
    );
    expect(
      isOrganizationScopedSubject(`alethia:audit-stream:org:${ORG_A}`),
    ).toBe(true);
  });

  it.each([
    WORKLOAD_SUBJECT,
    "",
    "alethia:connector:org:",
    "alethia:connector:org:*",
    `alethia:connector:org:${ORG_A}:extra`,
  ])("does not treat %j as organization-scoped", (subject) => {
    expect(isOrganizationScopedSubject(subject)).toBe(false);
  });
});
