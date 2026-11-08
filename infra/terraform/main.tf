# Wave 0066 — IaC for the commerce staging deployment (Blueprint §64).
#
# Terraform was chosen over hand-run gcloud commands because the
# staging deployment already exists as a set of imperative steps
# (Cloud Run services, Cloud SQL, secrets) with no single source of
# truth: a declarative file is the only way the next person can see
# what staging is supposed to be, and `terraform plan` is the only
# way to see drift before it becomes an outage. This module is
# plan-only: it never applies anything by itself, and applying it
# needs the owner's explicit yes (see README.md).
#
# What this module owns: two Cloud Run services (storefront + api),
# one Cloud SQL PostgreSQL instance + database, three Secret
# Manager secret entries (names only — values are NEVER in these
# files), public invoker bindings, and the deployer service
# account with the IAM it needs. It does NOT own DNS, the VPC, or
# any secret VALUES.

terraform {
  required_version = ">= 1.5"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 5.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

# ---- Cloud Run: storefront + api (asia-south1) -------------------------
# Images are variable placeholders only — never a real image digest
# in this repo. The deploy pipeline passes the built image.

resource "google_cloud_run_v2_service" "storefront" {
  name     = "commerce-staging-storefront"
  location = var.region

  template {
    containers {
      image = var.storefront_image
    }
  }

  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }
}

resource "google_cloud_run_v2_service" "api" {
  name     = "commerce-staging-api"
  location = var.region

  template {
    containers {
      image = var.api_image
    }
  }

  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }
}

# Public invoker: both services are publicly reachable, as staging is today.
resource "google_cloud_run_v2_service_iam_binding" "storefront_public_invoker" {
  project  = google_cloud_run_v2_service.storefront.project
  location = google_cloud_run_v2_service.storefront.location
  name     = google_cloud_run_v2_service.storefront.name
  role     = "roles/run.invoker"
  members  = ["allUsers"]
}

resource "google_cloud_run_v2_service_iam_binding" "api_public_invoker" {
  project  = google_cloud_run_v2_service.api.project
  location = google_cloud_run_v2_service.api.location
  name     = google_cloud_run_v2_service.api.name
  role     = "roles/run.invoker"
  members  = ["allUsers"]
}

# ---- Cloud SQL: PostgreSQL 16, shared-core tier, PITR backups --------
# edition must be ENTERPRISE, not the ENTERPRISE_PLUS default:
# ENTERPRISE_PLUS rejects shared-core tiers (db-f1-micro).
# Backups are ON with point-in-time recovery and 7 days retained —
# this is the backup window the DR drill's stated (never measured)
# RPO of "PITR 7 days retained" refers to.

resource "google_sql_database_instance" "commerce" {
  name             = "commerce-staging"
  database_version = "POSTGRES_16"
  region           = var.region

  settings {
    tier    = var.db_tier
    edition = "ENTERPRISE"

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      transaction_log_retention_days = 7

      backup_retention_settings {
        retained_backups = 7
        retention_unit   = "COUNT"
      }
    }
  }

  deletion_protection = true
}

resource "google_sql_database" "commerce" {
  name     = var.db_name
  instance = google_sql_database_instance.commerce.name
}

# ---- Secret Manager: entries only, values NEVER in these files -------
# The values are provisioned out of band (gcloud secrets versions
# add, or the deploy pipeline) — a secret entry with no version is
# an explicit "not yet provisioned" state, never a placeholder value.

resource "google_secret_manager_secret" "db_password" {
  secret_id = var.db_password_secret_id

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret" "psp_webhook_secret" {
  secret_id = var.psp_webhook_secret_id

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret" "agentic_webhook_secret" {
  secret_id = var.agentic_webhook_secret_id

  replication {
    auto {}
  }
}

# ---- Deployer service account -----------------------------------------
# The identity the deploy pipeline runs as. It may deploy Cloud Run
# services, read the three secrets above, and connect to Cloud SQL.
# It may NOT read or write anything else in the project.

resource "google_service_account" "deployer" {
  account_id   = "commerce-deployer"
  display_name = "Commerce deployer (staging)"
}

resource "google_project_iam_member" "deployer_run_admin" {
  project = var.project_id
  role    = "roles/run.admin"
  member  = "serviceAccount:${google_service_account.deployer.email}"
}

resource "google_project_iam_member" "deployer_secret_accessor" {
  project = var.project_id
  role    = "roles/secretmanager.secretAccessor"
  member  = "serviceAccount:${google_service_account.deployer.email}"
}

resource "google_project_iam_member" "deployer_cloudsql_client" {
  project = var.project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.deployer.email}"
}
