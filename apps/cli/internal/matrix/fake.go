// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package matrix

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
)

// okBody is the fake's answer to every request in FakeOK: one object carrying the fields most
// answers are read through (an id, a name, a status a wait reads as finished, a job). A command
// that decodes a field it does not find gets its zero value, which is the point: the matrix asks
// whether the contract holds, not whether the command printed a particular row.
const okBody = `{"id":"matrix-0001","name":"matrix","slug":"matrix","status":"SUCCESS","ok":true,` +
	`"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z",` +
	`"job":{"id":"matrix-job-0001","status":"SUCCESS","job_type":"PLAN","created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}}`

// failures are the fake's answers in the modes that fail every request: the status and the body a
// control plane sends.
var failures = map[FakeMode]struct {
	status int
	body   string
}{
	FakeNotFound:    {http.StatusNotFound, `{"error":"matrix: nothing by that name exists here","code":"not_found"}`},
	FakeForbidden:   {http.StatusForbidden, `{"error":"matrix: the token belongs to another organization","code":"forbidden"}`},
	FakeUnavailable: {http.StatusServiceUnavailable, `{"error":"matrix: the control plane is unavailable","code":"service_unavailable"}`},
}

// Fake is substrate 1's control plane: one HTTP server per case, answering every request the way
// the case's mode says, and counting them.
type Fake struct {
	srv      *httptest.Server
	requests atomic.Int64
	first    chan struct{}
	once     sync.Once
	stop     chan struct{}
}

// NewFake starts a fake control plane in the given mode.
func NewFake(mode FakeMode) *Fake {
	f := &Fake{first: make(chan struct{}), stop: make(chan struct{})}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.requests.Add(1)
		f.once.Do(func() { close(f.first) })
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Request-Id", "matrix-request")
		if mode == FakeStall {
			select {
			case <-r.Context().Done():
			case <-f.stop:
			}
			return
		}
		if fail, ok := failures[mode]; ok {
			w.WriteHeader(fail.status)
			_, _ = w.Write([]byte(fail.body))
			return
		}
		_, _ = w.Write([]byte(okBody))
	}))
	return f
}

// URL is the fake's origin, for ALETHIA_WEB_ORIGIN.
func (f *Fake) URL() string { return f.srv.URL }

// Requests is how many requests reached the fake.
func (f *Fake) Requests() int { return int(f.requests.Load()) }

// FirstRequest is closed when the first request arrives.
func (f *Fake) FirstRequest() <-chan struct{} { return f.first }

// Close releases every stalled request and stops the server.
func (f *Fake) Close() {
	close(f.stop)
	f.srv.CloseClientConnections()
	f.srv.Close()
}
