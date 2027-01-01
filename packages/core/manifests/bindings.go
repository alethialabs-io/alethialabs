// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// This file holds the binding half of the renderer: how a service's bindings resolve into env vars,
// secret references and keyless decisions, and which tofu output holds each facet. Split out of
// generate.go by the beta seams change (#10663) so the bindings lane owns it alone; nothing here
// changed in the move except that CredentialSecretOutputKey came over from provisioner/manifests_gen.go.

package manifests

import (
	"fmt"
	"net/url"
	"regexp"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// SecretStoreRef is the pluggable secret store that materializes one project secret: the ESO
// ClusterSecretStore name (secretstore-<slug>) and the remoteRef property the value lives under
// ("value" for a Vault-KV-compatible store; "" for Doppler, which is flat). StoreName == "" means no
// readable store (a native/excluded provider) — a secret-kind binding to it stays fail-closed.
type SecretStoreRef struct {
	StoreName     string
	ValueProperty string
}

// bindingKindBucket is the bucket binding target. It is a literal until the service_binding_kind enum
// gains the value and gen:go-enums emits ServiceBindingKindBucket with the same string (#10683).
const bindingKindBucket = types.ServiceBindingKind("bucket")

// bindingSurface is how a binding to one first-class resource kind resolves on one cloud: which tofu
// output carries each plain facet, which output names the secret-store secret holding its
// credentials, and how a connection string is spelled. It is the ONE table every binding path reads —
// the renderer (resolveBindings), the ExternalSecret lane (CredentialSecretOutputKey,
// ConnectionStringTemplate) and the plan-time gate (BindingFacetProblem) — so the plan cannot promise
// a facet the render then leaves out, and the render cannot reference a Secret the ExternalSecret lane
// never writes (service ledger D5).
//
// Every field is an output NAME or a literal; no value is held here.
type bindingSurface struct {
	// endpointKey is the output holding the resource's host name or address.
	endpointKey string
	// portKey is the output holding the port; "" → defaultPort.
	portKey string
	// defaultPort is the port when portKey is "" or its output is empty.
	defaultPort string
	// databaseKey is the output holding the database name (database kind only).
	databaseKey string
	// credentialKey is the output holding the NAME of the secret-store secret whose JSON carries
	// `username` and `password`. "" → this cloud hands no credential for the kind to a workload.
	credentialKey string
	// inCluster marks a cloud whose data services run inside the cluster (Hetzner): the port is
	// conventional, and nothing else resolves yet (#10683 follow-up FU-1).
	inCluster bool
	// scheme is the connection-string scheme ("postgresql", "mysql", "rediss"); "" → none composed.
	scheme string
	// query is appended to the connection string ("sslmode=require"); "" → none.
	query string
}

// Sentences a person reads when a binding cannot resolve. Each says what is missing and what to do.
const (
	hetznerDataBindingUnbuilt  = "On Hetzner the database and the cache run inside the cluster, and Alethia does not yet hand their address, database name or credentials to a service; only the port is set. Give the service its connection in its own configuration until Hetzner bindings are built"
	gcpCacheCredentialUnbuilt  = "Alethia does not hand a Memorystore cache's credentials to a service on Google Cloud yet. Inject only the endpoint and port from this binding"
	awsValkeyCredentialUnbuilt = "Alethia does not hand a Valkey cache's credentials to a service on AWS yet. Inject only the endpoint and port, or choose the Redis engine"
	cacheHasNoDatabaseName     = "A cache has no database name. Remove the \"database\" injection from this binding"
	valueFacetIsSecretOnly     = "The \"value\" facet belongs to a secret binding. Use endpoint, port, database, username, password or connection_string here"
)

// bucketBindingUnavailable says, per cloud, why a bucket binding cannot be handed to a service there.
// A bucket is reached with a cloud identity that can touch ONLY that bucket. AWS and Azure build one
// per service (bucket_identity.go, #10824) and are absent here; every other cloud refuses the binding
// rather than serve it with a node, account, provisioner or project credential, which would reach
// every bucket that credential can.
var bucketBindingUnavailable = map[string]string{
	string(types.CloudProviderHetzner): "Binding a bucket on Hetzner needs an Object Storage key limited to that bucket. Hetzner can limit a key to one bucket with a bucket policy, but a key can only be created by hand in the Hetzner Console, so Alethia cannot create one per service. Remove the binding to deploy now; Alethia never hands a service the project's own storage key",
	string(types.CloudProviderGcp):     "Binding a bucket is built for AWS and Azure, not for GCP yet.",
	string(types.CloudProviderAlibaba): "Binding a bucket is built for AWS and Azure, not for Alibaba Cloud yet.",
}

// bucketUnavailableReason returns bucketBindingUnavailable's sentence, with a generic one for a cloud
// the table does not name.
func bucketUnavailableReason(provider string) string {
	if r, ok := bucketBindingUnavailable[provider]; ok {
		return r
	}
	return "Binding a bucket is not built for this cloud. Remove the binding to deploy now"
}

// bindingSurfaceFor answers the table for one (provider, kind, engine). `engine` is the database's
// engine family ("postgres"/"mysql", "" → postgres) or the cache's engine ("redis"/"valkey", "" →
// redis). The second result is a sentence when the kind cannot bind on this cloud at all; a kind this
// table does not own (queue, secret) returns a zero surface and "".
func bindingSurfaceFor(provider string, kind types.ServiceBindingKind, engine string) (bindingSurface, string) {
	switch kind {
	case types.ServiceBindingKindDatabase:
		port, _ := enginePort(engine)
		scheme, query := "postgresql", "sslmode=require"
		if engine == engineMySQL {
			scheme, query = "mysql", ""
		}
		base := bindingSurface{defaultPort: port, scheme: scheme, query: query}
		switch provider {
		case string(types.CloudProviderAws):
			base.endpointKey, base.databaseKey, base.credentialKey = "rds_cluster_endpoint", "rds_database_name", "rds_master_credentials_secret_name"
			return base, ""
		case string(types.CloudProviderAzure):
			base.endpointKey, base.databaseKey, base.credentialKey = "azure_db_fqdn", "azure_db_name", "azure_db_credentials_secret_name"
			return base, ""
		case string(types.CloudProviderGcp):
			base.endpointKey, base.databaseKey, base.credentialKey = "cloud_sql_ip", "cloud_sql_database", "cloud_sql_credentials_secret"
			return base, ""
		case string(types.CloudProviderHetzner):
			return bindingSurface{defaultPort: port, inCluster: true}, ""
		}
	case types.ServiceBindingKindCache:
		switch provider {
		case string(types.CloudProviderAws):
			s := bindingSurface{endpointKey: "redis_primary_endpoint_address", defaultPort: "6379"}
			// ElastiCache runs with in-transit encryption and a password user of the user group; only the
			// Redis replication group writes that user's secret (Valkey serverless does not).
			if engine != string(types.CacheEngineValkey) {
				s.credentialKey, s.scheme = "redis_credentials_secret_name", "rediss"
			}
			return s, ""
		case string(types.CloudProviderAzure):
			// Azure Managed Redis is TLS-only on its single port (10000), not 6379.
			return bindingSurface{endpointKey: "azure_cache_hostname", portKey: "azure_cache_port", defaultPort: "10000", credentialKey: "azure_cache_credentials_secret_name", scheme: "rediss"}, ""
		case string(types.CloudProviderGcp):
			return bindingSurface{endpointKey: "memorystore_host", portKey: "memorystore_port", defaultPort: "6379"}, ""
		case string(types.CloudProviderHetzner):
			return bindingSurface{defaultPort: "6379", inCluster: true}, ""
		}
	case bindingKindBucket:
		// No table row: a bucket resolves through the service's own identity (bucket_identity.go),
		// not through an endpoint or credential output.
		if BucketIdentityBuilt(provider) {
			return bindingSurface{}, ""
		}
		return bindingSurface{}, bucketUnavailableReason(provider)
	case types.ServiceBindingKindQueue, types.ServiceBindingKindSecret:
		// Not this table's: queues and project secrets resolve through their own lanes.
	}
	return bindingSurface{}, ""
}

// CredentialSecretOutputKey maps a (provider, binding kind) to the tofu output holding the NAME of the
// secret-store secret with the resource's credentials — the ExternalSecret RemoteKey source. "" → this
// cloud provisions no such secret for the kind, so RenderExternalSecret reports the facet unsatisfiable
// and resolveBindings renders no secretKeyRef for it (never a reference to a Secret nobody writes).
// Before #10683 it ignored the provider and answered the AWS output on every cloud, which is how an
// Azure or GCP database binding came to reference a Secret that never existed (service ledger D5).
// The engine is not needed: every engine of a kind shares one credential output per cloud.
func CredentialSecretOutputKey(provider, kind string) string {
	s, _ := bindingSurfaceFor(provider, types.ServiceBindingKind(kind), "")
	return s.credentialKey
}

// endpointOutputKey maps a (provider, backing-kind) to the tofu output holding that resource's
// connection endpoint in Alethia's own per-cloud project templates. "" → no endpoint output for
// that pair, so resolveBindings reports the facet unresolvable + omits it (fail-closed, #710) rather
// than injecting an empty endpoint. The template provisions a SINGLE db/cache per env today, so the
// binding's target NAME doesn't yet disambiguate (a multi-resource infra lane will add that).
func endpointOutputKey(provider, kind string) string {
	s, _ := bindingSurfaceFor(provider, types.ServiceBindingKind(kind), "")
	return s.endpointKey
}

// defaultPort is the conventional port for a backing kind when the cloud's table names none. A
// database's port depends on its ENGINE (MySQL 3306, Postgres 5432); `engine` is ignored for the
// other kinds; empty means postgres. The BYO-chart lane uses it directly; first-class bindings go
// through bindingPort, which knows that Azure Managed Redis listens on 10000.
func defaultPort(kind, engine string) string {
	switch kind {
	case "database":
		port, _ := enginePort(engine)
		return port
	case "cache":
		return "6379"
	case "queue":
		return "5672"
	default:
		return ""
	}
}

// bindingPort is a first-class target's port on this cloud: the port output when the table names one
// and it resolved, else the table's default, else the kind's conventional port.
func bindingPort(opts Options, s bindingSurface, kind, engine string) string {
	if s.portKey != "" && opts.Outputs[s.portKey] != "" {
		return opts.Outputs[s.portKey]
	}
	if s.defaultPort != "" {
		return s.defaultPort
	}
	return defaultPort(kind, engine)
}

// hostRe is what a host or address output must look like before it is written into a connection
// string template. An output that fails it is not composed (the facet fails closed), so nothing an
// output holds can reach the ESO template engine as template syntax.
var hostRe = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$`)

// dbNameRe is the same guard for a database name.
var dbNameRe = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// portRe guards a port.
var portRe = regexp.MustCompile(`^[0-9]{1,5}$`)

// ConnectionStringTemplate returns the ESO template (engine v2) that composes a first-class target's
// connection string from the secret's `username` and `password` and the resolved host, port and
// database — or "" when this cloud composes none, or an output it needs is missing or malformed. The
// credentials stay in the secret store and in the in-cluster Secret: the template carries only their
// names. Shared by resolveBindings (whether to reference the key) and the ExternalSecret lane (what
// to write), so the two agree.
func ConnectionStringTemplate(provider string, t types.ServiceBindingTarget, outputs map[string]string, dbs []types.ProjectDatabaseConfig) string {
	if t.Address != "" {
		return "" // a BYO-IaC module exports no connection string contract
	}
	engine := ""
	if t.Kind == types.ServiceBindingKindDatabase {
		engine = dbEngineForName(dbs, t.Name)
	}
	s, reason := bindingSurfaceFor(provider, t.Kind, engine)
	if reason != "" || s.scheme == "" || s.credentialKey == "" || outputs[s.credentialKey] == "" {
		return ""
	}
	host := outputs[s.endpointKey]
	port := bindingPort(Options{Outputs: outputs}, s, string(t.Kind), engine)
	if !hostRe.MatchString(host) || !portRe.MatchString(port) {
		return ""
	}
	out := s.scheme + "://{{ .username | urlquery }}:{{ .password | urlquery }}@" + host + ":" + port
	if t.Kind == types.ServiceBindingKindDatabase {
		name := outputs[s.databaseKey]
		if !dbNameRe.MatchString(name) {
			return ""
		}
		out += "/" + name
	}
	if s.query != "" {
		out += "?" + s.query
	}
	return out
}

// keylessConnectionString is a keyless database's connection string: the local auth proxy on the
// loopback, the cloud identity as the user and no password (the proxy authenticates upstream with a
// minted token). Plain text, because it holds no secret. "" when the user or database is unknown.
func keylessConnectionString(opts Options, t types.ServiceBindingTarget) string {
	// Only reached once the keyless sidecar was wired, i.e. on a live aws/azure/gcp database cell,
	// whose surface always has a scheme and a database-name output.
	engine := dbEngineForTarget(opts, t)
	s, _ := bindingSurfaceFor(opts.Provider, t.Kind, engine)
	user, _ := keylessDBUsername(opts.Provider, opts.Outputs)
	name := opts.Outputs[s.databaseKey]
	if user == "" || !dbNameRe.MatchString(name) {
		return ""
	}
	port, _ := enginePort(engine)
	u := url.URL{Scheme: s.scheme, User: url.User(user), Host: authProxyListenHost + ":" + port, Path: "/" + name}
	if engine != engineMySQL {
		u.RawQuery = "sslmode=disable" // loopback to the sidecar; the proxy speaks TLS upstream
	}
	return u.String()
}

// BindingFacetProblem says, before anything is provisioned, why one injected facet of a binding
// cannot reach the workload on this cloud — or "" when it can. It reads only the design (the same
// table the renderer reads), so the plan refuses exactly what the render would leave out. BYO-IaC
// targets, queues and project secrets are decided at render time by their own lanes and return "".
// `engine` is the database's engine family or the cache's engine; `keyless` is whether the bound
// database is marked iam_auth.
func BindingFacetProblem(provider string, t types.ServiceBindingTarget, facet types.ServiceBindingFacet, engine string, keyless bool) string {
	if t.Address != "" {
		return ""
	}
	switch t.Kind {
	case types.ServiceBindingKindDatabase, types.ServiceBindingKindCache, bindingKindBucket:
	case types.ServiceBindingKindQueue, types.ServiceBindingKindSecret:
		return ""
	default:
		return ""
	}
	s, reason := bindingSurfaceFor(provider, t.Kind, engine)
	if reason != "" {
		return reason
	}
	if t.Kind == bindingKindBucket {
		// A cloud that builds the identity hands over the bucket's name and nothing else.
		if facet == types.ServiceBindingFacetEndpoint {
			return ""
		}
		return bucketFacetOnlyEndpoint
	}
	if s.inCluster {
		// Hetzner: the port is set (the conventional one, as before #10683); every other facet is left
		// out and named. Reported, not refused — this design deployed before, and its pod now starts,
		// because the reference to a Secret nobody wrote is gone.
		if facet == types.ServiceBindingFacetPort {
			return ""
		}
		if facet == types.ServiceBindingFacetValue {
			return valueFacetIsSecretOnly
		}
		if facet == types.ServiceBindingFacetDatabase && t.Kind != types.ServiceBindingKindDatabase {
			return cacheHasNoDatabaseName
		}
		return hetznerDataBindingUnbuilt
	}
	if s.endpointKey == "" {
		// A cloud outside the beta table (Alibaba Cloud is parked, Civo is not a beta cloud): the
		// render reports each facet it cannot resolve, and this gate makes no promise either way.
		return ""
	}
	// A keyless database needs no cell check here: every cloud with a surface (aws, azure, gcp) has
	// both engines live in keylessCells, and the clouds whose cells are excluded (hetzner, alibaba)
	// returned above. The render still fails a keyless binding closed with the cell's own reason.
	switch facet {
	case types.ServiceBindingFacetEndpoint, types.ServiceBindingFacetPort:
		return ""
	case types.ServiceBindingFacetDatabase:
		if t.Kind != types.ServiceBindingKindDatabase {
			return cacheHasNoDatabaseName
		}
		return ""
	case types.ServiceBindingFacetUsername, types.ServiceBindingFacetPassword, types.ServiceBindingFacetConnectionString:
		if keyless {
			return "" // the proxy holds the credential; username and the loopback DSN are plain values
		}
		if s.credentialKey == "" {
			// Only two cells lack one: a Valkey cache on AWS and a Memorystore cache on GCP.
			if provider == string(types.CloudProviderAws) {
				return awsValkeyCredentialUnbuilt
			}
			return gcpCacheCredentialUnbuilt
		}
		return ""
	case types.ServiceBindingFacetValue:
		return valueFacetIsSecretOnly
	}
	return fmt.Sprintf("The facet %q is not one a binding can inject", facet)
}

// BindingProblem is one thing the plan-time gate reports: which binding, which env, why, and whether
// it refuses the plan.
//
// Refuse is set only for what no existing project can hold and no cloud can serve: a bucket binding
// (the target kind is not even storable yet, and serving it would need a broad credential). Every
// other problem is a WARNING printed in the plan — the design deployed before #10683, so refusing it
// would turn a working project's next plan red. The render omits the facet and names it either way.
type BindingProblem struct {
	Service string
	Target  types.ServiceBindingTarget
	Env     string
	Facet   types.ServiceBindingFacet
	Reason  string
	Refuse  bool
}

// Warning is the sentence the plan prints for a problem that does not refuse: what the service will
// not receive, and why.
func (p BindingProblem) Warning() string {
	return fmt.Sprintf("service %q will not receive %s (binding to %s %q, facet %s): %s",
		p.Service, p.Env, p.Target.Kind, p.Target.Name, p.Facet, p.Reason)
}

// BindingProblems runs BindingFacetProblem over every injection of every service in a design, in
// design order. A bucket binding with no injection is still reported: it would reach nothing.
func BindingProblems(provider string, services []types.ProjectServiceConfig, dbs []types.ProjectDatabaseConfig, caches []types.ProjectCacheConfig) []BindingProblem {
	var out []BindingProblem
	for _, svc := range services {
		for _, b := range svc.Bindings {
			engine, keyless := "", false
			switch b.Target.Kind {
			case types.ServiceBindingKindDatabase:
				engine = dbEngineForName(dbs, b.Target.Name)
				keyless = KeylessDBTarget(b.Target, dbs)
			case types.ServiceBindingKindCache:
				for _, c := range caches {
					if c.Name == b.Target.Name {
						engine = string(c.Engine)
					}
				}
			case types.ServiceBindingKindQueue, types.ServiceBindingKindSecret:
				// no engine: BindingFacetProblem leaves these kinds to their lanes
			}
			if len(b.Inject) == 0 && b.Target.Kind == bindingKindBucket && b.Target.Address == "" && !BucketIdentityBuilt(provider) {
				out = append(out, BindingProblem{Service: svc.Name, Target: b.Target, Reason: bucketUnavailableReason(provider), Refuse: true})
				continue
			}
			for _, inj := range b.Inject {
				if r := BindingFacetProblem(provider, b.Target, inj.From, engine, keyless); r != "" {
					out = append(out, BindingProblem{Service: svc.Name, Target: b.Target, Env: inj.Env, Facet: inj.From, Reason: r, Refuse: b.Target.Kind == bindingKindBucket})
				}
			}
		}
	}
	return out
}

// byoEndpointKey returns a BYO-IaC target's declared endpoint output name — the customer module
// output holding the resource's connection endpoint (#687). "" when the target is not BYO-IaC or
// declared no endpoint output, in which case the endpoint facet resolves fail-closed.
func byoEndpointKey(t types.ServiceBindingTarget) string {
	if t.Address == "" || t.OutputKeys == nil {
		return ""
	}
	return t.OutputKeys.Endpoint
}

// byoPortKey returns a BYO-IaC target's declared port output name, or "" (then defaultPort applies,
// as for a first-class target).
func byoPortKey(t types.ServiceBindingTarget) string {
	if t.Address == "" || t.OutputKeys == nil {
		return ""
	}
	return t.OutputKeys.Port
}

// ByoCredentialOutputKey returns a BYO-IaC target's declared master-credentials-secret output name
// — the ExternalSecret RemoteKey source (#687). "" when the target is not BYO-IaC or declared no
// credential-secret output. Shared by the render-bindings credential gate (resolveBindings) and the
// ExternalSecret RemoteKey (provisioner.writeBindingExternalSecrets) so the two lanes never disagree
// about whether a BYO-IaC credential facet is materializable.
func ByoCredentialOutputKey(t types.ServiceBindingTarget) string {
	if t.Address == "" || t.OutputKeys == nil {
		return ""
	}
	return t.OutputKeys.CredentialSecret
}

// byoCredentialSatisfiable reports whether a BYO-IaC target's credential facet can be materialized:
// the module exported a master-secret output that RESOLVES to a value in the deploy outputs, the
// cloud has an ESO ClusterSecretStore, and the facet maps to a property in that secret. It mirrors
// RenderExternalSecret's skip conditions exactly, so resolveBindings only emits a credential
// secretKeyRef when the ExternalSecret lane will actually materialize the Secret it points at.
func byoCredentialSatisfiable(opts Options, t types.ServiceBindingTarget, facet string) bool {
	key := ByoCredentialOutputKey(t)
	if key == "" || opts.Outputs[key] == "" {
		return false
	}
	if StoreNameFor(opts.Provider) == "" {
		return false
	}
	_, ok := facetProperty(opts.Provider, facet)
	return ok
}

// firstClassCredentialGap says why a first-class target's credential facet cannot be materialized on
// this cloud, or "" when the ExternalSecret lane will write it. It mirrors RenderExternalSecret's skip
// conditions exactly — store, RemoteKey, facet property or connection template — so resolveBindings
// references a Secret key only when that key will exist. Names only; never a value.
func firstClassCredentialGap(opts Options, s bindingSurface, t types.ServiceBindingTarget, facet string) string {
	if s.inCluster {
		return hetznerDataBindingUnbuilt
	}
	if s.credentialKey == "" {
		return fmt.Sprintf("%s provisions no credential secret for a %s that a service can read", providerLabel(opts.Provider), t.Kind)
	}
	// Every cloud with a credential output (aws, azure, gcp) has an ESO store (StoreNameFor);
	// TestBindings_CredentialCloudsHaveAStore holds that together, so no store check is needed here.
	if opts.Outputs[s.credentialKey] == "" {
		return fmt.Sprintf("the output %q is empty, so there is no credential secret to read", s.credentialKey)
	}
	if facet == string(types.ServiceBindingFacetConnectionString) {
		if ConnectionStringTemplate(opts.Provider, t, opts.Outputs, opts.Databases) == "" {
			return "the host, port or database name needed to compose the connection string is missing from the outputs"
		}
		return ""
	}
	if _, ok := facetProperty(opts.Provider, facet); !ok {
		return fmt.Sprintf("the credential secret has no %q", facet)
	}
	return ""
}

// providerLabel is how a render-time reason names a cloud.
func providerLabel(provider string) string {
	switch provider {
	case string(types.CloudProviderAws):
		return "AWS"
	case string(types.CloudProviderAzure):
		return "Azure"
	case string(types.CloudProviderGcp):
		return "Google Cloud"
	case string(types.CloudProviderHetzner):
		return "Hetzner"
	case string(types.CloudProviderAlibaba):
		return "Alibaba Cloud"
	case "":
		return "an unknown cloud"
	}
	return provider
}

// resolveBindings turns a service's W3 bindings into container env: non-secret facets
// (endpoint/port) as plain values resolved from the provision's tofu outputs, credential facets as
// secretKeyRef into the Secret the ExternalSecret lane materializes. It shares IsCredentialFacet +
// BindingSecretName (externalsecret.go) with #618 so the workload reads exactly the Secret #618
// creates — one source of truth, no drift. Pure — a map lookup, no I/O.
//
// Non-secret facets resolve FAIL-CLOSED (mirroring the credential lane's unsatisfiable-facet
// reporting in manifests_gen.go): a facet whose value can't be resolved — an unknown backing kind,
// a provider with no endpoint output for that kind (e.g. Hetzner's add-on data services), or a bound
// BYO-IaC resource whose customer-named outputs the template key map can't reach yet — is REPORTED in
// `unresolved`
// and its env var OMITTED, never injected empty. An empty endpoint would boot the workload pointed
// at nothing (a silent misconfig); an absent required env fails loudly instead.
// bindingResolution is resolveBindings' output: the env a service's bindings inject (plain +
// secretKeyRef), any keyless-DB auth sidecars/volumes to co-schedule, and the fail-closed
// `unresolved` report the caller surfaces (Deploy-tab warnings, #718).
type bindingResolution struct {
	env           []types.ServiceEnvVar
	secretEnv     []AppSecretEnv
	sidecars      []Sidecar
	volumes       []Volume
	saName        string            // keyless Workload-Identity KSA the pod must run as (overrides opts.ServiceAccount)
	saAnnotations map[string]string // rendered onto the emitted KSA (GCP GSA / Azure client-id)
	saLabels      map[string]string
	podLabels     map[string]string // stamped on the pod template (Azure WI webhook keys on the POD)
	// conventionalEnv are names a cloud SDK reads by convention (AWS_REGION, S3_BUCKET, …), added by
	// FromServices only where the service does not set the same name itself.
	conventionalEnv []types.ServiceEnvVar
	unresolved      []string
	keyless         []KeylessBindingDecision
}

// KeylessBindingStatus is what happened to one keyless database binding at render time. Two states,
// both of them a decision: the operator asked for keyless (`iam_auth`) and either got it, or got a
// reasoned refusal. There is deliberately no third "fell back to a password" state — that outcome is
// the defect #1510 removed, and adding a name for it here would make it representable again.
type KeylessBindingStatus string

const (
	// KeylessBindingWired — the auth proxy is in the pod and the workload holds no password.
	KeylessBindingWired KeylessBindingStatus = "wired"
	// KeylessBindingFailedClosed — the cell cannot honor it; the whole binding was omitted, and
	// Reason is the sentence the operator reads.
	KeylessBindingFailedClosed KeylessBindingStatus = "failed_closed"
)

// KeylessBindingDecision is the machine-readable record of one keyless binding's fate, persisted to
// execution_metadata["keyless_bindings"] beside the infra-service decisions.
//
// It exists because keyless previously left NO positive trace: a fail-closed binding produced a
// sentence in the manifest-warnings array and a successful one produced nothing at all. Absence of a
// warning is not evidence of wiring — which is exactly the gap that let a keyless path that had never
// authenticated to a real database look shipped for months (#1500). The T2 keyless scenario (#1511)
// reads this as its earliest assertion, before it polls a cluster for anything.
//
// Every field is a name, a state or product copy. No credential, no token, no endpoint — nothing the
// metadata scrub would need to strip.
type KeylessBindingDecision struct {
	// Service is the workload whose binding this is (dns1123-normalized, as rendered).
	Service string `json:"service"`
	// Target names the bound database — kind is always "database" today, carried so a future keyless
	// target kind does not silently join this list unlabelled.
	TargetKind string `json:"target_kind"`
	TargetName string `json:"target_name"`
	// Engine is the database's engine family ("postgres"/"mysql") — the other half of the cell key,
	// and the field that makes a per-cloud claim checkable per engine.
	Engine string `json:"engine"`
	// Status is wired or failed_closed.
	Status KeylessBindingStatus `json:"status"`
	// CellState is the cloud × engine cell's own state — live, pending or excluded. It is what
	// separates the two very different things a failed_closed record can mean: a refusal on an
	// EXCLUDED cell is a product boundary working (the canvas already disables the toggle there),
	// while a refusal on a LIVE cell is a defect on our side — we say we support that cell and
	// could not deliver it. Without this field the record cannot tell them apart, so neither can
	// the deploy, which is how a fail-closed binding came to sit under a successful deploy (#1790).
	CellState KeylessCellState `json:"cell_state"`
	// Reason carries WHY on both outcomes: on a refusal it is the cell's own product-voice sentence
	// (the same string the canvas shows on the disabled toggle), and on a success it is the mechanism
	// from keylessMechanism — "aws · postgres over RDS IAM, token minted per connection by the
	// db-authproxy sidecar". A wired record that said only "wired" would answer the weaker question:
	// the two mechanisms fail differently, so which one ran is the first thing worth knowing.
	Reason string `json:"reason"`
}

// keylessDecision builds the record for one binding. Both reasons are supplied by the caller from a
// single source each — the refusal from keylessCellSupported's error, the success from
// keylessMechanism — so this constructor never composes prose of its own to drift against them.
func keylessDecision(serviceName, engine string, t types.ServiceBindingTarget, status KeylessBindingStatus, reason string, cellState KeylessCellState) KeylessBindingDecision {
	return KeylessBindingDecision{
		Service:    serviceName,
		TargetKind: string(t.Kind),
		TargetName: t.Name,
		Engine:     engine,
		Status:     status,
		Reason:     reason,
		CellState:  cellState,
	}
}

// cellStateFor answers the table for the decision record. An unknown provider or engine has no
// cell, and naming that "" rather than guessing keeps the record honest: it is the same unknown
// that made keylessCellSupported refuse in the first place, so it must not read as a live cell a
// severity check would then fail the deploy on.
func cellStateFor(provider, engine string) KeylessCellState {
	state, _, err := KeylessCell(provider, engine)
	if err != nil {
		return ""
	}
	return state
}

func resolveBindings(serviceName string, opts Options, bindings []types.ServiceBinding) bindingResolution {
	var r bindingResolution
	proxied := map[string]bool{} // one auth proxy per keyless target (dedup across bindings)
	for _, b := range bindings {
		// A first-class bucket resolves through the service's own identity, for all its buckets at
		// once (resolveBucketBindings, below), not facet by facet.
		if isFirstClassBucket(b) {
			continue
		}
		// A binding uses keyless auth whenever the operator marked the bound database `iam_auth`
		// (unconditional since #1513 — there is no flag). Whether this cloud × engine cell CAN honor
		// that is a separate question, asked by keylessDBSidecar below — it fails the binding closed
		// with the cell's reason rather than falling back to a password the operator never asked for.
		keyless := KeylessDBTarget(b.Target, opts.Databases)
		if keyless {
			// The workload connects to a LOCAL auth proxy sidecar. Build it first: if it can't be
			// wired (a missing tofu output — connection name / runner image), the whole binding
			// fails CLOSED (all its facets omitted) rather than rewriting the endpoint to 127.0.0.1
			// with no proxy behind it. Endpoint rewrite is coupled to a proxy actually being there.
			key := string(b.Target.Kind) + "/" + b.Target.Name
			if !proxied[key] {
				engine := dbEngineForTarget(opts, b.Target)
				w, err := keylessDBSidecar(opts, b.Target)
				if err != nil {
					r.unresolved = append(r.unresolved, fmt.Sprintf(
						"keyless binding %s→%s/%s: %v — binding omitted (fail-closed)",
						serviceName, b.Target.Kind, b.Target.Name, err))
					// Recorded on BOTH branches, deliberately. A record written only on failure would
					// make "no bad record" indistinguishable from "nothing was even attempted" — the
					// ambiguity that hid a keyless path which had never authenticated (#1500/#1511).
					r.keyless = append(r.keyless, keylessDecision(
						serviceName, engine, b.Target, KeylessBindingFailedClosed, err.Error(),
						cellStateFor(opts.Provider, engine)))
					continue
				}
				proxied[key] = true
				r.keyless = append(r.keyless, keylessDecision(
					serviceName, engine, b.Target, KeylessBindingWired, keylessMechanism(opts.Provider, engine),
					cellStateFor(opts.Provider, engine)))
				r.sidecars = append(r.sidecars, w.sidecars...)
				r.volumes = append(r.volumes, w.volumes...)
				// The keyless pod runs as the Workload-Identity KSA (all keyless bindings on a service
				// share one identity, so first-writer wins — they're the same GSA/UAMI per project).
				if r.saName == "" {
					r.saName = w.saName
					r.saAnnotations = w.saAnnotations
					r.saLabels = w.saLabels
					r.podLabels = w.podLabels
				}
			}
		}
		// A first-class kind no cloud can bind yet (a bucket, until per-service bucket identity exists)
		// is reported ONCE with its sentence and omitted whole — the sentence the plan-time gate
		// refuses with. A Hetzner database or cache is NOT omitted whole: its port still resolves, as
		// before #10683, and each other facet is reported on its own.
		var surface bindingSurface
		if b.Target.Address == "" {
			engine := ""
			if b.Target.Kind == types.ServiceBindingKindDatabase {
				engine = dbEngineForTarget(opts, b.Target)
			}
			var reason string
			surface, reason = bindingSurfaceFor(opts.Provider, b.Target.Kind, engine)
			if reason != "" {
				r.unresolved = append(r.unresolved, fmt.Sprintf(
					"binding %s→%s/%s: %s — binding omitted (fail-closed)",
					serviceName, b.Target.Kind, b.Target.Name, reason))
				continue
			}
		}
		for _, inj := range b.Inject {
			if IsCredentialFacet(string(inj.From)) {
				if keyless {
					// Keyless: the workload holds NO password. `username` resolves to the cloud IAM
					// identity; `password`/`connection_string` are intentionally dropped (there is
					// no secret — the proxy authenticates upstream).
					if inj.From == "username" {
						user, uerr := keylessDBUsername(opts.Provider, opts.Outputs)
						if uerr != nil {
							r.unresolved = append(r.unresolved, fmt.Sprintf(
								"keyless binding facet %q (env %s) for %s→%s/%s: %v — env omitted",
								inj.From, inj.Env, serviceName, b.Target.Kind, b.Target.Name, uerr))
							continue
						}
						r.env = append(r.env, types.ServiceEnvVar{Name: inj.Env, Value: user})
					}
					// The connection string points at the local proxy with the identity as user and no
					// password — a plain value. Before #10683 it was dropped without a report, so a
					// workload reading DATABASE_URL booted with nothing.
					if inj.From == types.ServiceBindingFacetConnectionString {
						dsn := keylessConnectionString(opts, b.Target)
						if dsn == "" {
							r.unresolved = append(r.unresolved, fmt.Sprintf(
								"keyless binding facet %q (env %s) for %s→%s/%s: the identity user or the database name is not in the outputs — env omitted",
								inj.From, inj.Env, serviceName, b.Target.Kind, b.Target.Name))
							continue
						}
						r.env = append(r.env, types.ServiceEnvVar{Name: inj.Env, Value: dsn})
					}
					continue
				}
				// A secret-kind binding resolves a PROJECT SECRET from a pluggable SaaS store
				// (Vault/Doppler/generic), not a cloud master secret. Fail-closed + lock-step with
				// writeBindingExternalSecrets: emit the secretKeyRef ONLY when the target secret has a
				// readable store (opts.SecretStores) — a native/excluded provider is absent there, so the
				// workload never references a Secret no ExternalSecret will materialize. The single
				// supported facet is `value`; the materialized Secret key is "value" (RenderSecretBinding-
				// ExternalSecret writes the same), so the two lanes agree on the key.
				if b.Target.Kind == types.ServiceBindingKindSecret {
					if string(inj.From) != "value" {
						r.unresolved = append(r.unresolved, fmt.Sprintf(
							"secret binding facet %q (env %s) for %s→secret/%s: only the `value` facet is supported — env omitted",
							inj.From, inj.Env, serviceName, b.Target.Name))
						continue
					}
					if opts.SecretStores[b.Target.Name].StoreName == "" {
						r.unresolved = append(r.unresolved, fmt.Sprintf(
							"secret binding (env %s) for %s→secret/%s: the project secret has no readable pluggable store (native/excluded provider) — env omitted (fail-closed)",
							inj.Env, serviceName, b.Target.Name))
						continue
					}
					r.secretEnv = append(r.secretEnv, AppSecretEnv{
						Env:        inj.Env,
						SecretName: BindingSecretName(serviceName, b.Target),
						SecretKey:  "value",
					})
					continue
				}
				// BYO-IaC credential facets are fail-closed: emit the secretKeyRef ONLY when the
				// customer module exports a master-credentials secret this cloud's ESO store can
				// materialize for this facet — the SAME predicate RenderExternalSecret uses, so the
				// workload never references a Secret the ExternalSecret lane won't create (mirrors
				// #686).
				if b.Target.Address != "" && !byoCredentialSatisfiable(opts, b.Target, string(inj.From)) {
					r.unresolved = append(r.unresolved, fmt.Sprintf(
						"binding credential facet %q (env %s) for %s→%s/%s: BYO-IaC module exports no usable credential secret — env omitted (fail-closed)",
						inj.From, inj.Env, serviceName, b.Target.Kind, b.Target.Name))
					continue
				}
				// First-class targets are fail-closed the same way (service ledger D5). They used to
				// always emit, on the belief that a platform master secret always exists; it existed
				// only for an AWS database, so every Azure/GCP database and every cache referenced a
				// Secret no ExternalSecret wrote. Now the reference is emitted only when the ExternalSecret
				// lane will write the key: the cloud has a store, the credential output resolved, and the
				// facet is in it (username/password) or composable from it (connection_string).
				if b.Target.Address == "" {
					if why := firstClassCredentialGap(opts, surface, b.Target, string(inj.From)); why != "" {
						r.unresolved = append(r.unresolved, fmt.Sprintf(
							"binding credential facet %q (env %s) for %s→%s/%s: %s — env omitted (fail-closed)",
							inj.From, inj.Env, serviceName, b.Target.Kind, b.Target.Name, why))
						continue
					}
				}
				r.secretEnv = append(r.secretEnv, AppSecretEnv{
					Env:        inj.Env,
					SecretName: BindingSecretName(serviceName, b.Target),
					SecretKey:  string(inj.From),
				})
				continue
			}
			var value string
			switch string(inj.From) {
			case "endpoint":
				switch {
				case keyless:
					value = "127.0.0.1" // the local auth proxy sidecar
				case b.Target.Address != "":
					// BYO-IaC: the customer module's own output, not the platform template key.
					value = opts.Outputs[byoEndpointKey(b.Target)]
				default:
					value = opts.Outputs[surface.endpointKey]
				}
			case "port":
				// BYO-IaC may export a port output; otherwise the cloud's port output or default —
				// engine-aware for databases (MySQL 3306, not Postgres's 5432) and cloud-aware for
				// caches (Azure Managed Redis listens on 10000, not 6379).
				switch {
				case byoPortKey(b.Target) != "":
					value = opts.Outputs[byoPortKey(b.Target)]
				case b.Target.Address != "":
					value = defaultPort(string(b.Target.Kind), dbEngineForTarget(opts, b.Target))
				default:
					value = bindingPort(opts, surface, string(b.Target.Kind), dbEngineForTarget(opts, b.Target))
				}
			case "database":
				// The database name, from the cloud's output (first-class databases only).
				if b.Target.Address == "" && b.Target.Kind == types.ServiceBindingKindDatabase {
					value = opts.Outputs[surface.databaseKey]
				}
			}
			if value == "" {
				if surface.inCluster {
					r.unresolved = append(r.unresolved, fmt.Sprintf(
						"binding facet %q (env %s) for %s→%s/%s: %s — env omitted",
						inj.From, inj.Env, serviceName, b.Target.Kind, b.Target.Name, hetznerDataBindingUnbuilt))
					continue
				}
				r.unresolved = append(r.unresolved, fmt.Sprintf(
					"binding facet %q (env %s) for %s→%s/%s could not be resolved — env omitted",
					inj.From, inj.Env, serviceName, b.Target.Kind, b.Target.Name))
				continue
			}
			r.env = append(r.env, types.ServiceEnvVar{Name: inj.Env, Value: value})
		}
	}
	return mergeBucketResolution(serviceName, r, resolveBucketBindings(serviceName, opts, bindings))
}

// mergeBucketResolution adds a service's bucket wiring to the rest of its bindings. A pod runs as ONE
// ServiceAccount: when a keyless database already claimed it, the bucket wiring is omitted whole and
// reported (the plan refuses this pairing first, BucketBindingProblems) rather than replacing the
// database's identity or rendering a bucket name with no identity behind it.
func mergeBucketResolution(serviceName string, r bindingResolution, b bucketResolution) bindingResolution {
	r.unresolved = append(r.unresolved, b.unresolved...)
	if b.saName == "" {
		return r
	}
	if r.saName != "" {
		r.unresolved = append(r.unresolved, fmt.Sprintf(
			"bucket binding(s) of %s: the pod already runs as %q for a keyless database, and a pod has one ServiceAccount — no bucket env and no bucket identity rendered (fail-closed)",
			serviceName, r.saName))
		return r
	}
	r.saName, r.saAnnotations, r.saLabels, r.podLabels = b.saName, b.saAnnotations, b.saLabels, b.podLabels
	r.env = append(r.env, b.env...)
	r.conventionalEnv = append(r.conventionalEnv, b.conventional...)
	return r
}
