// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package contract

import (
	"errors"
	"fmt"
)

// Code is a stable snake_case refusal code. The agent protocol carries it unchanged, and the CLI and
// MCP surfaces map it to their own typed errors, so a code here is a public name: add, never rename.
type Code string

// The refusal codes.
const (
	// CodeNotFound: the unit, history entry or object does not exist.
	CodeNotFound Code = "not_found"
	// CodeUnsupported: the engine lacks the capability; Error.Reason says why.
	CodeUnsupported Code = "unsupported"
	// CodeForbidden: the read or action is outside what the agent may do (a Secret read, an object
	// outside the unit's namespace, a namespace not granted).
	CodeForbidden Code = "forbidden"
	// CodeInvalidArgument: the request is malformed.
	CodeInvalidArgument Code = "invalid_argument"
	// CodeConflict: the unit's state refuses the command now (an operation is already running).
	CodeConflict Code = "conflict"
	// CodeCursorExpired: the watch cannot resume from the cursor; resync from a zero cursor.
	CodeCursorExpired Code = "cursor_expired"
	// CodeUnavailable: the engine or cluster did not answer; RetryAfter says when to try again.
	CodeUnavailable Code = "unavailable"
	// CodeInternal: anything else, narrowed so no engine detail leaks.
	CodeInternal Code = "internal_error"
)

// Codes lists every refusal code.
var Codes = []Code{
	CodeNotFound, CodeUnsupported, CodeForbidden, CodeInvalidArgument, CodeConflict,
	CodeCursorExpired, CodeUnavailable, CodeInternal,
}

// Valid reports whether c is a member of the code vocabulary.
func (c Code) Valid() bool { return member(c, Codes) }

// Error is a typed refusal.
type Error struct {
	Code Code `json:"code"`
	// Message is one sentence for a person.
	Message string `json:"message"`
	// Capability and Reason are set with CodeUnsupported: which capability, and why the engine lacks it
	// (the same reason EngineInfo states).
	Capability Capability `json:"capability,omitempty"`
	Reason     string     `json:"reason,omitempty"`
	// RetryAfterSeconds is set when waiting helps.
	RetryAfterSeconds int `json:"retry_after,omitempty"`
}

// Error renders the refusal as code: message.
func (e *Error) Error() string { return string(e.Code) + ": " + e.Message }

// Errorf builds a refusal with a formatted message.
func Errorf(code Code, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// Unsupported builds the refusal for a capability the engine lacks. The reason is required: an empty
// one is replaced by a sentence saying the engine gave none, so the caller is never told nothing.
func Unsupported(engine string, c Capability, reason string) *Error {
	if reason == "" {
		reason = "the engine gave no reason"
	}
	return &Error{
		Code:       CodeUnsupported,
		Message:    fmt.Sprintf("%s cannot %s: %s", engine, c, reason),
		Capability: c,
		Reason:     reason,
	}
}

// CodeOf returns the code of a typed refusal anywhere in err's chain, CodeInternal for any other
// non-nil error, and "" for nil.
func CodeOf(err error) Code {
	if err == nil {
		return ""
	}
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return CodeInternal
}

// AsError returns the typed refusal in err's chain, or wraps err as CodeInternal with a generic
// message so no engine detail crosses the protocol.
func AsError(err error) *Error {
	var e *Error
	if errors.As(err, &e) {
		return e
	}
	return &Error{Code: CodeInternal, Message: "the delivery engine failed; see the agent log"}
}
