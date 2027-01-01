// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// bucketBindingsTfvar builds the `bucket_bindings` tfvar the AWS and Azure templates key their
// per-service bucket identities on (bucket_identity.tf, #10824): rendered service name →
// {namespace, service_account, buckets: {bucket name → access}}.
//
// The service set, the ServiceAccount name and the namespace come from the manifests package — the
// same functions the renderer uses to emit the ServiceAccount and to find the service's record in the
// output — so the subject the identity trusts and the ServiceAccount the pod runs as are one value.
//
// Empty when no service binds a bucket: the caller then writes no key at all, so an existing
// project's tfvars are unchanged. Every binding asks for read-write today (the binding has no access
// field yet); the templates also accept `read`.
func bucketBindingsTfvar(config *types.ProjectConfig) map[string]interface{} {
	out := map[string]interface{}{}
	for svc, names := range manifests.BucketBoundServices(config.Services) {
		buckets := make(map[string]interface{}, len(names))
		for _, n := range names {
			buckets[n] = manifests.BucketAccessReadWrite
		}
		out[svc] = map[string]interface{}{
			"namespace":       manifests.BucketIdentityNamespace,
			"service_account": manifests.BucketIdentityServiceAccount(svc),
			"buckets":         buckets,
		}
	}
	return out
}
