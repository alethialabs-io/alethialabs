module "cloud_sql" {
  source = "./modules/cloud-sql"
  count  = var.create_cloud_sql ? 1 : 0

  depends_on = [module.vpc_network]

  project_id   = var.project_id
  region       = local.gcp_region_key
  environment  = var.environment
  project_name = var.project_name

  network_self_link = try(module.vpc_network[0].network_self_link, null) != null ? module.vpc_network[0].network_self_link : var.network_id

  engine         = var.cloud_sql_engine
  engine_version = var.cloud_sql_engine_version
  edition        = var.cloud_sql_edition
  tier           = var.cloud_sql_tier
  disk_size      = var.cloud_sql_disk_size

  high_availability = var.cloud_sql_high_availability

  backup_enabled        = var.cloud_sql_backup_enabled
  backup_retention_days = var.cloud_sql_backup_retention_days

  deletion_protection         = var.cloud_sql_deletion_protection
  final_backup_retention_days = var.cloud_sql_final_backup_retention_days

  iam_auth = var.cloud_sql_iam_auth
  port     = var.cloud_sql_port

  # Declared at the root as "postgres" and threaded nowhere before #4320, so the module's hardcoded
  # `<project_name>-user` decided the admin login whatever the caller asked for. The root default is
  # now `null`, which the module resolves to that same derived name — so no existing instance's
  # admin user is touched, and a caller who names one finally gets it.
  default_username = var.cloud_sql_default_username

  # Declared at the root and threaded nowhere before #4320. Default [] adds no flag, so every
  # existing instance keeps exactly the IAM-auth flag it has; the module appends, never replaces.
  database_flags = var.cloud_sql_database_flags

  # Query Insights (#5532). Enabled is null by default, which renders no insights_config block at
  # all; false renders the block switched off (see modules/cloud-sql/main.tf for why both exist).
  query_insights_enabled                 = var.cloud_sql_query_insights_enabled
  query_insights_record_application_tags = var.cloud_sql_query_insights_record_application_tags
  query_insights_record_client_address   = var.cloud_sql_query_insights_record_client_address

  # Keyless app DB user (#722): when IAM auth is on, register the app GSA as a
  # CLOUD_IAM_SERVICE_ACCOUNT database user so the workload logs in with an IAM token, no password.
  app_iam_sa_email = local.enable_app_db_iam ? one(data.google_service_account.app_db_adopted[*].email) : null

  authorized_networks = var.cloud_sql_authorized_networks

  labels = local.gcp_default_labels
}

# The two Query Insights `record_*` switches only refine Query Insights (#5532). With insights unset
# there is no insights_config block to carry them, and with insights off Cloud SQL records nothing,
# so a caller who set one would be accepted and silently ignored. Refused at plan instead. Count 0
# unless that exact mistake is made, so the default plan gains nothing. `!= true`, not `!x`: the
# enabled knob is nullable, and `!null` is an error.
resource "terraform_data" "cloud_sql_query_insights_guard" {
  count = var.create_cloud_sql && var.cloud_sql_query_insights_enabled != true && (var.cloud_sql_query_insights_record_application_tags || var.cloud_sql_query_insights_record_client_address) ? 1 : 0

  lifecycle {
    precondition {
      condition     = var.cloud_sql_query_insights_enabled == true
      error_message = "cloud_sql_query_insights_record_application_tags and cloud_sql_query_insights_record_client_address refine Query Insights and need cloud_sql_query_insights_enabled = true. Turn Query Insights on, or leave both record switches off."
    }
  }
}
