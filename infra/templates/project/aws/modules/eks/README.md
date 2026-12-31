<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# modules/eks

Creates one EKS cluster through `terraform-aws-modules/eks/aws` (pinned to 21.30.2): the control
plane with an IAM OIDC provider, Kubernetes secrets encrypted with a customer-managed KMS key,
control-plane logging, the cluster and node security groups, the core add-ons, the managed node
groups and the cluster access entries. Beside it the module installs the EBS CSI driver add-on and
five workload roles (`terraform-aws-modules/iam/aws//modules/iam-role-for-service-accounts-eks`,
pinned to 5.34.0) with the four IAM policies they carry. It refuses to plan a cluster that no
identity could administer.

The root calls it as `module.eks[0]` when `provision_eks` is true. The labels, sources and versions
of the upstream calls decide the state addresses of everything beneath them, and so do the map keys
this module passes to them: the add-on keys, the security-group rule keys, the node-group keys
(`eks_workers` and each key of `extra_node_groups`), the keys of `eks_node_additional_policies` and
the `role_policy_arns` keys of each role. The root's Karpenter call uses the same cluster module at
the same version; bump them together.

| File | Holds |
|---|---|
| `cluster.tf` | the cluster module call |
| `node_groups.tf` | the shared node-group settings and the group map |
| `access.tf` | the cluster-admin access entries and the no-admin guard |
| `addons.tf` | the core add-on settings and the EBS CSI add-on |
| `irsa.tf` | the five workload roles, each with its trusted ServiceAccounts written literally |
| `irsa_policies.tf` | the four policies those roles carry |
| `policies/` | the AWS Load Balancer Controller's IAM policy, by controller version |

## Names

With `allow_long_names` true (the default). Set it false only for a cluster that was created that
way: the cluster role and every node role then become name prefixes, and switching replaces them.

| Thing | Name |
|---|---|
| Cluster | `eks_cluster_name` |
| Cluster role | `<cluster>-cluster` |
| Cluster encryption policy | prefix `<cluster>-cluster-ClusterEncryption` |
| Secrets key alias | `alias/eks/<cluster>` |
| Control-plane log group | `/aws/eks/<cluster>/cluster` |
| Cluster security group | prefix `<cluster>-sg-` |
| Node security group | prefix `<cluster>-node-` |
| eks_workers node group | prefix `<cluster>-ng-` |
| eks_workers node role | `<cluster>-ng-eks-node-group` |
| eks_workers launch template | prefix `eks_workers-` |
| Extra group | node group and launch template prefix `<name>-`, node role `<name>-eks-node-group` |
| Workload roles | `AmazonEKS-VPC-CNI-<cluster>`, `AmazonEKS-EBS-CSI-<cluster>`, `<cluster>-secrets-operator`, `<cluster>-external-dns`, `aws-load-balancer-controller-<cluster>` |

`eks_cluster_name` may be at most 33 characters: the eks_workers node group name prefix
`<cluster>-ng-` may carry 37, and the longest workload role, `aws-load-balancer-controller-<cluster>`,
must fit IAM's 64. The module states both limits as plan-time errors. The root template never
passes a longer name: it shortens `eks-<region>-<environment>-<project>` to 33 characters with a
digest when it would not fit (`locals.tf`).

With `allow_long_names` false, each role name is a prefix that IAM allows 38 characters, so
`<cluster>-cluster-`, `<cluster>-ng-eks-node-group-` and every `<name>-eks-node-group-` must fit 38.
The module refuses the plan when one does not, naming the prefixes.

## Cluster

Kubernetes `eks_cluster_version` (default `1.35`); upgrade policy `eks_support_type` (default
`STANDARD`, always sent: the EKS API defaults a cluster created without one to `EXTENDED`, which bills
the extended-support rate once the version leaves standard support); authentication mode `API_AND_CONFIG_MAP`; the
private endpoint on, and the public endpoint on for `cluster_endpoint_public_access_cidrs` (default
`0.0.0.0/0`); IPv4; control-plane interfaces in `control_plane_subnet_ids`, the data plane and every
node group in `subnet_ids`. Control-plane logs `cluster_enabled_log_types` (all five by default) are
kept `cluster_log_retention_in_days` days (default 14). The secrets key keeps the account's default
key-policy statement unless `kms_key_enable_default_policy` is false, and `kms_key_users` may use it.
`eks_tags` go on everything the cluster module creates. The EKS-owned primary security group is not
tagged.

Security-group rules beyond the cluster module's defaults:

| Group | Key | Rule |
|---|---|---|
| Cluster | `egress_nodes_ephemeral_ports_tcp` | egress TCP 1025-65535 to the node group |
| Node | `ingress_self_all` | ingress, every protocol and port, from itself |
| Node | `ingress_operator_allow_list` | only when `allowed_cidr_blocks` is non-empty: ingress, every protocol and port, from all of those ranges in one rule |

## Node groups

Every group is built from three layers, later ones winning:

1. shared defaults (output `managed_node_group_defaults`): `eks_ami_type`, `eks_instance_types`,
   `eks_disk_size`, the CNI policy on the node role, `eks_node_additional_policies` (default: the
   AWS-managed `AmazonSSMManagedInstanceCore`), one encrypted root volume `/dev/xvda` of
   `eks_disk_size` GiB, `eks_volume_type`, `eks_volume_iops` IOPS and 150 MiB/s, detailed monitoring
   on, the AMI release kept as created, and no per-group security group;
2. isolation: role naming by `allow_long_names`, EBS-optimised, IMDSv2 required with a hop limit of
   1, and `subnet_ids`;
3. the group's own settings. `eks_workers`: name `<cluster>-ng`, the `eks_ng_*` sizes and capacity
   type, and `node_labels` (none when empty). Each `extra_node_groups` entry: its resolved name (also
   its launch template's), instance types, AMI type, capacity type, sizes, labels and taints.

Output `managed_node_groups` is the input each group is built from; `managed_node_group_render` is
the labels and taints of each planned node group.

## Add-ons

`coredns`, `kube-proxy` and `vpc-cni` take the most recent version for the cluster's Kubernetes
version and overwrite conflicting fields when created. `vpc-cni` is created before the node groups,
runs under its workload role, and enforces Kubernetes NetworkPolicy.

`aws-ebs-csi-driver` is a resource of this module: the most recent version for
`eks_cluster_version`, its workload role, conflicts overwritten when created, created after the node
groups. The driver stamps `eks_tags` on every volume it creates, and the add-on carries `eks_tags`
plus `eks_addon = ebs_csi`.

## Cluster access

- The apply identity is a cluster admin when `enable_creator_admin` is true (the default).
- Each `cluster_admins` entry is the IAM user `<path><username>` (path default `/users/`) of the apply
  account, as an access entry keyed by username with `AmazonEKSClusterAdminPolicy` at cluster scope.
  A username may appear once.
- `access_entries` is merged over those, in the cluster module's access-entry shape.

Output `cluster_access_entries` is that merged map. The plan stops when the cluster would have no
administrator at all.

## Workload roles

Each role trusts the cluster's OIDC provider for exactly the ServiceAccounts in its block, matched
with `StringEquals` on the token's subject and on the audience `sts.amazonaws.com`. Path `/`, no
permissions boundary.

| Role | ServiceAccounts | Policies |
|---|---|---|
| VPC CNI | `kube-system:aws-node` | the IPv4 CNI policy the role module writes; `ec2:DescribeSubnets` for subnet discovery |
| EBS CSI | `kube-system:ebs-csi-controller-sa` | AWS-managed `AmazonEBSCSIDriverPolicy` |
| External Secrets Operator | `external-secrets-operator:external-secrets-operator-sa` | read `secret_resource_arns`; `kms:Decrypt` with `secrets_kms_key_arns` |
| DNS | `external-dns:external-dns-sa`, `external-dns:addon-external-dns`, `cert-manager:cert-manager` | change and list records in `external_dns_zone_id` only (a placeholder zone when empty); get changes and list zones and tags account-wide |
| AWS Load Balancer Controller | `kube-system:aws-load-balancer-controller-sa` | the controller's IAM policy for the version the ArgoCD Application installs (`policies/aws-load-balancer-controller-v2.7.1.json`, chart 1.7.1) |

`secret_resource_arns` must not be empty. `secrets_kms_key_arns` names keys by ARN; when it is empty
the role gets no `kms:Decrypt` statement, which is what the root passes when the project has no
secrets key.

When the controller chart is bumped, add the policy file for the new controller version and change
`aws_load_balancer_controller_version` in `irsa_policies.tf`; the policy is updated in place.

## Outputs

| Output | Value |
|---|---|
| `eks_cluster_id` | cluster name |
| `eks_cluster_arn`, `eks_cluster_endpoint`, `eks_cluster_certificate_authority_data`, `eks_cluster_version` | the cluster's |
| `oidc_provider_arn` | the cluster's IAM OIDC provider |
| `node_security_group_id` | the shared node security group |
| `node_iam_role_name`, `node_iam_role_arn` | the eks_workers node role |
| `eks_irsa_external_dns_arn`, `eks_irsa_external_secrets_arn`, `eks_irsa_alb_controller_arn` | workload role ARNs |
| `cluster_access_entries`, `managed_node_group_defaults`, `managed_node_groups`, `managed_node_group_render` | described above |

`aws_region` and `environment` are accepted and not read.
