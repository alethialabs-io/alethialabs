// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"fmt"
	"io"
	"regexp"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/alethialabs-io/alethialabs/packages/core/utils"
)

// Velero is keyless (#10668). Its bucket is reached through the cloud's workload identity — IRSA on
// AWS, GKE Workload Identity on Google, Entra Workload ID on Azure — and the chart's credentials
// Secret is switched off. Hetzner Object Storage has no workload identity, so it is the ONE named
// exception: an S3 key pair, scoped to the backup bucket, delivered as the add-on's runner-seeded
// Secret and loaded with `credentials.extraSecretRef`.
//
// The console's catalog (apps/console/lib/addons/catalog.ts, the velero entry) is where that is
// decided. This file is the runner's half: it holds the rendered values to the same rule, because
// two things reach them that the catalog's schema cannot see — a raw Helm-values override (merged
// last, after the schema) and a configuration stored before the static field was retired.

// veleroAddOnID is the catalog id this file governs.
const veleroAddOnID = "velero"

// veleroHetznerS3Endpoint is Hetzner Object Storage's S3 endpoint shape.
//
// MIRRORED in TypeScript as HETZNER_S3_ENDPOINT in apps/console/lib/addons/catalog.ts. A drift in
// either direction fails safe on this side: an endpoint this pattern does not accept loses its key
// pair here, so velero reports its location Unavailable rather than holding a key the product did not
// name as an exception.
var veleroHetznerS3Endpoint = regexp.MustCompile(`^https://[a-z0-9-]+\.your-objectstorage\.com/?$`)

// veleroHetznerKeys are the only Secret keys the Hetzner exception may seed: the S3 plugin's SDK reads
// them from the environment the chart's `envFrom` builds. Mirrors VELERO_HETZNER_KEY_FIELDS.
var veleroHetznerKeys = map[string]bool{"AWS_ACCESS_KEY_ID": true, "AWS_SECRET_ACCESS_KEY": true}

// EnforceVeleroKeyless holds every velero install in `addons` to the keyless rule, in place, BEFORE
// the add-on Secrets are seeded and the Applications render — so neither the cluster nor, in gitops
// mode, the customer's repository ever receives what it removes.
//
//  1. The chart never builds or mounts a credentials Secret: `credentials.useSecret` is forced false,
//     and `secretContents` and `existingSecret` are dropped. On AWS this is load-bearing: the S3
//     plugin blanks the IRSA environment whenever the chart's credentials file is mounted.
//  2. `credentials.extraSecretRef` survives only as the Hetzner exception: it must name this add-on's
//     own runner-seeded Secret, and the backup location must point at a Hetzner endpoint.
//  3. Without that exception there is nothing to seed. The SecretRef is cleared, and the Secret an
//     earlier deploy seeded — which may still hold a key from the retired static field — is deleted.
//     With it, the SecretRef is narrowed to the two key names and carries no static data.
//
// Each removal is reported on stderr, because each one means a stored configuration asked for
// something the product no longer does.
func EnforceVeleroKeyless(addons []types.AddOnInstall, stdout, stderr io.Writer) {
	for i := range addons {
		a := &addons[i]
		if a.ID != veleroAddOnID || a.IsByo() {
			continue
		}
		if enforceVeleroValues(a, stderr) {
			narrowVeleroSecretRef(a)
			continue
		}
		a.SecretRef = nil
		retireVeleroSecret(a.Namespace, stdout, stderr)
	}
}

// enforceVeleroValues applies rules 1 and 2 to one velero install's values and reports whether the
// Hetzner exception stands.
func enforceVeleroValues(a *types.AddOnInstall, stderr io.Writer) bool {
	if a.Values == nil {
		a.Values = map[string]interface{}{}
	}
	creds, _ := a.Values["credentials"].(map[string]interface{})
	if creds == nil {
		creds = map[string]interface{}{}
	}
	for _, key := range []string{"secretContents", "existingSecret"} {
		if _, present := creds[key]; present {
			delete(creds, key)
			fmt.Fprintf(stderr, "Warning: add-on velero: dropped credentials.%s — velero is keyless; a stored cloud key is not delivered\n", key)
		}
	}
	if v, present := creds["useSecret"]; present && v != false {
		fmt.Fprintf(stderr, "Warning: add-on velero: credentials.useSecret forced to false — a mounted credentials file disables workload identity\n")
	}
	creds["useSecret"] = false

	hetzner := false
	if ref, present := creds["extraSecretRef"]; present {
		name, _ := ref.(string)
		switch {
		case a.SecretRef == nil || name == "" || name != a.SecretRef.SecretName:
			fmt.Fprintf(stderr, "Warning: add-on velero: dropped credentials.extraSecretRef — it does not name the add-on's own Secret\n")
			delete(creds, "extraSecretRef")
		case !veleroUsesHetznerEndpoint(a.Values):
			fmt.Fprintf(stderr, "Warning: add-on velero: dropped credentials.extraSecretRef — stored keys are accepted only for Hetzner Object Storage\n")
			delete(creds, "extraSecretRef")
		default:
			hetzner = true
		}
	}
	a.Values["credentials"] = creds
	return hetzner
}

// veleroUsesHetznerEndpoint reports whether every backup location in the values points at a Hetzner
// Object Storage endpoint (and there is at least one). One location elsewhere is enough to refuse: the
// key pair is loaded into the whole pod, not into one location.
func veleroUsesHetznerEndpoint(values map[string]interface{}) bool {
	cfg, _ := values["configuration"].(map[string]interface{})
	locations, _ := cfg["backupStorageLocation"].([]interface{})
	if len(locations) == 0 {
		return false
	}
	for _, l := range locations {
		loc, _ := l.(map[string]interface{})
		if provider, _ := loc["provider"].(string); provider != "aws" {
			return false
		}
		conf, _ := loc["config"].(map[string]interface{})
		url, _ := conf["s3Url"].(string)
		if !veleroHetznerS3Endpoint.MatchString(strings.TrimSpace(url)) {
			return false
		}
	}
	return true
}

// narrowVeleroSecretRef keeps only the Hetzner key names in the SecretRef and drops its static data:
// the exception is the key pair and nothing else.
func narrowVeleroSecretRef(a *types.AddOnInstall) {
	if a.SecretRef == nil {
		return
	}
	keys := make([]string, 0, len(a.SecretRef.Keys))
	for _, k := range a.SecretRef.Keys {
		if veleroHetznerKeys[k] {
			keys = append(keys, k)
		}
	}
	a.SecretRef.Keys = keys
	a.SecretRef.StaticData = nil
}

// retireVeleroSecret deletes the runner-seeded velero Secret in `namespace`, if one exists. It is
// selected by the marketplace labels the seeding path stamps, so nothing else in the namespace — the
// chart's own objects included — can match. Best-effort: a failure is reported, never fatal.
func retireVeleroSecret(namespace string, stdout, stderr io.Writer) {
	if !k8sNameRe.MatchString(namespace) {
		fmt.Fprintf(stderr, "Warning: add-on velero: not retiring credentials in oddly-named namespace %q\n", namespace)
		return
	}
	cmd := retireVeleroSecretCommand(namespace)
	if err := utils.ExecuteCommand(cmd, ".", nil, stdout, stderr); err != nil {
		fmt.Fprintf(stderr, "Warning: add-on velero: could not remove its earlier credentials Secret in %s: %v\n", namespace, err)
	}
}

// retireVeleroSecretCommand is the kubectl command retireVeleroSecret runs.
func retireVeleroSecretCommand(namespace string) string {
	return fmt.Sprintf(
		"kubectl delete secret -n %s -l alethia.io/managed-by=addon-marketplace,%s=%s --ignore-not-found=true",
		namespace, addonSecretLabelKey, veleroAddOnID,
	)
}
