# COMMITTED ON PURPOSE (overriding infra/.gitignore; see .gitignore here). Every value is already
# public or is a design decision recorded in the open.
#
# Not here, on purpose:
#   writer_source_cidrs  the box's origin addresses → gitignored box.auto.tfvars
#   budget_alert_emails  personal addresses       → gitignored emails.auto.tfvars

# The `alethia-backup` member account (README step 1).
backup_account_id = "450956683176"

# The Alethia platform account, named only so a precondition can refuse backup_account_id == this.
alethia_account_id = "270587882865"

# Next to the production vault `alethia/prod/env`.
backup_region = "eu-central-1"

# The Identity Center permission set whose roles are the backup account's human admins.
sso_admin_permission_set = "AdministratorAccess"

# BACKUP_PREFIX in deploy/prod/backup/backup.env.example.
backup_prefix = "alethia-prod"

# The drill instance's anonymous clone (drill-user-data.sh.tftpl). Unchanged by #7970.
github_repo   = "alethialabs-io/alethialabs"
github_branch = "main"

# Who may assume backup-reader and drill-launcher (oidc.tf). #7970 cutover, first apply: both repos.
# The second apply drops the public one, after restore-drill.yml AND backup-status.yml run from ops.
github_repos = [
  "alethialabs-io/alethialabs",
  "alethialabs-io@293964056/ops@1477720266",
]

# 4 vCPU / 16 GB, spot. The lifetime bounds a stuck instance; it is not a measured restore time —
# no drill has run yet, so BKP-L3's first run is what tells whether four hours is generous or tight.
drill_instance_type        = "m6i.xlarge"
drill_max_lifetime_minutes = 240

# Expected spend is USD 3–5 a month (README "Cost").
monthly_budget_usd = 15
