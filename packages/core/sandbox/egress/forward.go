// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package egress

import (
	"context"
	"net"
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
