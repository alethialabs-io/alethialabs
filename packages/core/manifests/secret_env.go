// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// This file renders a service's secret environment variables (GP-D1-07, #10684).
//
// The design holds only a REFERENCE per variable (types.ServiceSecretEnvVar{Name, Ref}); the value is
// written by the console, keyless, straight into the cloud's secret store, and never reaches the design,
// the config snapshot, tofu or this renderer. What this file emits, per service that has secret
// variables, is:
//
//	a namespaced SecretStore  `<service>-secret-env` that authenticates as the service's OWN
//	                          ServiceAccount (the per-service identity bucket_identity.go also uses),
//	                          never as the shared ClusterSecretStore's controller identity;
//	an ExternalSecret         `<service>-secret-env` that copies exactly the service's variables from
//	                          that store into a Secret of the same name;
//	secretKeyRef env          on the pod, one per variable, into that Secret.
//
// LEAST PRIVILEGE. The identity's cloud grant names exactly the store entries listed for the service in
// the `secret_env_bindings` tfvar (infra/templates/project/{aws,azure}/secret_env_identity.tf), and the
// SecretStore can be used only from the service's namespace with the service's ServiceAccount. A
// service therefore cannot read another service's variable even if its ExternalSecret named it.
//
// NEVER A DANGLING REFERENCE. Every secretKeyRef is emitted together with the ExternalSecret that writes
// its key, or not at all. The whole secret wiring of a service is omitted and the reason reported when:
// the cloud builds no store (Hetzner, GCP, Alibaba: types.DesignFieldUnavailableReason), the render has
// no environment id, a reference is not the service's own (SecretEnvRef), or the identity output does
// not carry the service's identity with every one of its secrets granted (the template has not been
// applied yet). Plan-time, cloud.ValidateConfig refuses the same cases with a sentence.
//
// INERT FOR EVERY EXISTING DESIGN. A service with no secret variable takes none of these paths: its
// render, its ServiceAccount and the tfvars are byte-identical to before (TestRenderSnapshot).
package manifests

import (
	"crypto/md5" //nolint:gosec // a fixed-width path token shared with SQL, not a security control
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"text/template"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

const (
	// SecretEnvStoreAWS and SecretEnvStoreAzure are the store vocabulary of the console's
	// service_secret_env table (apps/console/lib/db/schema/service-secret-env.ts, SECRET_ENV_STORES).
	SecretEnvStoreAWS   = "aws_secrets_manager"
	SecretEnvStoreAzure = "azure_key_vault"

	// secretEnvObjectSuffix names the SecretStore, the ExternalSecret and the Secret of one service.
	secretEnvObjectSuffix = "-secret-env"
)

// secretEnvStoreByProvider is the set of clouds that build a secret-variable store, and which one.
// Hetzner's in-cluster Vault is not here: it has no per-service authentication and no keyless writer
// (types.DesignContractFields, `secret_env`).
var secretEnvStoreByProvider = map[string]string{providerAWS: SecretEnvStoreAWS, providerAzure: SecretEnvStoreAzure}

// SecretEnvStoreFor returns the store a cloud keeps secret variables in, or "" when it builds none.
func SecretEnvStoreFor(provider string) string { return secretEnvStoreByProvider[provider] }

// SecretEnvObjectName is the name of a service's SecretStore, ExternalSecret and Secret.
func SecretEnvObjectName(service string) string { return RenderedName(service) + secretEnvObjectSuffix }

// md5Hex is the lower-case hex md5 of s: the path token the database uses (SQL md5()).
func md5Hex(s string) string {
	sum := md5.Sum([]byte(s)) //nolint:gosec // see the import
	return hex.EncodeToString(sum[:])
}

// SecretEnvRef is the store name of one variable, exactly as the database computes the generated
// `ref` column (SECRET_ENV_REF_SQL): the raw service name and, on Key Vault, the variable name enter as
// md5 tokens. TestSecretEnvRefMatchesTheDatabase pins the two together. "" for an unknown store.
func SecretEnvRef(store, environmentID, service, variable string) string {
	switch store {
	case SecretEnvStoreAzure:
		return "alethia-" + strings.ReplaceAll(environmentID, "-", "") + "-" + md5Hex(service) + "-" + md5Hex(variable)
	case SecretEnvStoreAWS, "vault":
		return "alethia/" + environmentID + "/" + md5Hex(service) + "/" + variable
	}
	return ""
}

// SecretEnvServices returns, per rendered service name, the sorted store names of the service's secret
// variables on this cloud: what the provider writes into the `secret_env_bindings` tfvar and what the
// renderer expects the identity output to grant. Empty when the cloud builds no store, the environment
// id is unknown, or no service has a secret variable, so an existing project's tfvars do not change.
// A variable whose reference is not the service's own is left out (the renderer and the plan refuse it).
func SecretEnvServices(services []types.ProjectServiceConfig, environmentID, provider string) map[string][]string {
	out := map[string][]string{}
	store := SecretEnvStoreFor(provider)
	if store == "" || environmentID == "" {
		return out
	}
	for _, s := range services {
		var names []string
		for _, v := range s.SecretEnv {
			if ref := SecretEnvRef(store, environmentID, s.Name, v.Name); ref == v.Ref {
				names = append(names, ref)
			}
		}
		if len(names) > 0 {
			sort.Strings(names)
			out[RenderedName(s.Name)] = names
		}
	}
	return out
}

// secretEnvIdentity is the part of a service's `bucket_binding_identities` record the secret wiring
// reads. Identifiers only.
type secretEnvIdentity struct {
	RoleARN  string   `json:"role_arn"`
	Region   string   `json:"region"`
	ClientID string   `json:"client_id"`
	TenantID string   `json:"tenant_id"`
	VaultURI string   `json:"vault_uri"`
	Secrets  []string `json:"secrets"`
}

// azureVaultURIRe is a Key Vault URI as the azurerm provider reports it.
var azureVaultURIRe = regexp.MustCompile(`^https://[a-zA-Z0-9-]{3,24}\.vault\.azure\.net/?$`)

// secretEnvStoreSpec is what the SecretStore of one service needs.
type secretEnvStoreSpec struct {
	Provider       string
	ServiceAccount string
	Region         string // AWS
	VaultURI       string // Azure
	TenantID       string // Azure
	Entries        []secretEnvEntry
}

// secretEnvEntry is one variable: its name in the pod and its name in the store.
type secretEnvEntry struct {
	Env string
	Ref string
}

// secretEnvResolution is what a service's secret variables add to its pod.
type secretEnvResolution struct {
	secretEnv     []AppSecretEnv
	store         *secretEnvStoreSpec
	saName        string
	saAnnotations map[string]string
	saLabels      map[string]string
	podLabels     map[string]string
	unresolved    []string
}

// resolveSecretEnv wires every secret variable of one service, all or nothing. It returns the zero
// resolution for a service with none.
func resolveSecretEnv(s types.ProjectServiceConfig, opts Options) secretEnvResolution {
	if len(s.SecretEnv) == 0 {
		return secretEnvResolution{}
	}
	fail := func(why string) secretEnvResolution {
		return secretEnvResolution{unresolved: []string{fmt.Sprintf(
			"secret environment variables of %s: %s — none is set on the pod (fail-closed)", s.Name, why)}}
	}
	store := SecretEnvStoreFor(opts.Provider)
	if store == "" {
		reason := types.DesignFieldUnavailableReason("service", "secret_env", types.CloudProvider(opts.Provider))
		if reason == "" {
			reason = fmt.Sprintf("%s builds no secret store for them", opts.Provider)
		}
		return fail(reason)
	}
	for _, b := range s.Bindings {
		if KeylessDBTarget(b.Target, opts.Databases) {
			return fail("the service also binds a keyless database, whose identity uses a fixed ServiceAccount, and a pod runs as one ServiceAccount")
		}
	}
	if opts.EnvironmentID == "" {
		return fail("the render does not know the environment, so it cannot name the store entries")
	}
	if opts.Namespace != "" && opts.Namespace != BucketIdentityNamespace {
		return fail(fmt.Sprintf("the service identity trusts a ServiceAccount in namespace %q, and this render is into %q", BucketIdentityNamespace, opts.Namespace))
	}
	entries := make([]secretEnvEntry, 0, len(s.SecretEnv))
	seen := map[string]bool{}
	for _, v := range s.SecretEnv {
		if !envNameRe.MatchString(v.Name) || seen[v.Name] {
			return fail(fmt.Sprintf("variable %q is not a valid, unique environment variable name", v.Name))
		}
		seen[v.Name] = true
		want := SecretEnvRef(store, opts.EnvironmentID, s.Name, v.Name)
		if v.Ref != want {
			return fail(fmt.Sprintf("the reference of %s is not this service's own store entry", v.Name))
		}
		entries = append(entries, secretEnvEntry{Env: v.Name, Ref: want})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Env < entries[j].Env })
	id, err := secretEnvIdentityFor(opts, s.Name)
	if err != nil {
		return fail(err.Error())
	}
	granted := map[string]bool{}
	for _, n := range id.Secrets {
		granted[n] = true
	}
	for _, e := range entries {
		if !granted[e.Ref] {
			return fail(fmt.Sprintf("the service's identity is not yet granted %s; apply the environment first", e.Env))
		}
	}
	sa := BucketIdentityServiceAccount(s.Name)
	r := secretEnvResolution{
		saName: sa,
		store:  &secretEnvStoreSpec{Provider: opts.Provider, ServiceAccount: sa, Entries: entries},
	}
	switch opts.Provider {
	case providerAWS:
		r.saAnnotations = map[string]string{"eks.amazonaws.com/role-arn": id.RoleARN}
		r.store.Region = id.Region
	case providerAzure:
		r.saAnnotations = map[string]string{"azure.workload.identity/client-id": id.ClientID}
		r.saLabels = map[string]string{azureWorkloadIdentityLabel: "true"}
		r.podLabels = map[string]string{azureWorkloadIdentityLabel: "true"}
		r.store.VaultURI = strings.TrimSuffix(id.VaultURI, "/")
		r.store.TenantID = id.TenantID
	}
	secret := SecretEnvObjectName(s.Name)
	for _, e := range entries {
		r.secretEnv = append(r.secretEnv, AppSecretEnv{Env: e.Env, SecretName: secret, SecretKey: e.Env})
	}
	return r
}

// envNameRe is the environment-variable grammar (the design contract's envNameSchema).
var envNameRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,254}$`)

// secretEnvIdentityFor reads and checks one service's identity record for its secret variables.
func secretEnvIdentityFor(opts Options, service string) (secretEnvIdentity, error) {
	raw := opts.Outputs[BucketIdentityOutput]
	if raw == "" {
		return secretEnvIdentity{}, fmt.Errorf("the %s output is empty, so no service identity was built for this environment; apply the environment first", BucketIdentityOutput)
	}
	var all map[string]secretEnvIdentity
	if err := json.Unmarshal([]byte(raw), &all); err != nil {
		return secretEnvIdentity{}, fmt.Errorf("the %s output is not the JSON the template writes", BucketIdentityOutput)
	}
	id, ok := all[RenderedName(service)]
	if !ok {
		return secretEnvIdentity{}, fmt.Errorf("the %s output has no identity for service %q; apply the environment first", BucketIdentityOutput, RenderedName(service))
	}
	switch opts.Provider {
	case providerAWS:
		if !awsRoleARNRe.MatchString(id.RoleARN) || !awsRegionRe.MatchString(id.Region) {
			return secretEnvIdentity{}, fmt.Errorf("service %q's identity has no valid role ARN or region", RenderedName(service))
		}
	case providerAzure:
		if !azureGUIDRe.MatchString(id.ClientID) || !azureGUIDRe.MatchString(id.TenantID) || !azureVaultURIRe.MatchString(id.VaultURI) {
			return secretEnvIdentity{}, fmt.Errorf("service %q's identity has no valid client id, tenant or Key Vault", RenderedName(service))
		}
	}
	return id, nil
}

// mergeSecretEnvResolution folds a service's secret wiring into its binding wiring. Both use the
// service's one identity, so a bucket-bound service's ServiceAccount is the same one. A service whose
// pod already runs as ANOTHER ServiceAccount (a keyless database binding's) cannot also take this one:
// its secret wiring is omitted and reported, never half-applied.
func mergeSecretEnvResolution(r *bindingResolution, sec secretEnvResolution, serviceName string) *secretEnvStoreSpec {
	r.unresolved = append(r.unresolved, sec.unresolved...)
	if sec.store == nil {
		return nil
	}
	if r.saName != "" && r.saName != sec.saName {
		r.unresolved = append(r.unresolved, fmt.Sprintf(
			"secret environment variables of %s: the pod already runs as ServiceAccount %q for a keyless database binding, and a pod runs as one ServiceAccount — none is set on the pod (fail-closed)",
			serviceName, r.saName))
		return nil
	}
	r.saName = sec.saName
	r.saAnnotations = mergeStringMaps(r.saAnnotations, sec.saAnnotations)
	r.saLabels = mergeStringMaps(r.saLabels, sec.saLabels)
	r.podLabels = mergeStringMaps(r.podLabels, sec.podLabels)
	r.secretEnv = append(r.secretEnv, sec.secretEnv...)
	return sec.store
}

// mergeStringMaps returns a with b's keys added (b wins), or nil when both are empty.
func mergeStringMaps(a, b map[string]string) map[string]string {
	if len(a) == 0 && len(b) == 0 {
		return a
	}
	out := make(map[string]string, len(a)+len(b))
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		out[k] = v
	}
	return out
}

// secretEnvTmpl renders a service's SecretStore and ExternalSecret (ESO v1beta1, the 0.9.20 pin; see
// externalSecretTmpl). Every value is checked before it reaches here; strings are quoted anyway.
var secretEnvTmpl = template.Must(template.New("secretenv").Parse(`apiVersion: external-secrets.io/v1beta1
kind: SecretStore
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/name: {{ .Name }}
    app.kubernetes.io/managed-by: alethia
spec:
  provider:
{{- if eq .Spec.Provider "aws" }}
    aws:
      service: SecretsManager
      region: {{ printf "%q" .Spec.Region }}
      auth:
        jwt:
          serviceAccountRef:
            name: {{ .Spec.ServiceAccount }}
{{- else }}
    azurekv:
      authType: WorkloadIdentity
      vaultUrl: {{ printf "%q" .Spec.VaultURI }}
      tenantId: {{ printf "%q" .Spec.TenantID }}
      serviceAccountRef:
        name: {{ .Spec.ServiceAccount }}
{{- end }}
---
apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata:
  name: {{ .Name }}
  namespace: {{ .Namespace }}
  labels:
    app.kubernetes.io/name: {{ .Name }}
    app.kubernetes.io/managed-by: alethia
spec:
  refreshInterval: 1h
  secretStoreRef:
    name: {{ .Name }}
    kind: SecretStore
  target:
    name: {{ .Name }}
    creationPolicy: Owner
  data:
{{- range .Spec.Entries }}
    - secretKey: {{ .Env }}
      remoteRef:
        key: {{ printf "%q" .Ref }}
{{- end }}
`))

// secretEnvRefRe is every shape SecretEnvRef produces; a reference outside it is not rendered.
var secretEnvRefRe = regexp.MustCompile(`^(alethia/[0-9a-f-]{36}/[0-9a-f]{32}/[A-Za-z_][A-Za-z0-9_]{0,254}|alethia-[0-9a-f]{32}-[0-9a-f]{32}-[0-9a-f]{32})$`)

// renderSecretEnvObjects renders the SecretStore and the ExternalSecret of one app's secret variables.
func renderSecretEnvObjects(a App) (string, error) {
	spec := a.SecretEnvStore
	for _, e := range spec.Entries {
		if !envNameRe.MatchString(e.Env) || !secretEnvRefRe.MatchString(e.Ref) {
			return "", fmt.Errorf("render %s: secret variable %q has no valid store reference", a.Name, e.Env)
		}
	}
	var buf strings.Builder
	err := secretEnvTmpl.Execute(&buf, struct {
		Name      string
		Namespace string
		Spec      *secretEnvStoreSpec
	}{Name: a.Name + secretEnvObjectSuffix, Namespace: a.Namespace, Spec: spec})
	if err != nil {
		return "", fmt.Errorf("render %s: %w", a.Name, err)
	}
	return buf.String(), nil
}
