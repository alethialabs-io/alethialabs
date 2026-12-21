// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"fmt"
	"regexp"
	"strings"
)

// Cloud-permission failures of `tofu apply` (beta run 2026-12-21).
//
// A deploy whose connected identity lacks one permission fails on every resource that needs it, and
// tofu prints one `Error:` block per resource. The beta run's AWS cluster failed forty IAM policy
// creates with the same cause:
//
//	Error: creating IAM Policy (…): operation error IAM: CreatePolicy, https response error
//	StatusCode: 403, RequestID: …, api error AccessDenied: User: arn:aws:sts::…:assumed-role/…/…
//	is not authorized to perform: iam:TagPolicy on resource: policy … because no identity-based
//	policy allows the iam:TagPolicy action
//
// and the job reported all forty as one wall of text. ClassifyPermissionError reads the failure the
// way ClassifyCapacityError does — from the provider's error code and the action it names, never the
// prose — and returns the first missing permission with how many resources it hit, so the runner can
// record `failure_class: cloud_permission` and a hint that says what to do. The console groups the
// rest for display (apps/console/lib/jobs/failure-summary.ts); the two keep the same code lists.

// PermissionFailureClass is the execution_metadata.failure_class value of a job that failed because
// the connected cloud identity was refused an action.
const PermissionFailureClass = "cloud_permission"

// permissionAction is one way a cloud names the action it refused.
type permissionAction struct {
	Cloud string
	Re    *regexp.Regexp
}

// permissionActions are tried in order on each error block. The aws form is the IAM evaluation
// message every AWS API returns on an AccessDenied (docs.aws.amazon.com: "troubleshoot access denied
// error messages"); azure's is the ARM AuthorizationFailed message; gcp's is the googleapi 403 text.
var permissionActions = []permissionAction{
	{Cloud: "aws", Re: regexp.MustCompile(`not authorized to perform:? ([A-Za-z0-9-]+:[A-Za-z0-9*]+)`)},
	{Cloud: "azure", Re: regexp.MustCompile(`does not have authorization to perform action '([^']+)'`)},
	{Cloud: "gcp", Re: regexp.MustCompile(`Permission '([^']+)' denied`)},
}

// permissionCodes are the provider codes that mean "this identity may not do this", matched as the
// code of an `api error <Code>:` (aws-sdk-go-v2) or an ARM `Code="<Code>"` (azure). A block with one
// of these but no named action is still a permission failure; it just cannot say which action.
var permissionCodes = map[string]string{
	"AccessDenied":              "aws",
	"AccessDeniedException":     "aws",
	"UnauthorizedOperation":     "aws",
	"AuthorizationFailed":       "azure",
	"LinkedAuthorizationFailed": "azure",
}

var (
	reAPIErrorCode = regexp.MustCompile(`api error ([A-Za-z][A-Za-z0-9_.]*):`)
	reARMCode      = regexp.MustCompile(`Code="([A-Za-z][A-Za-z0-9_]*)"`)
	reErrorStart   = regexp.MustCompile(`(?:^|[^A-Za-z])Error: `)
	// reWithAddr is reWithAddress without the line anchor: a failure whose newlines were lost (the
	// wall the job page showed) still names each resource as `with <address>,`.
	reWithAddr = regexp.MustCompile(`(?:^|\s)with\s+([^\s,]+),`)
	// gutter is tofu's box-drawing around a diagnostic in colour mode.
	gutter = strings.NewReplacer("│", " ", "╷", " ", "╵", " ")
)

// PermissionFinding is what a permission failure told us.
type PermissionFinding struct {
	// Cloud is the cloud that refused (aws, azure, gcp).
	Cloud string `json:"cloud"`
	// Code is the provider's error code (AccessDenied, AuthorizationFailed), when one was printed.
	Code string `json:"code,omitempty"`
	// Action is the refused action (iam:TagPolicy), when the error named one.
	Action string `json:"action,omitempty"`
	// Address is the tofu address of the first resource refused for this action.
	Address string `json:"address,omitempty"`
	// Resources is how many refused resources this same cause accounts for.
	Resources int `json:"resources"`
}

// identityNoun is what holds a connection's cloud permissions, per cloud.
func identityNoun(cloud string) string {
	switch cloud {
	case "azure":
		return "service principal"
	case "gcp":
		return "service account"
	default:
		return "role"
	}
}

// Hint is the user-facing advice plus what failed, e.g. "the connected role is missing iam:TagPolicy;
// re-run the connection setup so it has the permission, then deploy again (aws AccessDenied on 40
// resources, first module.eks[0].aws_iam_policy.x)".
func (f PermissionFinding) Hint() string {
	missing := "was refused an action"
	if f.Action != "" {
		missing = "is missing " + f.Action
	}
	detail := f.Cloud
	if f.Code != "" {
		detail += " " + f.Code
	}
	if f.Resources > 1 {
		detail += fmt.Sprintf(" on %d resources", f.Resources)
		if f.Address != "" {
			detail += ", first " + f.Address
		}
	} else if f.Address != "" {
		detail += " on " + f.Address
	}
	return "the connected " + identityNoun(f.Cloud) + " " + missing +
		"; re-run the connection setup so it has the permission, then deploy again (" + detail + ")"
}

// permissionBlockOf reads one error block; ok is false when it is not a permission failure.
func permissionBlockOf(block string) (PermissionFinding, bool) {
	f := PermissionFinding{Address: firstSubmatch(reWithAddr, block)}
	for _, a := range permissionActions {
		if action := firstSubmatch(a.Re, block); action != "" {
			f.Cloud, f.Action = a.Cloud, action
			break
		}
	}
	code := firstSubmatch(reAPIErrorCode, block)
	if code == "" {
		code = firstSubmatch(reARMCode, block)
	}
	if cloud, known := permissionCodes[code]; known {
		f.Code = code
		if f.Cloud == "" {
			f.Cloud = cloud
		}
	}
	if f.Action == "" && f.Code == "" {
		return PermissionFinding{}, false
	}
	return f, true
}

// splitErrorBlocks returns the text of each tofu `Error:` block in text, in order. A text with no
// `Error:` marker is one block, so a bare provider error is still read.
func splitErrorBlocks(text string) []string {
	idx := reErrorStart.FindAllStringIndex(text, -1)
	if len(idx) == 0 {
		return []string{text}
	}
	blocks := make([]string, 0, len(idx))
	for i, m := range idx {
		end := len(text)
		if i+1 < len(idx) {
			end = idx[i+1][0]
		}
		blocks = append(blocks, text[m[0]:end])
	}
	return blocks
}

// ClassifyPermissionError reports whether text is a failure on a refused cloud permission, and which:
// the FIRST refused action, with how many resources share its cause (same cloud, code and action; one
// resource's error printed twice counts once). PURE: no cloud calls.
func ClassifyPermissionError(text string) (PermissionFinding, bool) {
	var first PermissionFinding
	found := false
	seen := map[string]bool{}
	for _, block := range splitErrorBlocks(gutter.Replace(text)) {
		f, ok := permissionBlockOf(block)
		if !ok {
			continue
		}
		// The same error is often printed twice — tofu's diagnostic, then the runner's "tofu apply
		// failed: …" repeating it. Two resources' errors never share an address, so a refusal is
		// keyed by its address when tofu named one, else by its whole text.
		key := f.Address
		if key == "" {
			key = strings.Join(strings.Fields(block), " ")
		}
		key = f.Code + "|" + f.Action + "|" + key
		if seen[key] {
			continue
		}
		seen[key] = true
		if !found {
			first, found = f, true
			first.Resources = 1
			continue
		}
		if f.Cloud == first.Cloud && f.Code == first.Code && f.Action == first.Action {
			first.Resources++
		}
	}
	return first, found
}

// PermissionFailureOf reports whether err is a deploy that failed on a refused cloud permission. A
// stage run in the container sandbox hands its error to the runner as text, so this reads the text.
func PermissionFailureOf(err error) (PermissionFinding, bool) {
	if err == nil {
		return PermissionFinding{}, false
	}
	return ClassifyPermissionError(err.Error())
}
