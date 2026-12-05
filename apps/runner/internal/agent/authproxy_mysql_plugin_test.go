// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"encoding/binary"
	"net"
	"testing"
)

// mysqlFullServerGreeting is a complete HandshakeV10 as a real MySQL 8 server sends it, ending in
// the server's default authentication plugin.
func mysqlFullServerGreeting(caps uint32, plugin string) []byte {
	var b []byte
	b = append(b, 10)
	b = append(b, []byte("8.0.21-azure")...)
	b = append(b, 0)
	b = binary.LittleEndian.AppendUint32(b, 7)
	b = append(b, []byte("12345678")...) // auth-plugin-data-part-1
	b = append(b, 0)
	b = binary.LittleEndian.AppendUint16(b, uint16(caps&0xFFFF))
	b = append(b, mysqlDefaultCharset)
	b = binary.LittleEndian.AppendUint16(b, 2)
	b = binary.LittleEndian.AppendUint16(b, uint16(caps>>16))
	b = append(b, 21)                        // auth-plugin-data length
	b = append(b, make([]byte, 10)...)       // reserved
	b = append(b, []byte("abcdefghijkl")...) // auth-plugin-data-part-2 (12 bytes)
	b = append(b, 0)                         // …and its terminator
	b = append(b, []byte(plugin)...)
	b = append(b, 0)
	return b
}

// TestMySQLReadServerGreeting_AuthPlugin reads the server's default plugin off a full greeting, and
// reads none — without failing — off a greeting that stops before it.
func TestMySQLReadServerGreeting_AuthPlugin(t *testing.T) {
	caps := mysqlCapProtocol41 | mysqlCapSSL | mysqlCapSecureConn | mysqlCapPluginAuth
	cases := []struct {
		name    string
		payload []byte
		want    string
	}{
		{"full greeting", mysqlFullServerGreeting(caps, "mysql_native_password"), "mysql_native_password"},
		{"no final NUL", mysqlFullServerGreeting(caps, "caching_sha2_password")[:len(mysqlFullServerGreeting(caps, "caching_sha2_password"))-1], "caching_sha2_password"},
		{"truncated after the capabilities", mysqlServerHandshake(caps), ""},
		{"no CLIENT_PLUGIN_AUTH", mysqlFullServerGreeting(caps&^mysqlCapPluginAuth, "mysql_native_password"), ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, cli := net.Pipe()
			defer func() { _ = cli.Close() }()
			go func() {
				_ = mysqlWritePacket(srv, 0, tc.payload)
				_ = srv.Close()
			}()
			g, err := mysqlReadServerGreeting(cli)
			if err != nil {
				t.Fatalf("mysqlReadServerGreeting: %v", err)
			}
			if g.AuthPlugin != tc.want {
				t.Errorf("AuthPlugin = %q, want %q", g.AuthPlugin, tc.want)
			}
		})
	}
}

// TestMySQLInitialPluginFor_NeverClearPassword: the upstream handshake response must name a plugin
// other than mysql_clear_password, or a token account takes the empty response as its password and
// the server never asks for the token (run 47520371062, "using password: NO", #8799).
func TestMySQLInitialPluginFor_NeverClearPassword(t *testing.T) {
	for in, want := range map[string]string{
		"":                       mysqlFallbackInitialPlugin,
		mysqlClearPasswordPlugin: mysqlFallbackInitialPlugin,
		"mysql_native_password":  "mysql_native_password",
		"caching_sha2_password":  "caching_sha2_password",
	} {
		if got := mysqlInitialPluginFor(in); got != want {
			t.Errorf("mysqlInitialPluginFor(%q) = %q, want %q", in, got, want)
		}
		if mysqlInitialPluginFor(in) == mysqlClearPasswordPlugin {
			t.Errorf("mysqlInitialPluginFor(%q) named %s", in, mysqlClearPasswordPlugin)
		}
	}
}
