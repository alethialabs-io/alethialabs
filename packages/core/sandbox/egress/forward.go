// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package egress

import (
	"context"
	"net"
	"os"
	"time"
)

// LoopbackProxyAddr is where a job container's stage listens for its tools' proxy traffic: the only
// interface a `--network none` container has.
const LoopbackProxyAddr = "127.0.0.1:3128"

// Forward listens on listenAddr and carries every connection to the Unix socket at socketPath,
// byte for byte, until ctx is done. It is the stage's half of the per-job proxy: the job's tools
// speak HTTP proxy to 127.0.0.1:3128, and the runner's Server answers on the socket.
func Forward(ctx context.Context, listenAddr, socketPath string) (net.Listener, error) {
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return nil, err
	}
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				d := net.Dialer{Timeout: 10 * time.Second}
				up, err := d.DialContext(ctx, "unix", socketPath)
				if err != nil {
					_ = c.Close()
					return
				}
				pipe(c, up)
			}(c)
		}
	}()
	return ln, nil
}

// ProxiedEnv is set to "1" by a stage whose only network is the runner's per-job egress proxy.
// Code that guards its own outbound connections reads it through Proxied to let the proxy, which
// resolves names and admits only what the job's policy allows, make the decision.
const ProxiedEnv = "ALETHIA_STAGE_EGRESS_PROXIED"

// Proxied reports whether this process is such a stage: the setting, inside a re-executed stage
// (ALETHIA_RUNNER_EXEC_STAGE=1). Set on a runner process it changes nothing.
func Proxied() bool {
	return os.Getenv(ProxiedEnv) == "1" && os.Getenv("ALETHIA_RUNNER_EXEC_STAGE") == "1"
}

// IsProxyDial reports whether address is the stage's own egress proxy: the one destination a
// proxied stage connects to directly, and one every dial guard must let through.
func IsProxyDial(address string) bool {
	return Proxied() && address == LoopbackProxyAddr
}

// ServeTCP accepts on ln and carries every connection byte for byte to target, until ln is closed.
// It is the runner's half of the console forward (Policy.ConsoleLoopback): one fixed destination,
// chosen by the runner, never by the job.
func ServeTCP(ln net.Listener, target string) {
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		go func(c net.Conn) {
			up, err := net.DialTimeout("tcp", target, 10*time.Second)
			if err != nil {
				_ = c.Close()
				return
			}
			pipe(c, up)
		}(c)
	}
}
