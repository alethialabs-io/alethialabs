// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package categories

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/alethialabs-io/alethialabs/packages/core/utils"
)

// Compose wires pluggable category providers into a prepared OpenTofu working
// directory. For each component whose provider is non-native it: validates the
// selection, copies the provider's module into workDir/categories/<cat>/<slug>,
// merges its tfvars into the shared map, and records a module block. It always
// sets the native-guard vars (dns_provider / secrets_provider / registry_provider)
// so the cluster-cloud templates can skip the native resource. Finally it writes
// workDir/_categories.tf.json (OpenTofu reads .tf.json natively) with the module
// blocks. Returns the number of modules composed.
//
// MVP note: secrets and registries are assumed homogeneous per project — if any item
// selects a pluggable provider, that provider handles the whole category and a
// warning is logged for any mixed selection.
func Compose(
	workDir, categoriesSrcDir string,
	vc *types.ProjectConfig,
	tfvars map[string]any,
	log io.Writer,
) (int, error) {
	// Default guards to native so the cloud templates create native resources.
	tfvars["dns_provider"] = "native"
	tfvars["secrets_provider"] = "native"
	tfvars["registry_provider"] = "native"
	// Cross-account keyless registry PULL is off by default (separate from registry_provider — it
	// adds a foreign-account pull without replacing the native registry).
	tfvars["registry_pull_provider"] = "native"
	// Cross-account keyless secret manager is off by default (separate from secrets_provider — it adds
	// a foreign-account ClusterSecretStore without replacing the native store).
	tfvars["secrets_xacct_provider"] = "native"

	modules := map[string]map[string]any{}

	add := func(name string, p *CategoryProvider, ctx ComponentContext) error {
		if err := p.Validate(ctx); err != nil {
			return fmt.Errorf("%s/%s validation failed: %w", p.Category(), p.Slug(), err)
		}
		if categoriesSrcDir != "" {
			src := filepath.Join(categoriesSrcDir, relModulePath(p.ModulePath()))
			dst := filepath.Join(workDir, "categories", p.Category(), p.Slug())
			if err := copyTree(src, dst); err != nil {
				return fmt.Errorf("failed to copy %s module: %w", p.Slug(), err)
			}
		}
		block := map[string]any{
			"source": "./categories/" + p.Category() + "/" + p.Slug(),
		}
		for k, v := range p.Tfvars(ctx) {
			block[k] = v
		}
		modules[name] = block
		fmt.Fprintf(log, "Composed %s provider: %s (module %s)\n", p.Category(), p.Slug(), p.ModulePath())
		return nil
	}

	// ── DNS (singleton) ──
	if vc.DNS.Enabled && IsPluggable(vc.DNS.Provider) {
		p, err := Get("dns", vc.DNS.Provider)
		if err != nil {
			return 0, err
		}
		ctx := ComponentContext{
			Project:        vc,
			Credentials:    vc.ConnectorCredentialFor("dns", vc.DNS.Provider),
			ProviderConfig: vc.DNS.ProviderConfig,
		}
		if err := add("dns", p, ctx); err != nil {
			return 0, err
		}
		tfvars["dns_provider"] = vc.DNS.Provider
	}

	// ── Observability (singleton) ──
	if vc.Observability.Enabled && IsPluggable(vc.Observability.Provider) {
		p, err := Get("observability", vc.Observability.Provider)
		if err != nil {
			return 0, err
		}
		ctx := ComponentContext{
			Project:        vc,
			Credentials:    vc.ConnectorCredentialFor("observability", vc.Observability.Provider),
			ProviderConfig: vc.Observability.ProviderConfig,
		}
		if err := add("observability", p, ctx); err != nil {
			return 0, err
		}
	}

	// ── Secrets (multi → homogeneous) ──
	if slug, items := dominantProvider(secretItems(vc), log, "secrets"); IsPluggable(slug) {
		p, err := Get("secrets", slug)
		if err != nil {
			return 0, err
		}
		if IsKeylessSecretStore(slug) {
			// A cross-account KEYLESS secret manager (AWS SM / GCP SM / Azure KV / Alibaba KMS in a foreign
			// account) is an ADDITIONAL read source, not a replacement: the cluster keeps its native store.
			// So set the SEPARATE secrets_xacct_provider guard (the cluster template wires the least-privilege
			// assume leg for AWS/Alibaba), NEVER secrets_provider (which would switch the native store off).
			// There is NO tofu create-secret module — the External Secrets Operator ClusterSecretStore that
			// reads the foreign account is rendered by argocd.EnsureExternalSecretsStore, not tofu.
			ctx := ComponentContext{Project: vc, ProviderConfig: secretsProviderConfig(vc, slug), Items: items}
			if err := p.Validate(ctx); err != nil {
				return 0, fmt.Errorf("secrets/%s validation failed: %w", slug, err)
			}
			tfvars["secrets_xacct_provider"] = slug
			if t, ok := p.KeylessSecretStore(ctx); ok && t.Provider == "aws" {
				// AWS only: the cluster-side ESO IRSA role must be allowed to assume the target-account role
				// (spec.provider.aws.role). GCP/Azure/Alibaba need no cluster-side leg — the read grant lives
				// entirely in the target account (Model B): GCP/Azure bind our workload identity in the target
				// project/subscription; Alibaba exchanges the RRSA OIDC token directly for the target role via
				// the target account's own OIDC provider (no role chaining).
				tfvars["secrets_xacct_target_role_arn"] = t.TargetRef
			}
			fmt.Fprintf(log, "Cross-account keyless secret manager %s: ESO reads the foreign account via ClusterSecretStore (native store untouched)\n", slug)
		} else {
			// A credential-based store (vault/doppler/infisical/onepassword) provisions placeholder entries
			// via its tofu module and switches the native store off via secrets_provider.
			ctx := ComponentContext{
				Project:        vc,
				Credentials:    vc.ConnectorCredentialFor("secrets", slug),
				ProviderConfig: secretsProviderConfig(vc, slug),
				Items:          items,
			}
			if err := add("secrets", p, ctx); err != nil {
				return 0, err
			}
			tfvars["secrets_provider"] = slug
		}
	}

	// ── Container registries (multi → homogeneous) ──
	// A pluggable registry has NO tofu module — its only artifact is a dockerconfigjson
	// imagePullSecret the runner seeds POST-APPLY (categories.DominantRegistryPullSecretSpec →
	// argocd.EnsureRegistryPullSecret), because the in-tofu kubernetes provider is host+CA-only
	// on AWS and can't create it. So here we only validate the selection.
	//
	// A connected registry sits BESIDE the cloud's native registry, never in place of it: the native
	// one (ECR/AR/ACR/CR, Harbor on Hetzner) is where Alethia pushes the images it builds, and the
	// connector only adds pull credentials for images that live elsewhere. registry_provider therefore
	// stays "native" for every selection. It used to be set to the connector's slug, which switched the
	// native registry off, so a repo-built service failed with "no ECR repository provisioned" as soon
	// as a Docker Hub registry was selected (#10068). Which native repositories exist is decided per
	// component by each cloud's tfvars builder (a pluggable registry component never gets one), so
	// keeping the guard native creates nothing for a project that builds nothing. The templates keep
	// the registry_provider variable and its `== "native"` predicates; nothing sends another value.
	if slug, items := dominantProvider(registryItems(vc), log, "registry"); IsPluggable(slug) {
		p, err := Get("registry", slug)
		if err != nil {
			return 0, err
		}
		if IsKeylessRegistry(slug) {
			// A cross-account KEYLESS registry (ecr/gar/acr in a foreign account) is a PULL add-on, not a
			// replacement: the cluster keeps its native registry. So set the SEPARATE registry_pull_provider
			// guard (activates the B4 tofu pull role), NEVER registry_provider (which would destroy the
			// native repo). The pull secret is refreshed in-cluster (no static secret, no tofu module).
			ctx := ComponentContext{Project: vc, ProviderConfig: registryProviderConfig(vc, slug), Items: items}
			if err := p.Validate(ctx); err != nil {
				return 0, fmt.Errorf("registry/%s validation failed: %w", slug, err)
			}
			tfvars["registry_pull_provider"] = slug
			if t, ok := p.KeylessRegistry(ctx); ok && t.Provider == "aws" {
				// AWS: the cluster-side pull role must be allowed to assume this target role (B4).
				tfvars["registry_pull_target_role_arn"] = t.TargetIdentityRef
			}
			fmt.Fprintf(log, "Cross-account keyless registry %s: pull token refreshed in-cluster (native registry untouched)\n", slug)
		} else {
			// A credential-based registry (dockerhub/ghcr/generic-cr/…) ADDS a pull credential: its
			// dockerconfigjson pull secret is runner-seeded post-apply (no tofu module). The native
			// registry guard is left alone (see above).
			ctx := ComponentContext{Project: vc, Credentials: vc.ConnectorCredentialFor("registry", slug), Items: items}
			if err := p.Validate(ctx); err != nil {
				return 0, fmt.Errorf("registry/%s validation failed: %w", slug, err)
			}
			fmt.Fprintf(log, "Registry provider %s: pull secret is runner-seeded post-apply (no tofu module; native registry untouched)\n", slug)
		}
	}

	// ── Keyless OCI ECR Helm chart repos (#1185) ──
	// ECR issues a ~12h token, so a connected ECR chart repo has NO static credential (no tofu module,
	// no seeded Secret). When enabled, collect the connected ECR helm_registry targets and set the
	// SEPARATE helm-repo pull guards (they activate the helm-repo-pull IRSA; they do NOT touch
	// registry_provider / secrets_provider — a Helm pull identity is additive). Dark by default: with the
	// flag off no tfvars are written, so the plan is byte-identical. The refresher itself is applied
	// post-apply (deploy.go), not a tofu module.
	if os.Getenv("ALETHIA_XACCT_HELM_ECR_ENABLED") == "true" {
		targets, err := KeylessHelmRepoTargets(vc)
		if err != nil {
			fmt.Fprintf(log, "Warning: some keyless Helm ECR targets were skipped: %v\n", err)
		}
		var roleARNs []string
		publicEnabled := false
		for _, t := range targets {
			if t.Public {
				publicEnabled = true
				continue
			}
			if t.TargetRoleArn != "" {
				roleARNs = append(roleARNs, t.TargetRoleArn)
			}
		}
		if len(roleARNs) > 0 {
			tfvars["helm_repo_pull_target_role_arns"] = roleARNs
		}
		if publicEnabled {
			tfvars["helm_repo_pull_public_enabled"] = true
		}
		if len(roleARNs) > 0 || publicEnabled {
			fmt.Fprintf(log, "Keyless Helm ECR: %d private target(s) + public=%v — pull identity via helm-repo-pull IRSA (native registry untouched)\n", len(roleARNs), publicEnabled)
		}
	}

	if len(modules) == 0 {
		return 0, nil
	}

	doc := map[string]any{"module": modules}
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return 0, fmt.Errorf("failed to encode _categories.tf.json: %w", err)
	}
	// _categories.tf.json carries decrypted connector credentials (Vault/Cloudflare/DockerHub/
	// Datadog/Grafana/Prometheus) — owner-only so a co-located uid can't read them off disk.
	if err := utils.WriteSecretFile(filepath.Join(workDir, "_categories.tf.json"), append(data, '\n')); err != nil {
		return 0, fmt.Errorf("failed to write _categories.tf.json: %w", err)
	}
	return len(modules), nil
}

// providerItem pairs a component's provider slug with its module item.
type providerItem struct {
	provider string
	item     ComponentItem
}

func secretItems(vc *types.ProjectConfig) []providerItem {
	out := make([]providerItem, 0, len(vc.Secrets))
	for _, s := range vc.Secrets {
		out = append(out, providerItem{
			provider: s.Provider,
			item:     ComponentItem{Name: s.Name, ProviderConfig: s.ProviderConfig},
		})
	}
	return out
}

// secretsProviderConfig returns the CONNECTION-level provider_config for the dominant secrets provider
// (the store's scope — Doppler project/config, Infisical workspace/env, 1Password vault — carried on the
// selected secrets' provider_config, homogeneous across the project). Mirrors registryProviderConfig:
// the secrets ComponentContext is otherwise Items-only, so a store that needs connection-level config
// (unlike vault's per-connection mount) reads it from here. First matching entry wins.
func secretsProviderConfig(vc *types.ProjectConfig, slug string) map[string]any {
	for _, s := range vc.Secrets {
		if s.Provider == slug {
			return s.ProviderConfig
		}
	}
	return nil
}

func registryItems(vc *types.ProjectConfig) []providerItem {
	out := make([]providerItem, 0, len(vc.ContainerRegistries))
	for _, r := range vc.ContainerRegistries {
		out = append(out, providerItem{
			provider: r.Provider,
			item:     ComponentItem{Name: r.Name, ProviderConfig: r.ProviderConfig},
		})
	}
	return out
}

// DominantRegistryPullSecret returns the name of the imagePullSecret the project's selected pluggable
// container registry creates (dockerhub/ghcr/…), or "" when the registry is native/none. The name is
// the dominant registry provider's slug + "-pull" — the convention every credential-based registry
// module uses for its dockerconfigjson secret (dockerhub → "dockerhub-pull"). The provisioner attaches
// this to generated app pods (manifests.Options.ImagePullSecrets) so a private pull authenticates;
// without it the secret the registry module creates is orphaned. Kept in lockstep with each registry
// module's `secret_name` — if that convention changes, change it here too.
func DominantRegistryPullSecret(vc *types.ProjectConfig) string {
	slug, _ := dominantProvider(registryItems(vc), io.Discard, "registry")
	if !IsPluggable(slug) {
		return ""
	}
	return slug + "-pull"
}

// dominantProvider picks the single pluggable provider for a homogeneous-MVP
// category and returns its items. Logs a warning if selections are mixed.
func dominantProvider(items []providerItem, log io.Writer, category string) (string, []ComponentItem) {
	chosen := ""
	for _, it := range items {
		if IsPluggable(it.provider) {
			if chosen == "" {
				chosen = it.provider
			} else if chosen != it.provider {
				fmt.Fprintf(log, "Warning: mixed %s providers selected (%s, %s) — using %s for all (MVP limitation).\n",
					category, chosen, it.provider, chosen)
			}
		}
	}
	if chosen == "" {
		return "", nil
	}
	out := make([]ComponentItem, 0, len(items))
	for _, it := range items {
		out = append(out, it.item)
	}
	return chosen, out
}

// relModulePath strips the leading "categories/" from a catalog module_path,
// since Compose joins it under the categories source root.
func relModulePath(modulePath string) string {
	const prefix = "categories/"
	if len(modulePath) > len(prefix) && modulePath[:len(prefix)] == prefix {
		return modulePath[len(prefix):]
	}
	return modulePath
}

// copyTree recursively copies src → dst (used to vendor a module into the work dir).
func copyTree(src, dst string) error {
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("module path is not a directory: %s", src)
	}
	return filepath.Walk(src, func(path string, fi os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if fi.IsDir() {
			return os.MkdirAll(target, 0755)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(target, data, fi.Mode())
	})
}
