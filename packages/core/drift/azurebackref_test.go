// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package drift

import (
	"testing"

	tfjson "github.com/hashicorp/terraform-json"
)

// The shape measured on the Azure full bar (T2 run 50736478590, azurerm 5.16.0): the network was
// recorded with `subnet = []` and its first refresh reported the four azurerm_subnet resources the
// vnet module creates, the private one carrying the NSG its association attached.
const (
	azProv    = "registry.opentofu.org/hashicorp/azurerm"
	azMod     = "module.vnet[0]"
	azVNet    = "module.vnet[0].azurerm_virtual_network.this"
	azVNetNm  = "alethia-nl-1-vnet"
	azRG      = "rg-alethia-nl-1"
	azSubBase = "/subscriptions/s/resourceGroups/rg-alethia-nl-1/providers/Microsoft.Network/virtualNetworks/alethia-nl-1-vnet/subnets/"
	azNSG     = "/subscriptions/s/resourceGroups/rg-alethia-nl-1/providers/Microsoft.Network/networkSecurityGroups/alethia-nl-1-private-nsg"
)

// azSubnet is one azurerm_subnet's state values.
func azSubnet(name, prefix string) map[string]any {
	return map[string]any{
		"id": azSubBase + name, "name": name, "resource_group_name": azRG, "virtual_network_name": azVNetNm,
		"address_prefixes": []any{prefix},
	}
}

// azElement is the network's `subnet` element for a subnet, as the network's Read reports it.
func azElement(name, prefix, nsg string) map[string]any {
	return map[string]any{
		"id": azSubBase + name, "name": name, "address_prefixes": []any{prefix}, "security_group": nsg,
		"route_table_id": "", "delegation": []any{}, "service_endpoint": []any{}, "service_endpoint_policy_ids": []any{},
		"default_outbound_access_enabled": true, "private_endpoint_network_policies": "Disabled",
		"private_link_service_network_policies_enabled": true,
	}
}

// azVNetPlan is the refresh-only plan: the network's subnet set went from [] to the elements, with
// the managed subnets and the private subnet's NSG association in state.
func azVNetPlan() *tfjson.Plan {
	vnet := func(subnets []any) map[string]any {
		return map[string]any{"id": "/vnet", "name": azVNetNm, "resource_group_name": azRG, "address_space": []any{"10.0.0.0/16"}, "subnet": subnets}
	}
	after := []any{
		azElement("private", "10.0.0.0/20", azNSG),
		azElement("public", "10.0.16.0/20", ""),
		azElement("db", "10.0.32.0/20", ""),
	}
	res := func(addr, typ string, v map[string]any) *tfjson.StateResource {
		return &tfjson.StateResource{Address: addr, Mode: tfjson.ManagedResourceMode, Type: typ, ProviderName: azProv, AttributeValues: v}
	}
	return &tfjson.Plan{
		PriorState: &tfjson.State{Values: &tfjson.StateValues{RootModule: &tfjson.StateModule{ChildModules: []*tfjson.StateModule{{
			Address: azMod,
			Resources: []*tfjson.StateResource{
				res(azVNet, "azurerm_virtual_network", vnet(after)),
				res(azMod+".azurerm_subnet.private", "azurerm_subnet", azSubnet("private", "10.0.0.0/20")),
				res(azMod+".azurerm_subnet.public", "azurerm_subnet", azSubnet("public", "10.0.16.0/20")),
				res(azMod+".azurerm_subnet.database", "azurerm_subnet", azSubnet("db", "10.0.32.0/20")),
				res(azMod+".azurerm_subnet_network_security_group_association.private", "azurerm_subnet_network_security_group_association",
					map[string]any{"subnet_id": azSubBase + "private", "network_security_group_id": azNSG}),
			},
		}}}}},
		ResourceDrift: []*tfjson.ResourceChange{{
			Address: azVNet, ModuleAddress: azMod, Mode: tfjson.ManagedResourceMode, Type: "azurerm_virtual_network", ProviderName: azProv,
			Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionUpdate}, Before: vnet([]any{}), After: vnet(after)},
		}},
	}
}

// azAfter returns the drift entry's refreshed subnet elements.
func azAfter(p *tfjson.Plan) []any {
	return p.ResourceDrift[0].Change.After.(map[string]any)["subnet"].([]any)
}

// azState returns the state resource at addr.
func azState(t *testing.T, p *tfjson.Plan, addr string) *tfjson.StateResource {
	t.Helper()
	for _, r := range p.PriorState.Values.RootModule.ChildModules[0].Resources {
		if r.Address == addr {
			return r
		}
	}
	t.Fatalf("no state resource %s", addr)
	return nil
}

// TestAzureVNetGainedItsOwnSubnetsIsNotDrift is the measured false positive.
func TestAzureVNetGainedItsOwnSubnetsIsNotDrift(t *testing.T) {
	assertDrift(t, Analyze(azVNetPlan()), false, ReasonAssignmentBackReference)
	p := azVNetPlan()
	p.ResourceDrift[0].Change.Before.(map[string]any)["subnet"] = nil
	assertDrift(t, Analyze(p), false, ReasonAssignmentBackReference)
}

// TestAzureVNetSubnetNarrowings: every way the gained set could hide a real change stays drift.
func TestAzureVNetSubnetNarrowings(t *testing.T) {
	cases := map[string]func(t *testing.T, p *tfjson.Plan){
		"a subnet created out of band": func(t *testing.T, p *tfjson.Plan) {
			p.ResourceDrift[0].Change.After.(map[string]any)["subnet"] = append(azAfter(p), azElement("rogue", "10.0.64.0/20", ""))
		},
		"a subnet re-addressed": func(t *testing.T, p *tfjson.Plan) {
			azAfter(p)[1].(map[string]any)["address_prefixes"] = []any{"10.0.99.0/24"}
		},
		"an NSG attached out of band": func(t *testing.T, p *tfjson.Plan) {
			azAfter(p)[1].(map[string]any)["security_group"] = azNSG
		},
		"the NSG association names another NSG": func(t *testing.T, p *tfjson.Plan) {
			azState(t, p, azMod+".azurerm_subnet_network_security_group_association.private").AttributeValues["network_security_group_id"] = "/other-nsg"
		},
		"a route table attached out of band": func(t *testing.T, p *tfjson.Plan) {
			azAfter(p)[2].(map[string]any)["route_table_id"] = "/rt"
		},
		"a subnet of ANOTHER network": func(t *testing.T, p *tfjson.Plan) {
			azState(t, p, azMod+".azurerm_subnet.public").AttributeValues["virtual_network_name"] = "other-vnet"
		},
		"a subnet in ANOTHER resource group": func(t *testing.T, p *tfjson.Plan) {
			azState(t, p, azMod+".azurerm_subnet.public").AttributeValues["resource_group_name"] = "rg-other"
		},
		"a managed subnet with no address prefixes": func(t *testing.T, p *tfjson.Plan) {
			azState(t, p, azMod+".azurerm_subnet.public").AttributeValues["address_prefixes"] = []any{}
		},
		"a recorded subnet was REMOVED": func(t *testing.T, p *tfjson.Plan) {
			p.ResourceDrift[0].Change.Before.(map[string]any)["subnet"] = []any{azElement("gone", "10.0.80.0/20", "")}
		},
		"an element with no id": func(t *testing.T, p *tfjson.Plan) {
			delete(azAfter(p)[0].(map[string]any), "id")
		},
		"an element whose security_group is not a string": func(t *testing.T, p *tfjson.Plan) {
			azAfter(p)[0].(map[string]any)["security_group"] = 1.0
		},
		"an element that is not an object": func(t *testing.T, p *tfjson.Plan) {
			p.ResourceDrift[0].Change.After.(map[string]any)["subnet"] = append(azAfter(p), "x")
		},
		"a subnet set that is not a list": func(t *testing.T, p *tfjson.Plan) {
			p.ResourceDrift[0].Change.After.(map[string]any)["subnet"] = "x"
		},
		"the network was renamed": func(t *testing.T, p *tfjson.Plan) {
			p.ResourceDrift[0].Change.After.(map[string]any)["name"] = "renamed"
		},
		"no resource group recorded": func(t *testing.T, p *tfjson.Plan) {
			delete(p.ResourceDrift[0].Change.Before.(map[string]any), "resource_group_name")
		},
		"a managed subnet with no name": func(t *testing.T, p *tfjson.Plan) {
			azState(t, p, azMod+".azurerm_subnet.public").AttributeValues["name"] = nil
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			p := azVNetPlan()
			mutate(t, p)
			assertDrift(t, Analyze(p), true, "")
		})
	}
}

// TestAzureAttachmentBySubnet: an association whose two views disagree, or with no NSG, vouches for
// nothing; one with no subnet id is skipped; one of another type is not read.
func TestAzureAttachmentBySubnet(t *testing.T) {
	const typ = "azurerm_subnet_network_security_group_association"
	st := &stateIndex{
		refreshed: map[string]stateObject{
			"a.changed": {mode: tfjson.ManagedResourceMode, typ: typ, provider: azProv, module: "m", values: map[string]any{"subnet_id": "/S1", "network_security_group_id": "/nsg-new"}},
			"a.empty":   {mode: tfjson.ManagedResourceMode, typ: typ, provider: azProv, module: "m", values: map[string]any{"subnet_id": "/s2", "network_security_group_id": ""}},
			"a.nosub":   {mode: tfjson.ManagedResourceMode, typ: typ, provider: azProv, module: "m", values: map[string]any{"network_security_group_id": "/nsg"}},
			"a.other":   {mode: tfjson.ManagedResourceMode, typ: "azurerm_subnet", provider: azProv, module: "m", values: map[string]any{"subnet_id": "/s3"}},
			"a.ok":      {mode: tfjson.ManagedResourceMode, typ: typ, provider: azProv, module: "m", values: map[string]any{"subnet_id": "/s4", "network_security_group_id": "/nsg"}},
		},
		recorded: map[string]stateObject{
			"a.changed": {mode: tfjson.ManagedResourceMode, typ: typ, provider: azProv, module: "m", values: map[string]any{"subnet_id": "/S1", "network_security_group_id": "/nsg-old"}},
			"a.empty":   {mode: tfjson.ManagedResourceMode, typ: typ, provider: azProv, module: "m", values: map[string]any{"subnet_id": "/s2", "network_security_group_id": ""}},
			"a.ok":      {mode: tfjson.ManagedResourceMode, typ: typ, provider: azProv, module: "m", values: map[string]any{"subnet_id": "/s4", "network_security_group_id": "/nsg"}},
		},
	}
	got := siblingScope{st: st, provider: azProv, module: "m"}.attachmentBySubnet(typ, "network_security_group_id")
	if got["/s1"] == "/nsg-new" || got["/s1"] == "" {
		t.Errorf("an association whose views disagree vouched for %q", got["/s1"])
	}
	if got["/s2"] == "" {
		t.Error("an association with no NSG must not read as 'no association'")
	}
	if _, ok := got["/s3"]; ok {
		t.Error("a resource of another type was read as an association")
	}
	if got["/s4"] != "/nsg" || len(got) != 3 {
		t.Errorf("attachmentBySubnet = %v", got)
	}
}

// TestAzureBackReferenceOnlyReadsTheNetwork: another azurerm type never reaches the rule.
func TestAzureBackReferenceOnlyReadsTheNetwork(t *testing.T) {
	rc := &tfjson.ResourceChange{Type: "azurerm_subnet", ProviderName: azProv, ModuleAddress: azMod}
	if got := azureBackReferenceRoots(rc, map[string]any{"subnet": nil}, map[string]any{"subnet": []any{}}, sameViews(nil)); got != nil {
		t.Errorf("azurerm_subnet was dispatched: %v", got)
	}
}
