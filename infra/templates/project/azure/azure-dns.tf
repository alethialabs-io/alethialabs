module "azure_dns" {
  source = "./modules/azure-dns"
  count  = var.azure_dns_enabled && var.dns_provider == "native" ? 1 : 0

  environment         = var.environment
  project_name        = var.project_name
  resource_group_name = local.resource_group_name
  domain              = var.azure_dns_domain

  tags = local.azure_default_tags
}
