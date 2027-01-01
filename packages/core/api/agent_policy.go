// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package api

import "fmt"

// The organization's agent policy: the `/api/cli/agent-policy` route, which runs the Settings ›
// Agents page's own read as the token's caller. Read-only: changing the policy stays a person's job
// in the console. These mirror the wire contract in apps/console/lib/validations/cli-agent-policy.ts;
// agent_policy_contract_test.go strict-decodes the generated fixture into them.

// AgentPolicy is what agents may do in the organization, as the settings page shows it.
type AgentPolicy struct {
	// Organization is the organization's name; empty for a personal scope.
	Organization *string `json:"organization"`
	// AgentAccessEnabled reports whether connected agents and the Alethia assistant may act at all.
	AgentAccessEnabled bool `json:"agent_access_enabled"`
	// AgentsKeptOffProduction reports whether an agent's request to deploy or destroy production is
	// refused before anyone is asked.
	AgentsKeptOffProduction bool `json:"agents_kept_off_production"`
	// ApprovalTTLMinutes is how long a request may wait to be approved and used.
	ApprovalTTLMinutes int `json:"approval_ttl_minutes"`
	// EnterpriseControls reports whether the plan includes the Enterprise agent controls.
	EnterpriseControls bool `json:"enterprise_controls"`
	// CanManage reports whether the caller holds org:manage_agents and can change it in the console.
	CanManage bool `json:"can_manage"`
	// ManagedBy is who holds org:manage_agents, for a caller who does not; nil for one who does.
	ManagedBy *AgentPolicyManagers `json:"managed_by"`
	// UpdatedAt is when the policy last changed (RFC 3339); nil when never changed from the defaults.
	UpdatedAt *string `json:"updated_at"`
	// UpdatedBy is the name of who changed it last; nil when unknown or never changed.
	UpdatedBy *string `json:"updated_by"`
}

// AgentPolicyManagers is who can change the policy: up to three names, and how many more. Names is
// empty when the caller may not see member names; More then counts them all.
type AgentPolicyManagers struct {
	Names []string `json:"names"`
	More  int      `json:"more"`
}

// agentPolicyURL is the agent-policy route below the API base.
func (c *Client) agentPolicyURL() string {
	return fmt.Sprintf("%s/cli/agent-policy", c.baseURL)
}

// GetAgentPolicy returns the organization's agent policy.
func (c *Client) GetAgentPolicy() (*AgentPolicy, error) {
	var resp struct {
		Policy *AgentPolicy `json:"policy"`
	}
	if err := c.doGet(c.agentPolicyURL(), &resp); err != nil {
		return nil, fmt.Errorf("failed to read the agent policy: %w", err)
	}
	return resp.Policy, nil
}
