// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The default StorageClass names a CSI driver, and naming the wrong one fails SILENTLY.
//
// `volumeBindingMode: WaitForFirstConsumer` means nothing happens until a pod wants the volume, and
// when nothing then happens the only symptom is the scheduler giving up on the POD:
//
//	Warning FailedScheduling  running PreBind plugin "VolumeBinding":
//	                          binding volumes: context deadline exceeded
//
// No event on the class, no event naming the provisioner, nothing in any Application's health that
// points at storage. aws/addons run 33243599078 lost six Applications to it — harbor,
// kube-prometheus-stack, loki, minio, tempo and vault, every one a chart that owns a volume — while
// the twelve that own none went Healthy+Synced. It survived that long because no earlier aws cell
// provisions a PVC AT ALL: floor, gitops, byo-iac and day2 install only controllers.
//
// The two names differ by a substring, which is exactly the kind of thing a reviewer's eye slides
// over:
//
//	ebs.csi.aws.com            ← the aws-ebs-csi-driver EKS add-on, which this cluster installs
//	ebs.csi.eks.amazonaws.com  ← EKS AUTO MODE's built-in storage capability, which it does not
//
// So this is asserted against the tofu that decides which of the two the cluster gets, not against
// a constant retyped here. Switch the cluster to Auto Mode and the add-on disappears from the EKS
// module; this test then fails and the class has to be revisited, rather than the cluster silently losing
// every volume again.
package argocd

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hashicorp/hcl/v2"
	"github.com/hashicorp/hcl/v2/hclsyntax"
	"github.com/zclconf/go-cty/cty"
)

// ebsCSIDriverName is the CSIDriver the `aws-ebs-csi-driver` add-on registers. MEASURED from the
// upstream chart, not remembered:
//
//	helm template ebs aws-ebs-csi-driver/aws-ebs-csi-driver | grep -A2 'kind: CSIDriver'
//	  → name: ebs.csi.aws.com
const ebsCSIDriverName = "ebs.csi.aws.com"

// autoModeEBSDriverName is the other one, kept so the test can say WHICH wrong answer it found.
const autoModeEBSDriverName = "ebs.csi.eks.amazonaws.com"

// ebsCSIAddonName is the EKS add-on that registers ebsCSIDriverName.
const ebsCSIAddonName = "aws-ebs-csi-driver"

// eksModuleInstallsAddon parses every .tf file under dir and reports whether any of them declares
// the named EKS add-on: as an `aws_eks_addon` resource whose addon_name is that literal, or as an
// entry of a module call's `addons` map (keyed by the name, or carrying it as `name`).
func eksModuleInstallsAddon(dir, addon string) (bool, error) {
	paths, err := filepath.Glob(filepath.Join(dir, "*.tf"))
	if err != nil {
		return false, err
	}
	if len(paths) == 0 {
		return false, os.ErrNotExist
	}
	isAddon := func(e hclsyntax.Expression) bool {
		v, d := e.Value(nil)
		return !d.HasErrors() && v.IsKnown() && !v.IsNull() && v.Type().Equals(cty.String) && v.AsString() == addon
	}
	for _, p := range paths {
		src, err := os.ReadFile(p)
		if err != nil {
			return false, err
		}
		f, diags := hclsyntax.ParseConfig(src, p, hcl.InitialPos)
		if diags.HasErrors() {
			return false, diags
		}
		for _, b := range f.Body.(*hclsyntax.Body).Blocks {
			switch {
			case b.Type == "resource" && len(b.Labels) == 2 && b.Labels[0] == "aws_eks_addon":
				if a, ok := b.Body.Attributes["addon_name"]; ok && isAddon(a.Expr) {
					return true, nil
				}
			case b.Type == "module":
				a, ok := b.Body.Attributes["addons"]
				if !ok {
					continue
				}
				obj, ok := a.Expr.(*hclsyntax.ObjectConsExpr)
				if !ok {
					continue
				}
				for _, item := range obj.Items {
					if hcl.ExprAsKeyword(item.KeyExpr) == addon || isAddon(item.KeyExpr) {
						return true, nil
					}
					if inner, ok := item.ValueExpr.(*hclsyntax.ObjectConsExpr); ok {
						for _, f := range inner.Items {
							if hcl.ExprAsKeyword(f.KeyExpr) == "name" && isAddon(f.ValueExpr) {
								return true, nil
							}
						}
					}
				}
			}
		}
	}
	return false, nil
}

func TestAWSDefaultStorageClassNamesTheDriverTheClusterInstalls(t *testing.T) {
	repoRoot := filepath.Join("..", "..", "..")

	// 1 · The cluster installs the add-on — i.e. it is NOT EKS Auto Mode, whose storage capability
	//     is built in and registers the other driver name.
	installs, err := eksModuleInstallsAddon(filepath.Join(repoRoot, "infra", "templates", "project", "aws", "modules", "eks"), ebsCSIAddonName)
	if err != nil {
		t.Fatalf("reading the EKS module: %v — refusing to report the provisioner as correct against a module that cannot be read", err)
	}
	if !installs {
		t.Fatalf("the EKS module no longer installs the " + ebsCSIAddonName + " add-on. The default " +
			"StorageClass's provisioner is derived from that choice, so it must be revisited: an " +
			"Auto Mode cluster wants " + autoModeEBSDriverName + ", an add-on cluster wants " + ebsCSIDriverName + ".")
	}

	// 2 · The class names that add-on's driver.
	sc, err := os.ReadFile(filepath.Join(repoRoot, "infra", "templates", "argocd", "storage-class-gp3.yaml"))
	if err != nil {
		t.Fatalf("reading the gp3 StorageClass: %v", err)
	}
	body := string(sc)
	// The comment block names both drivers deliberately, so match the DIRECTIVE line, not the file.
	var provisioner string
	for _, ln := range strings.Split(body, "\n") {
		if strings.HasPrefix(ln, "provisioner:") {
			provisioner = strings.TrimSpace(strings.TrimPrefix(ln, "provisioner:"))
		}
	}
	if provisioner == "" {
		t.Fatal("no `provisioner:` directive in storage-class-gp3.yaml — this test would otherwise pass having matched nothing")
	}
	if provisioner == autoModeEBSDriverName {
		t.Fatalf("the default StorageClass names %s, which is EKS AUTO MODE's driver. This cluster "+
			"installs the aws-ebs-csi-driver add-on, which registers %s — so NO controller watches "+
			"this class, every PVC stays Pending, and the only symptom is the scheduler's "+
			"`VolumeBinding: binding volumes: context deadline exceeded` on the pod.",
			provisioner, ebsCSIDriverName)
	}
	if provisioner != ebsCSIDriverName {
		t.Fatalf("the default StorageClass names %q; the add-on this cluster installs registers %q", provisioner, ebsCSIDriverName)
	}
}
