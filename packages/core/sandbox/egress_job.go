// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package sandbox

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"

	"github.com/alethialabs-io/alethialabs/packages/core/sandbox/egress"
)

// EnvSandboxEgress selects the container backend's egress mode; EgressModePerJob is the per-job
// proxy (Container.EgressPerJob).
const (
	EnvSandboxEgress = "ALETHIA_SANDBOX_EGRESS"
	EgressModePerJob = "per-job"
)

// EnvEgressSocket names, to a stage, the Unix socket in its workdir on which the runner serves its
// egress proxy. The stage forwards 127.0.0.1:3128 to it (egress.Forward).
const EnvEgressSocket = "ALETHIA_STAGE_EGRESS_SOCKET"

// EnvConsoleSocket and EnvConsoleForward name, to a stage, the socket that carries its console
// connections and the loopback host:port it listens on for them (egress.Policy.ConsoleLoopback).
const (
	EnvConsoleSocket  = "ALETHIA_STAGE_CONSOLE_SOCKET"
	EnvConsoleForward = "ALETHIA_STAGE_CONSOLE_FORWARD"
)

// maxSocketPath is the longest Unix socket path Linux accepts (sun_path is 108 bytes, NUL included).
const maxSocketPath = 107

// perJobEgress reports whether spec's stage runs behind a per-job egress proxy.
func (c Container) perJobEgress(spec Spec) bool {
	return c.EgressPerJob && !spec.NoEgress
}

// serveJobEgress starts the job's egress proxy on a socket in its workdir. It fails closed: a
// per-job-egress stage without a policy does not run. It returns a stop function and the socket's
// path.
func serveJobEgress(spec Spec) (func(), string, error) {
	stop, socket, _, err := serveJobNetwork(spec)
	return stop, socket, err
}

// serveJobNetwork is serveJobEgress that also returns the env a stage needs for its console
// forward, when the policy has one.
func serveJobNetwork(spec Spec) (func(), string, []string, error) {
	stopEgress, socket, err := serveEgressSocket(spec)
	if err != nil {
		return nil, "", nil, err
	}
	target := spec.Egress.ConsoleLoopback
	if target == "" {
		return stopEgress, socket, nil, nil
	}
	consoleSocket := filepath.Join(spec.WorkDir, "console.sock")
	_ = os.Remove(consoleSocket)
	ln, err := net.Listen("unix", consoleSocket)
	if err != nil {
		stopEgress()
		return nil, "", nil, fmt.Errorf("listen on the console socket: %w", err)
	}
	go egress.ServeTCP(ln, target)
	stop := func() {
		_ = ln.Close()
		_ = os.Remove(consoleSocket)
		stopEgress()
	}
	return stop, socket, []string{EnvConsoleSocket + "=" + consoleSocket, EnvConsoleForward + "=" + target}, nil
}

// serveEgressSocket starts the job's egress proxy on a socket in its workdir.
func serveEgressSocket(spec Spec) (func(), string, error) {
	if spec.Egress == nil {
		return nil, "", errors.New("per-job egress is on but the stage carries no egress policy; refusing to run it")
	}
	socket := filepath.Join(spec.WorkDir, "egress.sock")
	if len(socket) > maxSocketPath {
		return nil, "", fmt.Errorf("the egress socket path is %d bytes, over the %d a Unix socket allows", len(socket), maxSocketPath)
	}
	_ = os.Remove(socket)
	ln, err := net.Listen("unix", socket)
	if err != nil {
		return nil, "", fmt.Errorf("listen on the egress socket: %w", err)
	}
	logTo := spec.Stderr
	if logTo == nil {
		logTo = io.Discard
	}
	srv := &egress.Server{Policy: *spec.Egress, Log: func(line string) { fmt.Fprintln(logTo, line) }}
	go func() { _ = srv.Serve(ln) }()
	return func() {
		_ = srv.Close()
		_ = os.Remove(socket)
	}, socket, nil
}
