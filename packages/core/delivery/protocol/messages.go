// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package protocol

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/delivery/contract"
	"github.com/alethialabs-io/alethialabs/packages/core/names"
)

// Version is the protocol version an agent speaks. The major part ("v1") is what Admit compares; a
// change that an old peer cannot read is a new major.
const Version = "alethia.delivery/v1"

// MaxMessageBytes caps one envelope on the wire. Reads are bounded well below it (contract.Limits),
// so a larger message is a defect or an attack and is refused by Decode.
const MaxMessageBytes = 4 << 20

// MessageType names an envelope's body.
type MessageType string

// The message types.
const (
	TypeHello     MessageType = "hello"     // agent → console, first message
	TypeWelcome   MessageType = "welcome"   // console → agent
	TypeRefused   MessageType = "refused"   // console → agent, then the stream closes
	TypeHeartbeat MessageType = "heartbeat" // both ways
	TypeDelta     MessageType = "delta"     // agent → console
	TypeAck       MessageType = "ack"       // console → agent: deltas up to Cursor are stored
	TypeRequest   MessageType = "request"   // console → agent
	TypeResponse  MessageType = "response"  // agent → console, ReplyTo = the request's ID
)

// MessageTypes lists every message type.
var MessageTypes = []MessageType{
	TypeHello, TypeWelcome, TypeRefused, TypeHeartbeat, TypeDelta, TypeAck, TypeRequest, TypeResponse,
}

// Envelope is one message on the stream.
type Envelope struct {
	Protocol string      `json:"protocol"`
	Type     MessageType `json:"type"`
	// ID is unique per sender per session.
	ID string `json:"id"`
	// ReplyTo is the request ID a response answers.
	ReplyTo string `json:"reply_to,omitempty"`
	// Body is exactly one of the fields below, matching Type.
	Hello     *Hello          `json:"hello,omitempty"`
	Welcome   *Welcome        `json:"welcome,omitempty"`
	Refused   *Refusal        `json:"refused,omitempty"`
	Heartbeat *Heartbeat      `json:"heartbeat,omitempty"`
	Delta     *contract.Delta `json:"delta,omitempty"`
	Ack       *Ack            `json:"ack,omitempty"`
	Request   *Request        `json:"request,omitempty"`
	Response  *Response       `json:"response,omitempty"`
}

// Hello opens a session.
type Hello struct {
	Protocol     string              `json:"protocol"`
	AgentVersion string              `json:"agent_version"`
	Engine       contract.EngineInfo `json:"engine"`
	Scopes       []Scope             `json:"scopes"`
	// Resume is the last cursor the console acked in a previous session, "" for a fresh start.
	Resume contract.Cursor `json:"resume,omitempty"`
}

// Welcome admits a session.
type Welcome struct {
	SessionID string  `json:"session_id"`
	Granted   []Scope `json:"granted"`
	// ResumeFrom is where the agent's watch starts ("" = a full resync).
	ResumeFrom       contract.Cursor `json:"resume_from,omitempty"`
	HeartbeatSeconds int             `json:"heartbeat_seconds"`
}

// RefusalCode is why a session was refused.
type RefusalCode string

// The refusal codes.
const (
	RefusedProtocol RefusalCode = "protocol_unsupported"
	RefusedEngine   RefusalCode = "engine_invalid"
	RefusedScope    RefusalCode = "scope_refused"
	RefusedMessage  RefusalCode = "message_invalid"
)

// Refusal is a refused session: a stable code and a sentence for the agent's log.
type Refusal struct {
	Code    RefusalCode `json:"code"`
	Message string      `json:"message"`
}

// Error renders the refusal.
func (r *Refusal) Error() string { return string(r.Code) + ": " + r.Message }

// refuse builds a refusal.
func refuse(code RefusalCode, msg string) *Refusal { return &Refusal{Code: code, Message: msg} }

// Heartbeat keeps the stream alive and tells the console when the agent last saw its cluster.
type Heartbeat struct {
	At time.Time `json:"at"`
	// ClusterObservedAt is the newest moment the agent read the cluster successfully. The console shows
	// rows as stale, with this age, when it falls behind (STD-04 D6).
	ClusterObservedAt time.Time `json:"cluster_observed_at"`
}

// Ack tells the agent the console has stored every delta up to Cursor.
type Ack struct {
	Cursor contract.Cursor `json:"cursor"`
}

// Op names a request.
type Op string

// The request operations.
const (
	OpList             Op = "list"
	OpGet              Op = "get"
	OpRead             Op = "read"
	OpExecute          Op = "execute"
	OpPodLogs          Op = "pod_logs"
	OpKubernetesEvents Op = "kubernetes_events"
)

// Ops lists every request operation.
var Ops = []Op{OpList, OpGet, OpRead, OpExecute, OpPodLogs, OpKubernetesEvents}

// Request is one console → agent request. Only the fields its Op names are read.
type Request struct {
	Op Op `json:"op"`
	// List: the environment to list ("" for all).
	Environment string `json:"environment,omitempty"`
	// Get: the unit.
	Unit    contract.UnitRef      `json:"unit,omitempty"`
	Read    *contract.ReadRequest `json:"read,omitempty"`
	Command *contract.Command     `json:"command,omitempty"`
	Logs    *PodLogsRequest       `json:"logs,omitempty"`
	Events  *EventsRequest        `json:"events,omitempty"`
}

// PodLogsRequest reads one container's logs. Logs are streamed on request and never stored (R-29).
type PodLogsRequest struct {
	Namespace string `json:"namespace"`
	Pod       string `json:"pod"`
	Container string `json:"container,omitempty"`
	// Previous reads the previous (crashed) container instance.
	Previous bool `json:"previous,omitempty"`
	// TailLines is how many lines from the end; 0 takes DefaultTailLines.
	TailLines int `json:"tail_lines,omitempty"`
	// MaxBytes caps the answer; 0 takes contract.DefaultMaxBytes.
	MaxBytes int `json:"max_bytes,omitempty"`
}

// The log limits.
const (
	DefaultTailLines = 500
	MaxTailLines     = 5000
)

// EventsRequest reads the Kubernetes events in one managed namespace.
type EventsRequest struct {
	Namespace string          `json:"namespace"`
	Since     time.Time       `json:"since,omitempty"`
	Limits    contract.Limits `json:"limits"`
}

// PodLogs is a log answer.
type PodLogs struct {
	Lines     []string `json:"lines"`
	Truncated bool     `json:"truncated"`
}

// Response answers a Request. Error is set on a refusal; otherwise the field for the Op is set. Final
// is false on every part of a multi-part answer but the last.
type Response struct {
	Op        Op                   `json:"op"`
	Snapshots []contract.Snapshot  `json:"snapshots,omitempty"`
	Snapshot  *contract.Snapshot   `json:"snapshot,omitempty"`
	Read      *contract.ReadResult `json:"read,omitempty"`
	Receipt   *contract.Receipt    `json:"receipt,omitempty"`
	Logs      *PodLogs             `json:"logs,omitempty"`
	Events    []contract.Event     `json:"events,omitempty"`
	Error     *contract.Error      `json:"error,omitempty"`
	Final     bool                 `json:"final"`
}

// Encode writes one envelope as a line of JSON.
func Encode(w io.Writer, e Envelope) error {
	if e.Protocol == "" {
		e.Protocol = Version
	}
	b, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if len(b) > MaxMessageBytes {
		return fmt.Errorf("envelope is %d bytes, over the %d-byte cap", len(b), MaxMessageBytes)
	}
	b = append(b, '\n')
	_, err = w.Write(b)
	return err
}

// Decode reads one envelope strictly: unknown fields, a body that does not match Type, an unknown
// Type, a foreign protocol or an oversized message are refused.
func Decode(b []byte) (Envelope, *Refusal) {
	var e Envelope
	if len(b) > MaxMessageBytes {
		return e, refuse(RefusedMessage, "message over the size cap")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&e); err != nil {
		return Envelope{}, refuse(RefusedMessage, "message is not a valid envelope: "+err.Error())
	}
	if dec.More() {
		return Envelope{}, refuse(RefusedMessage, "one message carries more than one envelope")
	}
	if e.Protocol != Version {
		return Envelope{}, refuse(RefusedProtocol, fmt.Sprintf("protocol %q is not %s", e.Protocol, Version))
	}
	if r := e.checkBody(); r != nil {
		return Envelope{}, r
	}
	return e, nil
}

// checkBody refuses an envelope whose set body does not match its Type.
func (e Envelope) checkBody() *Refusal {
	set := map[MessageType]bool{
		TypeHello: e.Hello != nil, TypeWelcome: e.Welcome != nil, TypeRefused: e.Refused != nil,
		TypeHeartbeat: e.Heartbeat != nil, TypeDelta: e.Delta != nil, TypeAck: e.Ack != nil,
		TypeRequest: e.Request != nil, TypeResponse: e.Response != nil,
	}
	known := false
	for _, t := range MessageTypes {
		if t == e.Type {
			known = true
		}
		if set[t] != (t == e.Type) {
			if t == e.Type {
				return refuse(RefusedMessage, fmt.Sprintf("a %s message carries no %s body", e.Type, e.Type))
			}
			if set[t] {
				return refuse(RefusedMessage, fmt.Sprintf("a %s message carries a %s body", e.Type, t))
			}
		}
	}
	if !known {
		return refuse(RefusedMessage, fmt.Sprintf("unknown message type %q", e.Type))
	}
	if e.ID == "" {
		return refuse(RefusedMessage, "a message needs an id")
	}
	if e.Type == TypeResponse && e.ReplyTo == "" {
		return refuse(RefusedMessage, "a response needs the id of the request it answers")
	}
	return nil
}

// engineNameMax caps a stored engine name.
const engineNameMax = 32

// ValidateEngineInfo refuses an engine description the console could not show honestly: no name,
// display name or version, a capability stated twice or not at all, or an unsupported capability with
// no reason.
func ValidateEngineInfo(info contract.EngineInfo) *Refusal {
	if info.Name == "" || names.SlugifyOrEmpty(info.Name, engineNameMax) != info.Name {
		return refuse(RefusedEngine, fmt.Sprintf("engine name %q is not a slug (lower-case letters, digits and dashes, at most %d)", info.Name, engineNameMax))
	}
	if info.DisplayName == "" || info.Version == "" {
		return refuse(RefusedEngine, "the engine must state its display name and version")
	}
	stated := map[contract.Capability]bool{}
	for _, c := range info.Capabilities {
		if !c.Capability.Valid() {
			return refuse(RefusedEngine, fmt.Sprintf("capability %q is not in the vocabulary", c.Capability))
		}
		if stated[c.Capability] {
			return refuse(RefusedEngine, fmt.Sprintf("capability %s is stated twice", c.Capability))
		}
		stated[c.Capability] = true
		if !c.Supported && c.Reason == "" {
			return refuse(RefusedEngine, fmt.Sprintf("capability %s is unsupported with no reason", c.Capability))
		}
	}
	for _, c := range contract.Capabilities {
		if !stated[c] {
			return refuse(RefusedEngine, fmt.Sprintf("capability %s is not stated", c))
		}
	}
	return nil
}

// Admit is the console's handshake decision: a Welcome granting exactly the requested scopes, or a
// Refusal. The console calls it after it has verified the agent's identity token and resolved the
// cluster's Policy.
func Admit(h Hello, p Policy, sessionID string, heartbeat time.Duration) (Welcome, *Refusal) {
	if h.Protocol != Version {
		return Welcome{}, refuse(RefusedProtocol, fmt.Sprintf("agent speaks %q; this console speaks %s", h.Protocol, Version))
	}
	if h.AgentVersion == "" {
		return Welcome{}, refuse(RefusedMessage, "the agent must state its version")
	}
	if r := ValidateEngineInfo(h.Engine); r != nil {
		return Welcome{}, r
	}
	if r := ValidateScopes(h.Scopes, p); r != nil {
		return Welcome{}, r
	}
	secs := int(heartbeat / time.Second)
	if secs <= 0 {
		secs = 30
	}
	return Welcome{
		SessionID:        sessionID,
		Granted:          NewGrants(h.Scopes).Scopes(),
		ResumeFrom:       h.Resume,
		HeartbeatSeconds: secs,
	}, nil
}
