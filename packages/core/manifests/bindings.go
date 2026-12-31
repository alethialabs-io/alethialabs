// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// This file holds the binding half of the renderer: how a service's bindings resolve into env vars,
// secret references and keyless decisions, and which tofu output holds each facet. Split out of
// generate.go by the beta seams change (#10663) so the bindings lane owns it alone; nothing here
// changed in the move except that CredentialSecretOutputKey came over from provisioner/manifests_gen.go.

package manifests

import (
	"fmt"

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

// CredentialSecretOutputKey maps a binding kind to the tofu output holding the resource's
// provisioned master-credentials secret name. AWS-first; "" → no provisioned credential secret for
// that kind, so RenderExternalSecret reports the facet unsatisfiable (never silently dropped).
// Moved here from provisioner/manifests_gen.go (where it was credentialSecretOutputKey) by the beta
// seams change (#10663), so the bindings lane owns every binding output key in one file.
func CredentialSecretOutputKey(kind string) string {
	switch kind {
	case "database":
		return "rds_master_credentials_secret_name"
	default:
		return ""
	}
}

// endpointOutputKey maps a (provider, backing-kind) to the tofu output holding that resource's
// connection endpoint in Alethia's own per-cloud project templates. "" → no endpoint output for
// that pair, so resolveBindings reports the facet unresolvable + omits it (fail-closed, #710) rather
// than injecting an empty endpoint. The case values are tied to the CloudProvider enum so a rename
// is caught at compile time. The template provisions a SINGLE db/cache per env today, so the
// binding's target NAME doesn't yet disambiguate (a multi-resource infra lane will add that).
//
// Hetzner is intentionally absent: its data services are ArgoCD add-ons (not tofu), so there is no
// endpoint output — bindings to them stay fail-closed until that lane lands.
func endpointOutputKey(provider, kind string) string {
	switch provider {
	case string(types.CloudProviderAws):
		switch kind {
		case "database":
			return "rds_cluster_endpoint"
		case "cache":
			return "redis_primary_endpoint_address"
		}
	case string(types.CloudProviderGcp):
		switch kind {
		case "database":
			return "cloud_sql_ip"
		case "cache":
			return "memorystore_host"
		}
	case string(types.CloudProviderAzure):
		switch kind {
		case "database":
			return "azure_db_fqdn"
		case "cache":
			return "azure_cache_hostname"
		}
	}
	return ""
}

// defaultPort is the conventional port for a backing kind (no port output is emitted today).
//
// A database's port depends on its ENGINE, not just its kind: MySQL is 3306, Postgres 5432. Passing
// the wrong one hands the workload a DATABASE_PORT it cannot connect on — and on the keyless path it
// would also have to match the port the local auth proxy listens on. `engine` is ignored for the
// other kinds; empty means postgres, which is what every pre-MySQL caller assumed.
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
	unresolved    []string
	keyless       []KeylessBindingDecision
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
				// #686). First-class targets keep the existing always-emit path (their platform
				// master secret always exists), so their output is byte-identical.
				if b.Target.Address != "" && !byoCredentialSatisfiable(opts, b.Target, string(inj.From)) {
					r.unresolved = append(r.unresolved, fmt.Sprintf(
						"binding credential facet %q (env %s) for %s→%s/%s: BYO-IaC module exports no usable credential secret — env omitted (fail-closed)",
						inj.From, inj.Env, serviceName, b.Target.Kind, b.Target.Name))
					continue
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
					value = opts.Outputs[endpointOutputKey(opts.Provider, string(b.Target.Kind))]
				}
			case "port":
				// BYO-IaC may export a port output; otherwise (and for first-class) use the
				// conventional default for the kind — engine-aware for databases, so a MySQL
				// binding gets 3306 rather than silently inheriting Postgres's 5432.
				if k := byoPortKey(b.Target); k != "" {
					value = opts.Outputs[k]
				} else {
					value = defaultPort(string(b.Target.Kind), dbEngineForTarget(opts, b.Target))
				}
			}
			if value == "" {
				r.unresolved = append(r.unresolved, fmt.Sprintf(
					"binding facet %q (env %s) for %s→%s/%s could not be resolved — env omitted",
					inj.From, inj.Env, serviceName, b.Target.Kind, b.Target.Name))
				continue
			}
			r.env = append(r.env, types.ServiceEnvVar{Name: inj.Env, Value: value})
		}
	}
	return r
}
