// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"bytes"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// veleroLocation builds the values fragment the console renders for one backup location.
func veleroLocation(provider, s3URL string) map[string]interface{} {
	loc := map[string]interface{}{"name": "default", "provider": provider, "bucket": "backups"}
	if s3URL != "" {
		loc["config"] = map[string]interface{}{"region": "fsn1", "s3Url": s3URL}
	}
	return map[string]interface{}{"backupStorageLocation": []interface{}{loc}}
}

// veleroInstall is a velero AddOnInstall with the given credentials block, location and SecretRef.
func veleroInstall(creds map[string]interface{}, cfg map[string]interface{}, ref *types.AddOnSecretRef) types.AddOnInstall {
	values := map[string]interface{}{"configuration": cfg}
	if creds != nil {
		values["credentials"] = creds
	}
	return types.AddOnInstall{ID: "velero", Mode: "managed", Namespace: "velero", Values: values, SecretRef: ref}
}

// hetznerRef is the SecretRef the console resolves for the Hetzner exception.
func hetznerRef(keys ...string) *types.AddOnSecretRef {
	return &types.AddOnSecretRef{SecretName: "alethia-addon-velero", Namespace: "velero", Keys: keys}
}

// credsOf reads the credentials block back out of an install's values.
func credsOf(t *testing.T, a types.AddOnInstall) map[string]interface{} {
	t.Helper()
	c, ok := a.Values["credentials"].(map[string]interface{})
	if !ok {
		t.Fatalf("values carry no credentials block: %#v", a.Values)
	}
	return c
}

// TestEnforceVeleroKeyless_KeylessClearsRefAndRetiresSecret pins the keyless path: no exception means
// nothing to seed, and the Secret an earlier deploy seeded (the retired static field's home) is
// deleted by its marketplace labels.
func TestEnforceVeleroKeyless_KeylessClearsRefAndRetiresSecret(t *testing.T) {
	stub := newKubectlStub(t, 0)
	addons := []types.AddOnInstall{veleroInstall(
		map[string]interface{}{"useSecret": false},
		veleroLocation("aws", ""),
		&types.AddOnSecretRef{SecretName: "alethia-addon-velero", Namespace: "velero", Keys: []string{"cloud"}},
	)}
	var out, errb bytes.Buffer
	EnforceVeleroKeyless(addons, &out, &errb)

	if addons[0].SecretRef != nil {
		t.Errorf("keyless velero must seed nothing, got SecretRef %#v", addons[0].SecretRef)
	}
	if got := credsOf(t, addons[0])["useSecret"]; got != false {
		t.Errorf("useSecret = %v, want false", got)
	}
	want := "delete secret -n velero -l alethia.io/managed-by=addon-marketplace,alethia.io/addon-secret=velero --ignore-not-found=true"
	if !stub.calledWith(want) {
		t.Errorf("stale Secret not retired; kubectl calls: %v", stub.calls())
	}
}

// TestEnforceVeleroKeyless_StripsStaticCredentialOverride covers a raw Helm-values override that
// carries a static credential: it never reaches the rendered values (or a gitops repository).
func TestEnforceVeleroKeyless_StripsStaticCredentialOverride(t *testing.T) {
	newKubectlStub(t, 0)
	addons := []types.AddOnInstall{veleroInstall(
		map[string]interface{}{
			"useSecret":      true,
			"existingSecret": "someone-elses-secret",
			"secretContents": map[string]interface{}{"cloud": "[default]\naws_access_key_id=SENTINEL"},
		},
		veleroLocation("aws", ""),
		nil,
	)}
	var out, errb bytes.Buffer
	EnforceVeleroKeyless(addons, &out, &errb)

	creds := credsOf(t, addons[0])
	for _, k := range []string{"secretContents", "existingSecret"} {
		if _, present := creds[k]; present {
			t.Errorf("credentials.%s survived", k)
		}
	}
	if creds["useSecret"] != false {
		t.Errorf("useSecret = %v, want false", creds["useSecret"])
	}
	if strings.Contains(errb.String(), "SENTINEL") {
		t.Errorf("a warning echoed the credential: %s", errb.String())
	}
	if !strings.Contains(errb.String(), "secretContents") {
		t.Errorf("the removal was not reported: %s", errb.String())
	}
}

// TestEnforceVeleroKeyless_HetznerExceptionStands pins the one exception: a Hetzner endpoint and the
// add-on's own Secret keep the key pair, narrowed to the two key names, and nothing is deleted.
func TestEnforceVeleroKeyless_HetznerExceptionStands(t *testing.T) {
	stub := newKubectlStub(t, 0)
	ref := hetznerRef("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "cloud")
	ref.StaticData = map[string]string{"x": "y"}
	addons := []types.AddOnInstall{veleroInstall(
		map[string]interface{}{"useSecret": false, "extraSecretRef": "alethia-addon-velero"},
		veleroLocation("aws", "https://fsn1.your-objectstorage.com"),
		ref,
	)}
	var out, errb bytes.Buffer
	EnforceVeleroKeyless(addons, &out, &errb)

	if addons[0].SecretRef == nil {
		t.Fatal("the Hetzner exception lost its SecretRef")
	}
	if got := strings.Join(addons[0].SecretRef.Keys, ","); got != "AWS_ACCESS_KEY_ID,AWS_SECRET_ACCESS_KEY" {
		t.Errorf("SecretRef keys = %s, want only the Hetzner pair", got)
	}
	if addons[0].SecretRef.StaticData != nil {
		t.Errorf("static data survived: %#v", addons[0].SecretRef.StaticData)
	}
	if credsOf(t, addons[0])["extraSecretRef"] != "alethia-addon-velero" {
		t.Errorf("extraSecretRef dropped on the Hetzner path")
	}
	if len(stub.calls()) != 0 {
		t.Errorf("the Hetzner path must not delete anything; kubectl calls: %v", stub.calls())
	}
}

// TestEnforceVeleroKeyless_RefusesKeysOffHetzner covers the exception's two conditions failing: an
// endpoint that is not Hetzner's, and an extraSecretRef naming some other Secret. Either way the key
// pair is not loaded and the Secret is retired.
func TestEnforceVeleroKeyless_RefusesKeysOffHetzner(t *testing.T) {
	cases := map[string]types.AddOnInstall{
		"non-hetzner endpoint": veleroInstall(
			map[string]interface{}{"extraSecretRef": "alethia-addon-velero"},
			veleroLocation("aws", "https://oss-eu-central-1.aliyuncs.com"),
			hetznerRef("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"),
		),
		"aws s3 itself": veleroInstall(
			map[string]interface{}{"extraSecretRef": "alethia-addon-velero"},
			veleroLocation("aws", ""),
			hetznerRef("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"),
		),
		"foreign secret": veleroInstall(
			map[string]interface{}{"extraSecretRef": "kube-system-admin"},
			veleroLocation("aws", "https://fsn1.your-objectstorage.com"),
			hetznerRef("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"),
		),
		"look-alike host": veleroInstall(
			map[string]interface{}{"extraSecretRef": "alethia-addon-velero"},
			veleroLocation("aws", "https://fsn1.your-objectstorage.com.attacker.example"),
			hetznerRef("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"),
		),
	}
	for name, install := range cases {
		t.Run(name, func(t *testing.T) {
			stub := newKubectlStub(t, 0)
			addons := []types.AddOnInstall{install}
			var out, errb bytes.Buffer
			EnforceVeleroKeyless(addons, &out, &errb)
			if _, present := credsOf(t, addons[0])["extraSecretRef"]; present {
				t.Error("extraSecretRef survived")
			}
			if addons[0].SecretRef != nil {
				t.Errorf("SecretRef survived: %#v", addons[0].SecretRef)
			}
			if !stub.calledWith("delete secret -n velero") {
				t.Errorf("Secret not retired; kubectl calls: %v", stub.calls())
			}
		})
	}
}

// TestEnforceVeleroKeyless_LeavesOtherAddOnsAlone: the rule is velero's, not a general one, and a BYO
// chart that happens to be called velero is the customer's own.
func TestEnforceVeleroKeyless_LeavesOtherAddOnsAlone(t *testing.T) {
	stub := newKubectlStub(t, 0)
	minio := types.AddOnInstall{
		ID: "minio", Namespace: "minio",
		Values:    map[string]interface{}{"existingSecret": "alethia-addon-minio"},
		SecretRef: &types.AddOnSecretRef{SecretName: "alethia-addon-minio", Namespace: "minio", Keys: []string{"rootPassword"}},
	}
	byo := veleroInstall(map[string]interface{}{"useSecret": true}, veleroLocation("aws", ""), nil)
	byo.Byo = true
	addons := []types.AddOnInstall{minio, byo}
	var out, errb bytes.Buffer
	EnforceVeleroKeyless(addons, &out, &errb)

	if addons[0].SecretRef == nil || addons[0].Values["existingSecret"] != "alethia-addon-minio" {
		t.Errorf("minio was touched: %#v", addons[0])
	}
	if credsOf(t, addons[1])["useSecret"] != true {
		t.Errorf("a BYO chart named velero was rewritten")
	}
	if len(stub.calls()) != 0 {
		t.Errorf("unexpected kubectl calls: %v", stub.calls())
	}
}

// TestRetireVeleroSecret_RefusesOddNamespace: the namespace interpolates into a shell command, so a
// value that is not a DNS label is never run.
func TestRetireVeleroSecret_RefusesOddNamespace(t *testing.T) {
	stub := newKubectlStub(t, 0)
	var out, errb bytes.Buffer
	retireVeleroSecret("velero; rm -rf /", &out, &errb)
	if len(stub.calls()) != 0 {
		t.Errorf("kubectl ran for an invalid namespace: %v", stub.calls())
	}
}
