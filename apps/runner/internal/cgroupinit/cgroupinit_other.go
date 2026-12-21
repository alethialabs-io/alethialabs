// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

//go:build !linux

// Package cgroupinit delegates a cgroup v2 subtree to the runner user; it exists on Linux only.
package cgroupinit

import "errors"

// Main refuses: cgroup delegation is a Linux runner container's start-up step.
func Main(_ []string) error {
	return errors.New("cgroup-init runs only on Linux, as the runner container's entrypoint")
}
