// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Typed JSONB shapes for the event catalogue and actor columns. Empty: the beta seams change (#10663)
// created this file and re-exported it from types/jsonb.types.ts, so C-EVENTS declares its shapes here
// without editing that barrel. Import them from "@/types/jsonb.types" like every other JSONB shape.
//
// A shape that claims to mirror a Go struct belongs in types/jsonb.types.ts until this file is
// enrolled in the Go mirror lock (packages/core/jsonbmirror/jsonb_mirror_test.go): that test reads
// only the files it enrols, so a claim made here would be locked by nothing.

export {};
