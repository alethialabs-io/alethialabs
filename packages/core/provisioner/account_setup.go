// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"regexp"
	"strings"
)

// Cloud-account set-up failures of `tofu apply` (e2e run 51498102183, 2026-12-24).
//
// Some clouds refuse a create not because the connected identity lacks a permission, and not because
// the region is full, but because the ACCOUNT has never been set up for the service. A fresh Alibaba
// account deploying an ACK cluster failed at CreateManagedKubernetesCluster with
//
//	Code: ErrorNotEnabled
//	Message: code: 400, please enable cskpro container service before creating cluster
//
// after the VPC and NAT were already built; the same account earlier failed on ACK's default service
// roles (`EntityNotExist.Role … role/aliyuncsdefaultrole`, `ErrManagedSecurityRoleNotAttach`). None of
// those is fixed by widening the connected role: ACK has to be activated (OpenAckService) and its
// service roles authorized, once, by the account's owner. The Alibaba connection setup does both, so
// the hint says to re-run it. Read from the provider's error CODES, like the capacity and permission
// classifiers, never from the prose.

// AccountSetupFailureClass is the execution_metadata.failure_class value of a job that failed because
// the cloud account was not set up for a service the template uses.
const AccountSetupFailureClass = "cloud_account_setup"

// ackServiceRoles are ACK's default service roles (infra/connector/alibaba/permissions.json,
// ackAccountSetup), keyed lowercase: RAM prints a role ARN in lowercase.
var ackServiceRoles = func() map[string]string {
	out := map[string]string{}
	for _, n := range []string{
		"AliyunCSDefaultRole", "AliyunCSManagedKubernetesRole", "AliyunCSServerlessKubernetesRole",
		"AliyunCSManagedNetworkRole", "AliyunCSManagedCsiRole", "AliyunCSManagedCsiPluginRole",
		"AliyunCSManagedCsiProvisionerRole", "AliyunCSKubernetesAuditRole", "AliyunCSManagedCmsRole",
		"AliyunCSManagedLogRole", "AliyunCSManagedArmsRole", "AliyunCISDefaultRole",
		"AliyunCSManagedSecurityRole", "AliyunCSManagedAutoScalerRole", "AliyunOOSLifecycleHook4CSRole",
	} {
		out[strings.ToLower(n)] = n
	}
	return out
}()

var (
	// reAlibabaCode is the `Code: <Code>` line of an alibaba-cloud-sdk-go SDKError.
	reAlibabaCode = regexp.MustCompile(`(?:^|\s)Code: ([A-Za-z][A-Za-z0-9_.]*)`)
	// reAliyunRoleName is an ACK service role named in an error, as a name or in a role ARN.
	reAliyunRoleName = regexp.MustCompile(`(?i)\b(aliyun[a-z0-9]*role)\b`)
)

// AccountSetupFinding is what an account set-up failure told us.
type AccountSetupFinding struct {
	// Cloud is the cloud that refused (alibaba).
	Cloud string `json:"cloud"`
	// Code is the provider's error code (ErrorNotEnabled, ErrManagedSecurityRoleNotAttach, EntityNotExist.Role).
	Code string `json:"code"`
	// Missing is what the account lacks: "ACK activation", or the service roles, in order.
	Missing []string `json:"missing"`
	// Address is the tofu address of the first resource refused for this cause, when tofu named one.
	Address string `json:"address,omitempty"`
	// Class is the execution_metadata.failure_class: AccountSetupFailureClass, or, for an account-level
	// block (account_block.go), AccountRestrictedFailureClass or QuotaFailureClass.
	Class string `json:"class"`
	// what and fix are an account-level block's two clauses (account_block.go); empty for ACK set-up.
	what, fix string
}

// Hint is the user-facing advice: what the account lacks and the two ways to set it up.
func (f AccountSetupFinding) Hint() string {
	where := ""
	if f.Address != "" {
		where = ", at " + f.Address
	}
	if f.what != "" {
		return f.what + "; " + f.fix + " (" + f.Cloud + " " + f.Code + where + ")"
	}
	fix := "re-run the Alibaba connection setup (it activates ACK and creates its service roles), or open " +
		"https://cs.console.alibabacloud.com once as the account owner and accept its prompts, then deploy again"
	if f.Code == "ErrorNotEnabled" {
		return "Container Service for Kubernetes (ACK) is not activated in this Alibaba Cloud account " +
			"(activating is free; ACK bills per cluster); " + fix + " (alibaba ErrorNotEnabled" + where + ")"
	}
	roles := "ACK's service roles"
	if len(f.Missing) == 1 {
		roles = "the ACK service role " + f.Missing[0]
	} else if len(f.Missing) > 1 {
		roles = "the ACK service roles " + strings.Join(f.Missing, ", ")
	}
	return "this Alibaba Cloud account has not authorized " + roles + "; " + fix +
		" (alibaba " + f.Code + where + ")"
}

// ackRolesNamedIn returns the ACK service roles a text names, each once, in the order they appear.
func ackRolesNamedIn(text string) []string {
	var out []string
	seen := map[string]bool{}
	for _, m := range reAliyunRoleName.FindAllStringSubmatch(text, -1) {
		name, known := ackServiceRoles[strings.ToLower(m[1])]
		if !known || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	return out
}

// accountSetupBlockOf reads one error block; ok is false when it is not an account set-up failure.
func accountSetupBlockOf(block string) (AccountSetupFinding, bool) {
	code := firstSubmatch(reAlibabaCode, block)
	f := AccountSetupFinding{Cloud: "alibaba", Code: code, Class: AccountSetupFailureClass, Address: firstSubmatch(reWithAddr, block)}
	switch code {
	case "ErrorNotEnabled":
		// ACK's own code for a service that was never activated. Other products may reuse the code, so
		// it counts only on an ACK cluster create.
		lower := strings.ToLower(block)
		if !strings.Contains(lower, "container service") && !strings.Contains(lower, "kubernetes") {
			return AccountSetupFinding{}, false
		}
		f.Missing = []string{"ACK activation"}
		return f, true
	case "ErrManagedSecurityRoleNotAttach":
		f.Missing = []string{"AliyunCSManagedSecurityRole"}
		return f, true
	case "EntityNotExist.Role":
		// RAM's "role does not exist". An account set-up failure only when the role is one of ACK's —
		// a missing role of the template's own is a different problem.
		if roles := ackRolesNamedIn(block); len(roles) > 0 {
			f.Missing = roles
			return f, true
		}
	}
	return accountBlockOf(block)
}

// ClassifyAccountSetupError reports whether text is a failure on a cloud account that was not set up
// for a service, or that an account-level block refused (account_block.go: a restriction or a quota),
// and which: the FIRST such cause, with every missing ACK role the same code named across the blocks.
// The finding's Class says which failure_class it is. PURE: no cloud calls.
func ClassifyAccountSetupError(text string) (AccountSetupFinding, bool) {
	var first AccountSetupFinding
	found := false
	for _, block := range splitErrorBlocks(gutter.Replace(text)) {
		f, ok := accountSetupBlockOf(block)
		if !ok {
			continue
		}
		if !found {
			first, found = f, true
			continue
		}
		if f.Code != first.Code || f.what != "" {
			continue
		}
		for _, m := range f.Missing {
			dup := false
			for _, have := range first.Missing {
				dup = dup || have == m
			}
			if !dup {
				first.Missing = append(first.Missing, m)
			}
		}
	}
	return first, found
}

// AccountSetupFailureOf reports whether err is a deploy that failed on a cloud account not set up for
// a service. A stage run in the container sandbox hands its error to the runner as text.
func AccountSetupFailureOf(err error) (AccountSetupFinding, bool) {
	if err == nil {
		return AccountSetupFinding{}, false
	}
	return ClassifyAccountSetupError(err.Error())
}
