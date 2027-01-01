// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"github.com/alethialabs-io/alethialabs/packages/core/manifests"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// bucketBindingsTfvar builds the `bucket_bindings` tfvar the AWS and Azure templates key their
// per-service bucket identities on (bucket_identity.tf, #10824): rendered service name →
// {service_account, buckets: {bucket name → access}}.
//
// The service set and the ServiceAccount name come from the manifests package — the same functions
// the renderer uses to emit the ServiceAccount and to find the service's record in the output — so
// the subject the identity trusts and the ServiceAccount the pod runs as are one value. The
// namespace is not a tfvar: the templates fix it to the app namespace (`bucket_identity_namespace`),
// which manifests.BucketIdentityNamespace must equal, so no tfvar can move a trust elsewhere.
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
			"service_account": manifests.BucketIdentityServiceAccount(svc),
			"buckets":         buckets,
		}
	}
	return out
}

// secretEnvBindingsTfvar builds the `secret_env_bindings` tfvar (infra/templates/project/{aws,azure}/
// secret_env_identity.tf, #10684): rendered service name → {service_account, secrets: [store name]}.
// The ServiceAccount is the service's one identity (the bucket one), and the names come from
// manifests.SecretEnvServices — the function the renderer checks the identity output against — so the
// grant and the SecretStore cannot disagree. Empty when no service has a secret variable.
//
// The cloud is a parameter, not read from config, because each provider calls this for itself.
func secretEnvBindingsTfvar(config *types.ProjectConfig, cloud string) map[string]interface{} {
	out := map[string]interface{}{}
	for svc, names := range manifests.SecretEnvServices(config.Services, config.EnvironmentID, cloud) {
		secrets := make([]interface{}, len(names))
		for i, n := range names {
			secrets[i] = n
		}
		out[svc] = map[string]interface{}{
			"service_account": manifests.BucketIdentityServiceAccount(svc),
			"secrets":         secrets,
		}
	}
	return out
}
