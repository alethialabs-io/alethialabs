// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"errors"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
)

// capturedAckNotEnabledErr is e2e run 51498102183's deploy error (2026-12-24), request id zeroed.
const capturedAckNotEnabledErr = "tofu apply failed: exit status 1\n\n" +
	"Error: [ERROR] service/cs/resource_cs_managed_kubernetes.go:861: Resource alicloud_cs_managed_kubernetes CreateManagedKubernetesCluster Failed!!! [SDK alibaba-cloud-sdk-go ERROR]:\n" +
	"SDKError:\n   StatusCode: 400\n   Code: ErrorNotEnabled\n" +
	"   Message: code: 400, please enable cskpro container service before creating cluster request id: 0\n\n" +
	"  with module.cluster.alicloud_cs_managed_kubernetes.this,\n"

func TestWithAccountSetupFailure(t *testing.T) {
	t.Run("an account without ACK activated is classed, with the user's next step", func(t *testing.T) {
		meta := withAccountSetupFailure(nil, errors.New(capturedAckNotEnabledErr))
		if meta[failureClassKey] != provisioner.AccountSetupFailureClass {
			t.Fatalf("failure_class = %v, want %q", meta[failureClassKey], provisioner.AccountSetupFailureClass)
		}
		hint, _ := meta[failureHintKey].(string)
		if !strings.Contains(hint, "re-run the Alibaba connection setup") {
			t.Errorf("failure_hint = %q", hint)
		}
	})

	t.Run("a class an earlier branch recorded wins", func(t *testing.T) {
		capacity := map[string]any{failureClassKey: provisioner.CapacityFailureClass, failureHintKey: "x"}
		meta := withAccountSetupFailure(capacity, errors.New(capturedAckNotEnabledErr))
		if meta[failureClassKey] != provisioner.CapacityFailureClass || meta[failureHintKey] != "x" {
			t.Errorf("the capacity class was overwritten: %v", meta)
		}
	})

	t.Run("it is decided before the permission class, which then leaves it alone", func(t *testing.T) {
		meta := withPermissionFailure(withAccountSetupFailure(nil, errors.New(capturedAckNotEnabledErr)), errors.New(capturedAckNotEnabledErr))
		if meta[failureClassKey] != provisioner.AccountSetupFailureClass {
			t.Errorf("failure_class = %v", meta[failureClassKey])
		}
	})

	t.Run("an account-level block records its own class: a quota, a restriction", func(t *testing.T) {
		for _, c := range []struct {
			err, class, want string
		}{
			{"tofu apply failed: Error: server limit exceeded (resource_limit_exceeded, 0)\n", provisioner.QuotaFailureClass, "Request limit increase"},
			{"tofu apply failed: Error: creating Flexible Server: LocationIsOfferRestricted: Subscriptions are restricted from provisioning in location 'swedencentral'.\n",
				provisioner.AccountRestrictedFailureClass, "region access"},
			{"tofu apply failed: Error: googleapi: Error 403: x, \"service\": \"container.googleapis.com\", \"reason\": \"SERVICE_DISABLED\"\n",
				provisioner.AccountSetupFailureClass, "gcloud services enable container.googleapis.com"},
		} {
			meta := withPermissionFailure(withAccountSetupFailure(nil, errors.New(c.err)), errors.New(c.err))
			if meta[failureClassKey] != c.class {
				t.Errorf("%q: failure_class = %v, want %q", c.err, meta[failureClassKey], c.class)
			}
			if hint, _ := meta[failureHintKey].(string); !strings.Contains(hint, c.want) {
				t.Errorf("%q: failure_hint = %q, want it to contain %q", c.err, hint, c.want)
			}
		}
	})

	t.Run("any other failure is left alone", func(t *testing.T) {
		for _, err := range []error{nil, errors.New("tofu apply failed: Error: Invalid value for variable"), errors.New(capturedTagPolicyDenied)} {
			if meta := withAccountSetupFailure(nil, err); meta != nil {
				t.Errorf("%v was classed: %v", err, meta)
			}
		}
	})
}
