// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// This file renders the workload half of a bucket binding (#10824): a service bound to a bucket runs
// as its OWN ServiceAccount, and that ServiceAccount is the only thing the cloud identity trusts. The
// pod holds no key. What it receives is the bucket's name (and the region or the account name) as
// plain env; the SDK's default credential chain does the rest.
//
//	AWS    the ServiceAccount is annotated `eks.amazonaws.com/role-arn` with the service's own role
//	       (infra/templates/project/aws/bucket_identity.tf). The role trusts exactly
//	       system:serviceaccount:<namespace>:<service>-bucket, so no other pod can assume it.
//	Azure  the ServiceAccount is annotated `azure.workload.identity/client-id` with the service's own
//	       managed identity and labelled for workload identity, and the POD carries
//	       `azure.workload.identity/use: "true"` (the webhook keys on the pod, as keyless_azure.go
//	       records). The identity's federated credential names the same literal subject.
//
// Everything is read from ONE tofu output, `bucket_binding_identities` (a JSON string, because the
// provisioner keeps only string outputs), and fails CLOSED: a service whose identity is missing from
// it, or whose values do not parse, gets no bucket env and no ServiceAccount, and the reason is
// reported. It never falls back to the pod's default identity, the node's role or a storage key.
//
// Hetzner, GCP and Alibaba build no identity: bucketBindingUnavailable (bindings.go) carries each
// cloud's sentence and the plan refuses the binding there.
package manifests

import (
	"encoding/json"
	"fmt"
	"regexp"
	"sort"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

const (
	// BucketIdentityNamespace is the namespace a bucket-bound service runs in, and so the namespace of
	// the subject its identity trusts. It is the provisioner's app namespace; a render into any other
	// namespace is refused (the identity would trust a ServiceAccount the pod is not). The AWS and
	// Azure templates fix the same value as `local.bucket_identity_namespace`;
	// TestBucketIdentityNamespaceMatchesTheTemplates holds the two together.
	BucketIdentityNamespace = "default"

	// BucketIdentityOutput is the tofu output carrying every bucket identity of the environment.
	BucketIdentityOutput = "bucket_binding_identities"

	// BucketAccessReadWrite is the only access level a binding asks for today: the binding carries no
	// access field yet, and the golden app puts, gets and deletes. The templates also accept `read`.
	BucketAccessReadWrite = "read-write"

	// bucketIdentitySASuffix names a service's bucket ServiceAccount: `<rendered service>-bucket`.
	bucketIdentitySASuffix = "-bucket"
)

// bucketIdentityBuilt is the set of clouds whose templates build a per-service bucket identity.
var bucketIdentityBuilt = map[string]bool{providerAWS: true, providerAzure: true}

// BucketIdentityBuilt reports whether this cloud builds a per-service bucket identity, so a bucket
// binding can be served there.
func BucketIdentityBuilt(provider string) bool { return bucketIdentityBuilt[provider] }

// BucketIdentityServiceAccount is the ServiceAccount a bucket-bound service runs as. One per service,
// so the identity's trust names exactly one workload.
func BucketIdentityServiceAccount(service string) string {
	return RenderedName(service) + bucketIdentitySASuffix
}

// isFirstClassBucket reports whether a binding targets a bucket the project template builds (not a
// bring-your-own module output).
func isFirstClassBucket(b types.ServiceBinding) bool {
	return b.Target.Kind == bindingKindBucket && b.Target.Address == ""
}

// BucketBoundServices returns, per rendered service name, the sorted names of the buckets it is bound
// to. Services with no bucket binding are absent, so an empty map means "build nothing". This is what
// the provider writes into the `bucket_bindings` tfvar, and what the renderer expects to find in the
// output — one function, so the two cannot disagree about which services have an identity.
func BucketBoundServices(services []types.ProjectServiceConfig) map[string][]string {
	out := map[string][]string{}
	for _, s := range services {
		seen := map[string]bool{}
		for _, b := range s.Bindings {
			if isFirstClassBucket(b) && b.Target.Name != "" && !seen[b.Target.Name] {
				seen[b.Target.Name] = true
				out[RenderedName(s.Name)] = append(out[RenderedName(s.Name)], b.Target.Name)
			}
		}
		if names, ok := out[RenderedName(s.Name)]; ok {
			sort.Strings(names)
		}
	}
	return out
}

// bucketIdentityRecord is one service's entry in the output. AWS fills RoleARN and Region, Azure
// ClientID and Account; Buckets maps the design's bucket name to the cloud's bucket (AWS) or
// container (Azure) name. Identifiers only — nothing here is a credential.
type bucketIdentityRecord struct {
	RoleARN  string            `json:"role_arn"`
	Region   string            `json:"region"`
	ClientID string            `json:"client_id"`
	Account  string            `json:"account"`
	Buckets  map[string]string `json:"buckets"`
}

// The shapes each value must have before it is written into a manifest. A value that does not match
// is not rendered, so an output can never smuggle YAML or a template into the pod spec.
var (
	awsRoleARNRe        = regexp.MustCompile(`^arn:aws[a-z-]*:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_-]{1,64}$`)
	awsRegionRe         = regexp.MustCompile(`^[a-z]{2}(-[a-z]+)+-[0-9]$`)
	s3BucketNameRe      = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)
	azureGUIDRe         = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	azureAccountRe      = regexp.MustCompile(`^[a-z0-9]{3,24}$`)
	azureContainerRe    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`)
	bucketEnvConvention = map[string]string{providerAWS: "S3_BUCKET", providerAzure: "AZURE_STORAGE_CONTAINER"}
)

// bucketIdentityFor reads and checks one service's record from the output.
func bucketIdentityFor(opts Options, service string) (bucketIdentityRecord, error) {
	raw := opts.Outputs[BucketIdentityOutput]
	if raw == "" {
		return bucketIdentityRecord{}, fmt.Errorf("the %s output is empty, so no bucket identity was built for this environment", BucketIdentityOutput)
	}
	var all map[string]bucketIdentityRecord
	if err := json.Unmarshal([]byte(raw), &all); err != nil {
		return bucketIdentityRecord{}, fmt.Errorf("the %s output is not the JSON the template writes", BucketIdentityOutput)
	}
	rec, ok := all[RenderedName(service)]
	if !ok {
		return bucketIdentityRecord{}, fmt.Errorf("the %s output has no identity for service %q", BucketIdentityOutput, RenderedName(service))
	}
	switch opts.Provider {
	case providerAWS:
		if !awsRoleARNRe.MatchString(rec.RoleARN) || !awsRegionRe.MatchString(rec.Region) {
			return bucketIdentityRecord{}, fmt.Errorf("service %q's bucket identity has no valid role ARN or region", RenderedName(service))
		}
	case providerAzure:
		if !azureGUIDRe.MatchString(rec.ClientID) || !azureAccountRe.MatchString(rec.Account) {
			return bucketIdentityRecord{}, fmt.Errorf("service %q's bucket identity has no valid client id or storage account", RenderedName(service))
		}
	default:
		return bucketIdentityRecord{}, fmt.Errorf("%s builds no bucket identity", opts.Provider)
	}
	return rec, nil
}

// validBucketName checks a cloud bucket (AWS) or container (Azure) name before it is rendered.
func validBucketName(provider, name string) bool {
	if provider == providerAzure {
		return azureContainerRe.MatchString(name)
	}
	return s3BucketNameRe.MatchString(name)
}

// bucketResolution is what a service's bucket bindings add to its pod.
type bucketResolution struct {
	env           []types.ServiceEnvVar
	conventional  []types.ServiceEnvVar // added only when the service does not set the name itself
	saName        string
	saAnnotations map[string]string
	saLabels      map[string]string
	podLabels     map[string]string
	unresolved    []string
}

// resolveBucketBindings wires every first-class bucket binding of one service, all at once: one
// identity per service covers all its buckets. It returns the zero resolution when the service has
// none. On any failure the WHOLE bucket wiring is omitted and reported — a pod with a bucket name and
// no identity would reach for whatever credential the node offers.
func resolveBucketBindings(serviceName string, opts Options, bindings []types.ServiceBinding) bucketResolution {
	var r bucketResolution
	var bound []types.ServiceBinding
	for _, b := range bindings {
		if isFirstClassBucket(b) {
			bound = append(bound, b)
		}
	}
	if len(bound) == 0 {
		return r
	}
	fail := func(why string) bucketResolution {
		return bucketResolution{unresolved: []string{fmt.Sprintf(
			"bucket binding(s) of %s: %s — no bucket env and no bucket identity rendered (fail-closed)", serviceName, why)}}
	}
	if !BucketIdentityBuilt(opts.Provider) {
		return fail(bucketUnavailableReason(opts.Provider))
	}
	if opts.Namespace != "" && opts.Namespace != BucketIdentityNamespace {
		return fail(fmt.Sprintf("the bucket identity trusts a ServiceAccount in namespace %q, and this render is into %q", BucketIdentityNamespace, opts.Namespace))
	}
	rec, err := bucketIdentityFor(opts, serviceName)
	if err != nil {
		return fail(err.Error())
	}
	names := map[string]string{}
	for _, b := range bound {
		name := rec.Buckets[b.Target.Name]
		if !validBucketName(opts.Provider, name) {
			return fail(fmt.Sprintf("the identity carries no valid name for bucket %q", b.Target.Name))
		}
		names[b.Target.Name] = name
		for _, inj := range b.Inject {
			if inj.From != types.ServiceBindingFacetEndpoint {
				r.unresolved = append(r.unresolved, fmt.Sprintf(
					"binding facet %q (env %s) for %s→bucket/%s: %s — env omitted",
					inj.From, inj.Env, serviceName, b.Target.Name, bucketFacetOnlyEndpoint))
				continue
			}
			r.env = append(r.env, types.ServiceEnvVar{Name: inj.Env, Value: name})
		}
	}
	r.saName = BucketIdentityServiceAccount(serviceName)
	switch opts.Provider {
	case providerAWS:
		r.saAnnotations = map[string]string{"eks.amazonaws.com/role-arn": rec.RoleARN}
		r.conventional = append(r.conventional, types.ServiceEnvVar{Name: "AWS_REGION", Value: rec.Region})
	case providerAzure:
		r.saAnnotations = map[string]string{"azure.workload.identity/client-id": rec.ClientID}
		r.saLabels = map[string]string{azureWorkloadIdentityLabel: "true"}
		r.podLabels = map[string]string{azureWorkloadIdentityLabel: "true"}
		r.conventional = append(r.conventional, types.ServiceEnvVar{Name: "AZURE_STORAGE_ACCOUNT", Value: rec.Account})
	}
	// The name the cloud's SDK examples (and the golden app) read, when it is unambiguous: one bucket.
	if len(names) == 1 {
		for _, n := range names {
			r.conventional = append(r.conventional, types.ServiceEnvVar{Name: bucketEnvConvention[opts.Provider], Value: n})
		}
	}
	return r
}

// bucketFacetOnlyEndpoint is why a bucket binding hands over its name only: the identity IS the
// credential, so there is no username, password or connection string to inject.
const bucketFacetOnlyEndpoint = "a bucket binding hands the service the bucket's name (the endpoint facet) and nothing else; the service's own identity is its credential, so there is no key to inject"

// BucketBindingProblems returns the plan-time refusals for bucket bindings that the per-facet table
// cannot see, on a cloud that builds bucket identities: a binding to a bucket the design does not
// hold, and a service that also binds a keyless database (its pod can run as only one ServiceAccount,
// and the keyless identity's is fixed). Each is one sentence naming the service and the bucket.
func BucketBindingProblems(provider string, services []types.ProjectServiceConfig, buckets []types.ProjectStorageBucketConfig, dbs []types.ProjectDatabaseConfig) []BindingProblem {
	if !BucketIdentityBuilt(provider) {
		return nil
	}
	have := map[string]bool{}
	for _, b := range buckets {
		have[b.Name] = true
	}
	var out []BindingProblem
	for _, s := range services {
		keyless := false
		for _, b := range s.Bindings {
			if KeylessDBTarget(b.Target, dbs) {
				keyless = true
			}
		}
		for _, b := range s.Bindings {
			if !isFirstClassBucket(b) {
				continue
			}
			switch {
			case !have[b.Target.Name]:
				out = append(out, BindingProblem{Service: s.Name, Target: b.Target, Refuse: true,
					Reason: fmt.Sprintf("The design has no bucket named %q. Bind the service to one of the project's buckets", b.Target.Name)})
			case keyless:
				out = append(out, BindingProblem{Service: s.Name, Target: b.Target, Refuse: true,
					Reason: "A service cannot bind a bucket and a keyless (IAM-auth) database together yet: its pod runs as one ServiceAccount, and the keyless database identity uses a fixed one. Bind the database with a password, or move the bucket access to another service"})
			}
		}
	}
	return out
}
