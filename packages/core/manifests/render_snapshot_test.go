// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package manifests

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// updateRenderSnapshot rewrites testdata/render_snapshot.golden instead of comparing against it.
var updateRenderSnapshot = flag.Bool("update-render-snapshot", false, "rewrite testdata/render_snapshot.golden")

// snapshotBool returns a pointer to b, for the optional *bool fields of the corpus.
func snapshotBool(b bool) *bool { return &b }

// renderSnapshotCorpus is a fixed set of services that reaches every part of the renderer: workload
// kinds, ports, probes, replicas, sidecars, an Ingress on each cloud, and every binding path
// (first-class endpoint and credential, secret store, BYO-IaC outputs, keyless and unsatisfiable).
func renderSnapshotCorpus() []types.ProjectServiceConfig {
	return []types.ProjectServiceConfig{
		{
			Name:          "api",
			Type:          "deployment",
			Source:        types.ProjectServiceSource{Kind: "repo", RepoURL: "https://github.com/acme/api"},
			ResolvedImage: "123.dkr.ecr.us-east-1.amazonaws.com/api@sha256:abc123",
			Ports:         []types.ServicePort{{Name: "http", ContainerPort: 9000}},
			Replicas:      3,
			Env:           []types.ServiceEnvVar{{Name: "LOG_LEVEL", Value: "info"}},
			Bindings: []types.ServiceBinding{
				{
					Target: types.ServiceBindingTarget{Kind: "database", Name: "orders-db"},
					Inject: []types.ServiceBindingInjection{
						{Env: "DB_HOST", From: "endpoint"},
						{Env: "DB_PORT", From: "port"},
						{Env: "DB_USER", From: "username"},
						{Env: "DB_PASSWORD", From: "password"},
					},
				},
				{
					Target: types.ServiceBindingTarget{Kind: "cache", Name: "sessions"},
					Inject: []types.ServiceBindingInjection{{Env: "CACHE_HOST", From: "endpoint"}, {Env: "CACHE_PORT", From: "port"}},
				},
				{
					Target: types.ServiceBindingTarget{Kind: "secret", Name: "stripe-key"},
					Inject: []types.ServiceBindingInjection{{Env: "STRIPE_KEY", From: "value"}},
				},
				{
					Target: types.ServiceBindingTarget{Kind: "secret", Name: "native-secret"},
					Inject: []types.ServiceBindingInjection{{Env: "NATIVE", From: "value"}},
				},
			},
		},
		{
			Name:   "worker",
			Type:   "deployment",
			Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/worker:1.2.3"},
			Bindings: []types.ServiceBinding{{
				Target: types.ServiceBindingTarget{
					Kind:    "database",
					Name:    "primary",
					Address: "module.db.aws_db_instance.main",
					OutputKeys: &types.ServiceBindingOutputKeys{
						Endpoint:         "db_endpoint",
						CredentialSecret: "db_master_secret",
					},
				},
				Inject: []types.ServiceBindingInjection{
					{Env: "DATABASE_HOST", From: "endpoint"},
					{Env: "DATABASE_PORT", From: "port"},
					{Env: "DATABASE_USER", From: "username"},
				},
			}},
		},
		{
			Name:   "reports",
			Type:   "deployment",
			Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/reports:2"},
			Bindings: []types.ServiceBinding{{
				Target: types.ServiceBindingTarget{Kind: "database", Name: "keyless-db"},
				Inject: []types.ServiceBindingInjection{
					{Env: "PGHOST", From: "endpoint"},
					{Env: "PGUSER", From: "username"},
					{Env: "PGPASSWORD", From: "password"},
				},
			}},
		},
		{Name: "unbuilt", Type: "deployment", Source: types.ProjectServiceSource{Kind: "repo", RepoURL: "https://github.com/acme/x"}},
		{Name: "nightly", Type: "cronjob", Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/n:1"}},
		{Name: "migrate", Type: "job", Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/m:1"}},
		{Name: "Bad_Name!!", Type: "deployment", Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/b:1"}},
		// #10681: every workload field the design contract adds, at non-default values.
		{
			Name:   "frontend",
			Type:   "deployment",
			Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/frontend:3"},
			Ports: []types.ServicePort{
				{Name: "http", ContainerPort: 8080},
				{Name: "metrics", ContainerPort: 9090, Protocol: "TCP"},
				{ContainerPort: 5353, Protocol: "UDP"},
				{Name: "Not A Name", ContainerPort: 7000},
			},
			Probe:            &types.ServiceProbe{Type: "tcp", Port: 8080},
			ReadinessProbe:   &types.ServiceProbe{Type: "http", Path: "/ready?deep=1", Port: 8080, InitialDelaySeconds: snapshotInt(5), PeriodSeconds: snapshotInt(10), FailureThreshold: snapshotInt(3)},
			DisruptionBudget: &types.ServiceDisruptionBudget{MaxUnavailable: 2},
			Autoscale:        &types.ServiceAutoscale{MinReplicas: 2, MaxReplicas: 6, CPUTargetPercent: 70},
		},
		{
			Name:     "heartbeat",
			Type:     "cronjob",
			Source:   types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/h:1"},
			Schedule: "*/5 * * * *",
			Retries:  snapshotInt(2),
			Bindings: []types.ServiceBinding{{
				Target: types.ServiceBindingTarget{Kind: "database", Name: "keyless-db"},
				Inject: []types.ServiceBindingInjection{{Env: "PGHOST", From: "endpoint"}, {Env: "PGUSER", From: "username"}},
			}},
		},
		// #10824: a service bound to a bucket — its own ServiceAccount and identity on AWS and Azure,
		// refused with the cloud's sentence everywhere else.
		{
			Name:   "media",
			Type:   "deployment",
			Source: types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/media:1"},
			Bindings: []types.ServiceBinding{{
				Target: types.ServiceBindingTarget{Kind: bindingKindBucket, Name: "assets"},
				Inject: []types.ServiceBindingInjection{{Env: "MEDIA_BUCKET", From: "endpoint"}},
			}},
		},
		{
			Name:    "seed",
			Type:    "job",
			Source:  types.ProjectServiceSource{Kind: "image", Image: "ghcr.io/acme/s:1"},
			Retries: snapshotInt(0),
			Probe:   &types.ServiceProbe{Type: "http", Path: "/healthz"},
		},
	}
}

// snapshotInt returns a pointer to n, for the optional *int fields of the corpus.
func snapshotInt(n int) *int { return &n }

// renderSnapshotOptions returns one Options per cloud, each with outputs the corpus's bindings and
// Ingress read, so the snapshot covers every provider branch of the renderer.
func renderSnapshotOptions() map[string]Options {
	dbs := []types.ProjectDatabaseConfig{
		{Name: "orders-db", Engine: "postgres"},
		{Name: "keyless-db", Engine: "postgres", IamAuth: snapshotBool(true)},
	}
	stores := map[string]SecretStoreRef{"stripe-key": {StoreName: "secretstore-vault", ValueProperty: "value"}}
	return map[string]Options{
		"aws": {Namespace: "default", Domain: "example.com", Provider: providerAWS, Databases: dbs, SecretStores: stores,
			RunnerImage: "ghcr.io/alethialabs-io/runner:1", ImagePullSecrets: []string{"regcred"}, ServiceAccount: "app-ksa",
			Outputs: map[string]string{
				"rds_cluster_endpoint":               "orders.cluster.rds.amazonaws.com",
				"rds_master_credentials_secret_name": "alethia/orders",
				"elasticache_endpoint":               "sessions.cache.amazonaws.com",
				"acm_certificate_arn":                "arn:aws:acm:us-east-1:556074788436:certificate/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0",
				"db_endpoint":                        "prod-db.internal:5432",
				"db_master_secret":                   "arn:aws:secretsmanager:eu-west-1:1:secret:acme/db",
				BucketIdentityOutput:                 `{"media":{"role_arn":"arn:aws:iam::556074788436:role/alethia-bkt-media-0a1b2c3d","region":"us-east-1","buckets":{"assets":"acme-s3-ue1-production-assets"}}}`,
			}},
		"gcp": {Namespace: "apps", Domain: "gcp.example.com", Provider: providerGCP, Databases: dbs, SecretStores: stores,
			RunnerImage: "ghcr.io/alethialabs-io/runner:1",
			Outputs:     map[string]string{"cloud_sql_ip": "10.20.0.3", "memorystore_host": "10.20.0.4"}},
		"azure": {Namespace: "default", Domain: "az.example.com", Provider: providerAzure, Databases: dbs,
			RunnerImage: "ghcr.io/alethialabs-io/runner:1",
			Outputs: map[string]string{"azure_db_fqdn": "db.postgres.database.azure.com", "azure_cache_hostname": "cache.redis.cache.windows.net",
				BucketIdentityOutput: `{"media":{"client_id":"00000000-0000-0000-0000-0000000000dd","account":"stacmeprod","buckets":{"assets":"assets"}}}`}},
		"azure-no-runner": {Namespace: "default", Provider: providerAzure, Databases: dbs},
		"hetzner":         {Namespace: "default", Domain: "hz.example.com", Provider: providerHetzner, Databases: dbs, SecretStores: stores},
		"none":            {},
	}
}

// renderSnapshot renders the corpus under every option set into one deterministic text: per
// provider, the skipped list, the keyless decisions as JSON, and every generated file in name order.
func renderSnapshot(t *testing.T) string {
	t.Helper()
	opts := renderSnapshotOptions()
	providers := make([]string, 0, len(opts))
	for p := range opts {
		providers = append(providers, p)
	}
	sort.Strings(providers)
	var b strings.Builder
	for _, p := range providers {
		apps, skipped, keyless := FromServices(renderSnapshotCorpus(), opts[p])
		b.WriteString("=== provider " + p + "\n--- skipped\n" + strings.Join(skipped, "\n") + "\n--- keyless\n")
		k, err := json.MarshalIndent(keyless, "", "  ")
		if err != nil {
			t.Fatalf("%s: marshal keyless: %v", p, err)
		}
		b.Write(k)
		b.WriteString("\n")
		files, err := GenerateManifests(apps)
		if err != nil {
			b.WriteString("--- generate error\n" + err.Error() + "\n")
			continue
		}
		names := make([]string, 0, len(files))
		for n := range files {
			names = append(names, n)
		}
		sort.Strings(names)
		for _, n := range names {
			b.WriteString("--- file " + n + "\n" + files[n] + "\n")
		}
	}
	return b.String()
}

// TestRenderSnapshot pins the renderer's complete output for a fixed corpus byte for byte, so a
// change that only moves code (the beta seams split of generate.go) is provably behaviour-neutral.
// Regenerate deliberately with: go test ./manifests/ -run TestRenderSnapshot -update-render-snapshot
func TestRenderSnapshot(t *testing.T) {
	got := renderSnapshot(t)
	path := filepath.Join("testdata", "render_snapshot.golden")
	if *updateRenderSnapshot {
		if err := os.MkdirAll("testdata", 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read golden (run with -update-render-snapshot to create it): %v", err)
	}
	if string(want) != got {
		t.Fatalf("rendered manifests drifted from %s; if the change is intended, regenerate it with -update-render-snapshot", path)
	}
}
