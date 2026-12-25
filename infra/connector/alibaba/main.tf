# Alethia Alibaba connector — keyless + account-free (AssumeRoleWithOIDC).
# Alethia's control plane is its own OIDC issuer; this module registers, in YOUR Alibaba
# account, a RAM OIDC provider that trusts that issuer + a RAM role that trusts the provider.
# Alethia assumes the role by presenting a short-lived minted assertion — no Alibaba account
# on Alethia's side, no AccessKey, nothing stored but the two ARNs. Paste the role ARN back
# into the connect sheet (the OIDC-provider ARN is derived from it — the provider is named
# "alethia", fixed, so the console can reconstruct it).
#
# Usage:
#   tofu init && tofu apply -var "region=eu-central-1"
#   tofu output                 # role_arn / oidc_provider_arn
#   (or Terraform: replace `tofu` with `terraform`)

terraform {
  required_providers {
    alicloud = {
      source = "aliyun/alicloud"
      # 1.252 is the floor: it added `role_name` / `assume_role_policy_document` on alicloud_ram_role,
      # which this module and events.tf use. Bounded above: an open `>=` resolves 2.x today, and an
      # open `>=` is how the Azure module broke on a provider major (#9686). Both majors are validated
      # credential-free in CI (.github/workflows/infra-connector-assets.yml, job `connector-modules`).
      version = ">= 1.252, < 3.0"
    }
    tls = {
      source  = "hashicorp/tls"
      version = ">= 4.0, < 5.0"
    }
    archive = {
      # Used only by events.tf (the forwarder zip). Declared here because a module may have one
      # `required_providers` block.
      source  = "hashicorp/archive"
      version = ">= 2.0, < 3.0"
    }
  }
}

provider "alicloud" {
  region = var.region
  # Auth via ALICLOUD_ACCESS_KEY / ALICLOUD_SECRET_KEY (or aliyun CLI profile) — only to CREATE
  # these resources. Alethia never receives these credentials.
}

variable "region" {
  type        = string
  default     = "eu-central-1"
  description = "The Alibaba Cloud region to create the RAM resources in (RAM is global; region is for the provider)."
}

variable "alethia_issuer_url" {
  type        = string
  default     = "https://alethialabs.io/api/oidc"
  description = "The Alethia control-plane OIDC issuer URL (the trust root)."
}

variable "alethia_connector_subject" {
  type        = string
  description = "Your Alethia organization's connector subject (alethia:connector:org:<organization id>), shown in the Alethia connect sheet. The trust accepts this subject and no other."

  validation {
    condition     = can(regex("^alethia:connector:org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", var.alethia_connector_subject))
    error_message = "alethia_connector_subject must be alethia:connector:org:<organization id> — copy the command from the Alethia connect sheet."
  }
}

variable "role_name" {
  type        = string
  default     = "AlethiaProvisioner"
  description = "Name of the RAM role Alethia assumes to provision infrastructure."
}

# Enumerated least-privilege CUSTOM policies — one per service group, replacing the per-service System
# `*FullAccess` policies. No `service:*` wildcards: each bucket lists the specific create/read/modify/
# delete/tag actions the template's modules issue (reads lean permissive — `Describe*/Get*/List*` — so a
# provider bump doesn't break a real apply). Grouped into 4 buckets, each well under RAM's ~6144-char
# per-policy limit. Every action name was validated via `aliyun ram CreatePolicy` (all accepted). The
# `cs:` (ACK) action names are the least-documented — if a real ACK provision fails, widen that bucket
# first (its Describe*/Get*/List* reads are already permissive).
# The set is VERSIONED: infra/connector/alibaba/permissions.json is the one source, written into this
# module and the Cloud Shell script alike, and the version is stamped in the role's description, so
# Alethia can tell a connection made from an older set and refuse a plan before anything is created.
# >>> generated:alibaba-version — from infra/connector/alibaba/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
locals {
  connector_permissions_version = "1"
  connector_role_description    = "Role Alethia assumes via AssumeRoleWithOIDC to provision infrastructure. Keyless — no stored credentials. (alethia:connector-version=1)"
}
# <<< generated:alibaba-version

# >>> generated:alibaba-policies — from infra/connector/alibaba/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
locals {
  provisioning_custom_policies = {
    # ACK cluster + its transitively-created node-pool ECS + API-server/Service SLB.
    ComputeCluster = [
      "cs:CreateCluster",
      "cs:DeleteCluster",
      "cs:ModifyCluster",
      "cs:ModifyClusterConfiguration",
      "cs:UpgradeCluster",
      "cs:MigrateCluster",
      "cs:CreateClusterNodePool",
      "cs:ModifyClusterNodePool",
      "cs:DeleteClusterNodePool",
      "cs:ScaleClusterNodePool",
      "cs:RepairClusterNodePool",
      "cs:AttachInstances",
      "cs:GrantPermissions",
      "cs:TagResources",
      "cs:UntagResources",
      "cs:Describe*",
      "cs:Get*",
      "cs:List*",
      "cs:CheckControlPlaneLogEnable",
      "ecs:RunInstances",
      "ecs:CreateInstance",
      "ecs:DeleteInstance",
      "ecs:DeleteInstances",
      "ecs:StartInstance",
      "ecs:StopInstance",
      "ecs:StopInstances",
      "ecs:ModifyInstanceAttribute",
      "ecs:ModifyInstanceSpec",
      "ecs:ReplaceSystemDisk",
      "ecs:CreateSecurityGroup",
      "ecs:DeleteSecurityGroup",
      "ecs:AuthorizeSecurityGroup",
      "ecs:AuthorizeSecurityGroupEgress",
      "ecs:RevokeSecurityGroup",
      "ecs:RevokeSecurityGroupEgress",
      "ecs:ModifySecurityGroupPolicy",
      "ecs:CreateDisk",
      "ecs:DeleteDisk",
      "ecs:AttachDisk",
      "ecs:DetachDisk",
      "ecs:ResizeDisk",
      "ecs:CreateNetworkInterface",
      "ecs:DeleteNetworkInterface",
      "ecs:AttachNetworkInterface",
      "ecs:DetachNetworkInterface",
      "ecs:CreateKeyPair",
      "ecs:ImportKeyPair",
      "ecs:DeleteKeyPairs",
      "ecs:AttachKeyPair",
      "ecs:CreateLaunchTemplate",
      "ecs:CreateLaunchTemplateVersion",
      "ecs:DeleteLaunchTemplate",
      "ecs:TagResources",
      "ecs:UntagResources",
      "ecs:Describe*",
      "ecs:List*",
      "slb:CreateLoadBalancer",
      "slb:DeleteLoadBalancer",
      "slb:ModifyLoadBalancerInstanceSpec",
      "slb:ModifyLoadBalancerInternetSpec",
      "slb:SetLoadBalancerName",
      "slb:CreateLoadBalancerTCPListener",
      "slb:CreateLoadBalancerUDPListener",
      "slb:CreateLoadBalancerHTTPListener",
      "slb:CreateLoadBalancerHTTPSListener",
      "slb:DeleteLoadBalancerListener",
      "slb:StartLoadBalancerListener",
      "slb:StopLoadBalancerListener",
      "slb:SetLoadBalancerTCPListenerAttribute",
      "slb:AddBackendServers",
      "slb:RemoveBackendServers",
      "slb:SetBackendServers",
      "slb:AddVServerGroupBackendServers",
      "slb:CreateVServerGroup",
      "slb:DeleteVServerGroup",
      "slb:ModifyVServerGroupBackendServers",
      "slb:TagResources",
      "slb:UntagResources",
      "slb:Describe*",
      "slb:List*",
    ]

    # VPC / vSwitch / NAT / SNAT + Elastic IP (both the vpc: and split-out eip: namespaces).
    Network = [
      "vpc:CreateVpc",
      "vpc:DeleteVpc",
      "vpc:ModifyVpcAttribute",
      "vpc:CreateVSwitch",
      "vpc:DeleteVSwitch",
      "vpc:ModifyVSwitchAttribute",
      "vpc:CreateNatGateway",
      "vpc:DeleteNatGateway",
      "vpc:ModifyNatGatewayAttribute",
      "vpc:CreateSnatEntry",
      "vpc:DeleteSnatEntry",
      "vpc:ModifySnatEntry",
      "vpc:CreateRouteEntry",
      "vpc:DeleteRouteEntry",
      "vpc:AssociateRouteTable",
      "vpc:TagResources",
      "vpc:UnTagResources",
      "vpc:Describe*",
      "vpc:List*",
      "vpc:Get*",
      "vpc:AllocateEipAddress",
      "vpc:ReleaseEipAddress",
      "vpc:AssociateEipAddress",
      "vpc:UnassociateEipAddress",
      "vpc:ModifyEipAddressAttribute",
      "vpc:DescribeEipAddresses",
      "eip:AllocateEipAddress",
      "eip:ReleaseEipAddress",
      "eip:AssociateEipAddress",
      "eip:UnassociateEipAddress",
      "eip:ModifyEipAddressAttribute",
      "eip:TagResources",
      "eip:UnTagResources",
      "eip:DescribeEipAddresses",
      "eip:Describe*",
      "eip:List*",
    ]

    # RDS + KVStore(Redis) + OSS + Tablestore(OTS) + KMS secrets. KEY verbs, as distinct from the secret
    # verbs (#2262): ACK Secrets envelope encryption (#2092) creates the KMS key, and every verb it
    # needs was missing. Enumerated, not kms:*, so the provisioner can manage the key it creates and
    # never use any key. The Cloud Shell script lacked these until permission set v1.
    Data = [
      "rds:CreateDBInstance",
      "rds:DeleteDBInstance",
      "rds:ModifyDBInstanceSpec",
      "rds:ModifyDBInstanceConnectionString",
      "rds:AllocateInstancePublicConnection",
      "rds:ModifySecurityIps",
      "rds:CreateDatabase",
      "rds:DeleteDatabase",
      "rds:CreateAccount",
      "rds:DeleteAccount",
      "rds:ResetAccountPassword",
      "rds:ModifyAccountDescription",
      "rds:GrantAccountPrivilege",
      "rds:RevokeAccountPrivilege",
      "rds:ModifyBackupPolicy",
      "rds:ModifyDBInstanceMaintainTime",
      "rds:TagResources",
      "rds:UntagResources",
      "rds:Describe*",
      "rds:List*",
      "kvstore:CreateInstance",
      "kvstore:DeleteInstance",
      "kvstore:ModifyInstanceSpec",
      "kvstore:ModifyInstanceAttribute",
      "kvstore:ModifyInstanceMaintainTime",
      "kvstore:ModifySecurityIps",
      "kvstore:ModifyInstanceConnection",
      "kvstore:AllocateInstancePublicConnection",
      "kvstore:ResetAccountPassword",
      "kvstore:TagResources",
      "kvstore:UntagResources",
      "kvstore:Describe*",
      "kvstore:List*",
      "oss:PutBucket",
      "oss:PutBucketAcl",
      "oss:PutBucketVersioning",
      "oss:PutBucketTagging",
      "oss:PutBucketLogging",
      "oss:PutBucketEncryption",
      "oss:DeleteBucket",
      "oss:DeleteBucketTagging",
      "oss:GetBucketInfo",
      "oss:GetBucketAcl",
      "oss:GetBucketVersioning",
      "oss:GetBucketTagging",
      "oss:GetBucketLocation",
      "oss:GetBucketStat",
      "oss:ListBuckets",
      "oss:GetObject",
      "oss:PutObject",
      "oss:DeleteObject",
      "oss:ListObjects",
      "oss:AbortMultipartUpload",
      "ots:CreateInstance",
      "ots:DeleteInstance",
      "ots:UpdateInstance",
      "ots:GetInstance",
      "ots:ListInstance",
      "ots:InsertInstanceTag",
      "ots:DeleteInstanceTag",
      "ots:CreateTable",
      "ots:DeleteTable",
      "ots:UpdateTable",
      "ots:DescribeTable",
      "ots:ListTable",
      "ots:Get*",
      "ots:List*",
      "ots:Describe*",
      "kms:CreateSecret",
      "kms:UpdateSecret",
      "kms:PutSecretValue",
      "kms:GetSecretValue",
      "kms:UpdateSecretVersionStage",
      "kms:DeleteSecret",
      "kms:RestoreSecret",
      "kms:TagResource",
      "kms:UntagResource",
      "kms:DescribeSecret",
      "kms:ListSecrets",
      "kms:ListSecretVersionIds",
      "kms:Describe*",
      "kms:List*",
      "kms:Get*",
      "kms:CreateKey",
      "kms:ScheduleKeyDeletion",
      "kms:CancelKeyDeletion",
      "kms:EnableKey",
      "kms:DisableKey",
      "kms:UpdateKeyDescription",
      "kms:UpdateRotationPolicy",
      "kms:SetKeyPolicy",
    ]

    # Container Registry + AliDNS + Message Service. NO `yundun-waf:*`. It was here for the WAF 3.0
    # offer, withdrawn in #1841 — the instance is an ACCOUNT-level purchase, so a project that bought
    # one would release the whole account's firewall when it was destroyed.
    # `yundun-waf:CreateInstance`/`DeleteInstance` were exactly that purchase and release, and a
    # connector that cannot issue them cannot make the mistake.
    EdgeReg = [
      "cr:CreateInstance",
      "cr:GetInstance",
      "cr:GetInstanceEndpoint",
      "cr:ListInstance",
      "cr:ListInstanceEndpoint",
      "cr:CreateNamespace",
      "cr:UpdateNamespace",
      "cr:DeleteNamespace",
      "cr:GetNamespace",
      "cr:ListNamespace",
      "cr:CreateInstanceVpcEndpointLinkedVpc",
      "cr:TagResources",
      "cr:UntagResources",
      "cr:Get*",
      "cr:List*",
      "alidns:AddDomain",
      "alidns:DeleteDomain",
      "alidns:ChangeDomainGroup",
      "alidns:UpdateDomainRemark",
      "alidns:AddDomainRecord",
      "alidns:UpdateDomainRecord",
      "alidns:DeleteDomainRecord",
      "alidns:SetDomainRecordStatus",
      "alidns:TagResources",
      "alidns:UntagResources",
      "alidns:Describe*",
      "alidns:List*",
      "alidns:Get*",
      "mns:CreateQueue",
      "mns:DeleteQueue",
      "mns:SetQueueAttributes",
      "mns:GetQueueAttributes",
      "mns:ListQueue",
      "mns:CreateTopic",
      "mns:DeleteTopic",
      "mns:SetTopicAttributes",
      "mns:GetTopicAttributes",
      "mns:ListTopic",
      "mns:TagResources",
      "mns:UntagResources",
      "mns:Get*",
      "mns:List*",
    ]
  }
}
# <<< generated:alibaba-policies

# The issuer's TLS cert chain — Alibaba pins the issuer cert fingerprints on the OIDC provider. We pin
# only the CA certs (intermediate + root, via the `is_ca` filter — order-independent), NOT the leaf:
# alethialabs.io is fronted by a Cloudflare tunnel whose LEAF cert rotates frequently, so a leaf-pinned
# provider would silently stop validating after a rotation, whereas the issuing CA is stable. When the CA
# itself rotates, re-apply this stack (or re-run alethia-alibaba-setup.sh) to refresh the fingerprints.
data "tls_certificate" "issuer" {
  url = var.alethia_issuer_url
}

locals {
  # Prefer the CA fingerprints; fall back to the whole chain if none is flagged is_ca (defensive).
  issuer_ca_fingerprints = [for c in data.tls_certificate.issuer.certificates : c.sha1_fingerprint if c.is_ca]
  issuer_fingerprints = length(local.issuer_ca_fingerprints) > 0 ? local.issuer_ca_fingerprints : [
    for c in data.tls_certificate.issuer.certificates : c.sha1_fingerprint
  ]
}

resource "alicloud_ims_oidc_provider" "alethia" {
  oidc_provider_name = "alethia"
  issuer_url         = var.alethia_issuer_url
  client_ids         = ["sts.aliyuncs.com"]
  fingerprints       = local.issuer_fingerprints
  description        = "Trust the Alethia control-plane OIDC issuer for keyless AssumeRoleWithOIDC."
}

resource "alicloud_ram_role" "alethia" {
  role_name   = var.role_name
  description = local.connector_role_description

  # Trust only Alethia's OIDC provider, and only YOUR organization's connector subject + the audience
  # the console mints (aud "sts.aliyuncs.com") — a wrong sub/aud is rejected, including an assertion
  # Alethia mints for any other organization.
  assume_role_policy_document = jsonencode({
    Version = "1"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { OIDC = [alicloud_ims_oidc_provider.alethia.arn] }
      Condition = {
        StringEquals = {
          "oidc:iss" = var.alethia_issuer_url
          "oidc:aud" = "sts.aliyuncs.com"
          "oidc:sub" = var.alethia_connector_subject
        }
      }
    }]
  })

  max_session_duration = 3600
}

# The 4 enumerated custom provisioning policies (see the locals above) + their attachments — replacing
# the per-service System `*FullAccess` policies. Each is `Resource: "*"` (enumerated ACTION sets; RAM
# ARN scoping is inconsistent across these services, so action-scoping is the reliable lever).
resource "alicloud_ram_policy" "provision" {
  for_each    = local.provisioning_custom_policies
  policy_name = "${var.role_name}-${each.key}"
  policy_document = jsonencode({
    Version   = "1"
    Statement = [{ Effect = "Allow", Action = each.value, Resource = "*" }]
  })
  description = "Enumerated least-priv (no service:*) for the ${each.key} services Alethia provisions."
}

resource "alicloud_ram_role_policy_attachment" "provision" {
  for_each    = alicloud_ram_policy.provision
  role_name   = alicloud_ram_role.alethia.id
  policy_name = each.value.policy_name
  policy_type = "Custom"
}

# ACK (and NAT) require the caller to create service-linked roles on first use in an account.
# Grant ONLY ram:CreateServiceLinkedRole (+ delete for teardown) — NOT AliyunRAMFullAccess, which
# would let the role attach arbitrary policies to any principal (full escalation). Service-linked
# roles are cloud-managed with fixed, per-service permissions, so this grant is non-escalating. The
# second statement lets the role read its own description and policies for the connector preflight.
# >>> generated:alibaba-slr-policy — from infra/connector/alibaba/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
resource "alicloud_ram_policy" "service_linked_roles" {
  policy_name     = "${var.role_name}-ServiceLinkedRoles"
  policy_document = <<-JSON
    {
      "Version": "1",
      "Statement": [
        {
          "Effect": "Allow",
          "Action": [
            "ram:CreateServiceLinkedRole",
            "ram:DeleteServiceLinkedRole",
            "ram:GetServiceLinkedRoleDeletionStatus"
          ],
          "Resource": "*"
        },
        {
          "Effect": "Allow",
          "Action": [
            "ram:GetRole",
            "ram:ListPoliciesForRole",
            "ram:GetPolicy"
          ],
          "Resource": "*"
        }
      ]
    }
  JSON
  description     = "Narrow: service-linked-role creation for ACK/NAT, plus reading the description and policies of this role for the connector preflight. No policy-attach escalation."
}
# <<< generated:alibaba-slr-policy

resource "alicloud_ram_role_policy_attachment" "service_linked_roles" {
  role_name   = alicloud_ram_role.alethia.id
  policy_name = alicloud_ram_policy.service_linked_roles.policy_name
  policy_type = "Custom"
}

# The one-time account set-up ACK needs before its first cluster. Not a permission of the role above:
# done here, as whoever applies this module, so the role Alethia assumes never holds cs:OpenAckService
# or ram:CreateRole. A fresh account otherwise fails its first deploy at CreateManagedKubernetesCluster
# with ErrorNotEnabled ("please enable cskpro container service"), after the network was built.
# >>> generated:alibaba-ack-roles — from infra/connector/alibaba/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
locals {
  ack_service_type = "propayasgo"
  # role name => the service it trusts. Each carries the System policy "<name>Policy".
  ack_service_roles = {
    AliyunCSDefaultRole               = "cs.aliyuncs.com"
    AliyunCSManagedKubernetesRole     = "cs.aliyuncs.com"
    AliyunCSServerlessKubernetesRole  = "cs.aliyuncs.com"
    AliyunCSManagedNetworkRole        = "cs.aliyuncs.com"
    AliyunCSManagedCsiRole            = "cs.aliyuncs.com"
    AliyunCSManagedCsiPluginRole      = "cs.aliyuncs.com"
    AliyunCSManagedCsiProvisionerRole = "cs.aliyuncs.com"
    AliyunCSKubernetesAuditRole       = "cs.aliyuncs.com"
    AliyunCSManagedCmsRole            = "cs.aliyuncs.com"
    AliyunCSManagedLogRole            = "cs.aliyuncs.com"
    AliyunCSManagedArmsRole           = "cs.aliyuncs.com"
    AliyunCISDefaultRole              = "cs.aliyuncs.com"
    AliyunCSManagedSecurityRole       = "cs.aliyuncs.com"
    AliyunCSManagedAutoScalerRole     = "cs.aliyuncs.com"
    AliyunOOSLifecycleHook4CSRole     = "oos.aliyuncs.com"
  }
}
# <<< generated:alibaba-ack-roles

# Activates Container Service for Kubernetes (OpenAckService). Free, and it cannot be undone; ACK bills
# per cluster. On an account where ACK is already on it only reads "Opened".
data "alicloud_ack_service" "ack" {
  enable = "On"
  type   = local.ack_service_type
}

# ACK's default service roles are made by its first-use authorization, and an account may already hold
# some of them, so this module does not create them: an OpenTofu-managed copy of a role that already
# exists fails to create, and one made from "the roles that are missing" would be destroyed on the next
# plan, once they no longer are. It reports the missing ones instead (a warning, not an error). The Cloud
# Shell script creates exactly these; so does accepting the prompt at https://cs.console.alibabacloud.com.
check "ack_service_roles" {
  data "alicloud_ram_roles" "ack" {
    name_regex = "^Aliyun.*Role$"
  }

  assert {
    condition = length(setsubtract(keys(local.ack_service_roles), data.alicloud_ram_roles.ack.names)) == 0
    error_message = format(
      "ACK cannot create a cluster in this account until these service roles exist: %s. Run alethia-alibaba-setup.sh (it creates them), or open https://cs.console.alibabacloud.com once as the account owner and accept the authorization prompt.",
      join(", ", sort(setsubtract(keys(local.ack_service_roles), data.alicloud_ram_roles.ack.names))),
    )
  }
}

output "role_arn" {
  value       = alicloud_ram_role.alethia.arn
  description = "Paste this into the Alethia connect sheet as the RAM Role ARN."
}

output "oidc_provider_arn" {
  value       = alicloud_ims_oidc_provider.alethia.arn
  description = "The RAM OIDC provider ARN (Alethia derives this from the role ARN; shown for reference)."
}
