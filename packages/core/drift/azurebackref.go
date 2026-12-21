// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package drift

import (
	"strings"

	tfjson "github.com/hashicorp/terraform-json"
)

// The hashicorp/azurerm half of the ASSIGNMENT BACK-REFERENCE tier.
//
// Measured on the Azure full bar (T2 runs 50712711658 and 50736478590, 2026-12-21, azurerm 5.16.0):
// the drift baseline minutes after a clean apply reported module.vnet[0].azurerm_virtual_network.this
// "modified" on `subnet`. The vnet module creates the virtual network with no inline `subnet` and
// each subnet as its own azurerm_subnet, the pattern the provider documents (the two conflict). The
// network is recorded with `subnet = []`, the subnets are created afterwards, and the network's Read
// (`subnet` is Optional+Computed, ConfigModeAttr — internal/services/network/resources/
// virtual_network) reports every one of them on the next refresh: the aws_route_table / aws_route
// mechanism again. The `[]` recorded value is why Tier 2 (undeclared_collection, null -> non-empty)
// no longer catches it on azurerm 5; on 4.x the recorded value was null.
//
// A gained element is dismissed only when it is exactly a managed azurerm_subnet in the same module
// instance and provider, present in both state views, of THIS network (virtual_network_name and
// resource_group_name), with the same id, name and address prefixes — and when the element's two
// attachments agree with state: its `security_group` is the network_security_group_id of the
// azurerm_subnet_network_security_group_association for that subnet ("" when none), and its
// `route_table_id` is that of the azurerm_subnet_route_table_association ("" when none). A subnet
// created out of band, a re-addressed subnet, or an NSG or route table attached out of band does not
// match, and the network stays drift. The rest of a subnet's properties (service endpoints,
// delegation, policies) are the azurerm_subnet resource's own attributes and are reported there.
// Every recorded element must survive, and at least one must be gained.

// azurermProviderSuffix identifies the azurerm provider under either registry host.
const azurermProviderSuffix = "/hashicorp/azurerm"

// azureBackReferenceRoots dispatches an azurerm resource to the rule that knows its type.
func azureBackReferenceRoots(rc *tfjson.ResourceChange, before, after map[string]any, st *stateIndex) []string {
	sib := siblingScope{st: st, provider: rc.ProviderName, module: rc.ModuleAddress}
	if rc.Type == "azurerm_virtual_network" {
		return azureVNetSubnets(before, after, sib)
	}
	return nil
}

// azureVNetSubnets verifies that a virtual network's `subnet` set only gained the managed subnets
// (and their managed attachments) of this network.
func azureVNetSubnets(before, after map[string]any, sib siblingScope) []string {
	vnet, ok := sameNonEmpty(before, after, "name")
	if !ok {
		return nil
	}
	rg, ok := sameNonEmpty(before, after, "resource_group_name")
	if !ok {
		return nil
	}
	prior, okB := vnetSubnetKeys(before["subnet"])
	now, okA := vnetSubnetKeys(after["subnet"])
	if !okB || !okA {
		return nil
	}
	nsg := sib.attachmentBySubnet("azurerm_subnet_network_security_group_association", "network_security_group_id")
	rt := sib.attachmentBySubnet("azurerm_subnet_route_table_association", "route_table_id")
	declared := sib.declared("azurerm_subnet", func(v map[string]any) []string {
		if n, _ := v["virtual_network_name"].(string); n != vnet {
			return nil
		}
		if g, _ := v["resource_group_name"].(string); !strings.EqualFold(g, rg) {
			return nil
		}
		id, _ := v["id"].(string)
		k, ok := subnetKey(id, v["name"], v["address_prefixes"], nsg[strings.ToLower(id)], rt[strings.ToLower(id)])
		if !ok {
			return nil
		}
		return []string{k}
	})
	if !gainedOnly(prior, now, declared) {
		return nil
	}
	return []string{"subnet"}
}

// vnetSubnetKeys renders each element of a network's `subnet` set as a subnetKey. null is the
// empty set; an element that cannot be read refuses the whole set.
func vnetSubnetKeys(v any) (map[string]struct{}, bool) {
	out := map[string]struct{}{}
	if v == nil {
		return out, true
	}
	list, ok := v.([]any)
	if !ok {
		return nil, false
	}
	for _, e := range list {
		m, ok := e.(map[string]any)
		if !ok {
			return nil, false
		}
		id, _ := m["id"].(string)
		sg, okS := stringOrNull(m["security_group"])
		rt, okR := stringOrNull(m["route_table_id"])
		if !okS || !okR {
			return nil, false
		}
		k, ok := subnetKey(id, m["name"], m["address_prefixes"], sg, rt)
		if !ok {
			return nil, false
		}
		out[k] = struct{}{}
	}
	return out, true
}

// subnetKey renders a subnet's identity and attachments: id, name, address prefixes in order, NSG
// and route table ids (both compared case-insensitively, as Azure resource ids are). id and name
// must be non-empty and the prefixes a non-empty list of strings.
func subnetKey(id string, name, prefixes any, nsg, rt string) (string, bool) {
	n, ok := name.(string)
	if !ok || n == "" || id == "" {
		return "", false
	}
	p, ok := stringList(prefixes)
	if !ok || len(p) == 0 {
		return "", false
	}
	return strings.ToLower(id) + "\x00" + n + "\x00" + strings.Join(p, ",") + "\x00" +
		strings.ToLower(nsg) + "\x00" + strings.ToLower(rt), true
}

// attachmentBySubnet maps a subnet id to the value of attr on the managed attachment of type typ
// that names it (subnet_id), for attachments in scope whose recorded and refreshed values agree. An
// attachment the two views disagree on vouches for nothing, so its subnet maps to a value no element
// can carry.
func (s siblingScope) attachmentBySubnet(typ, attr string) map[string]string {
	out := map[string]string{}
	for addr, live := range s.st.refreshed {
		if !s.holds(live, typ) {
			continue
		}
		subnet, _ := live.values["subnet_id"].(string)
		subnet = strings.ToLower(subnet)
		val, _ := live.values[attr].(string)
		if subnet == "" {
			continue
		}
		rec, ok := s.st.recorded[addr]
		recVal, _ := rec.values[attr].(string)
		if !ok || !s.holds(rec, typ) || recVal != val || val == "" {
			out[subnet] = "\x00unverifiable"
			continue
		}
		out[subnet] = val
	}
	return out
}
