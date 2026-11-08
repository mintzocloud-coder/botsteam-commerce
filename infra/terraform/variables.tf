# Wave 0066 — IaC inputs for the commerce staging deployment.
# No variable here carries a secret value: images are placeholders
# until the deploy pipeline passes a real tag, and secret ids are
# names only (the values live in Secret Manager, provisioned out
# of band).

variable "project_id" {
  description = "GCP project that owns the staging deployment."
  type        = string
}

variable "region" {
  description = "GCP region for Cloud Run and Cloud SQL."
  type        = string
  default     = "asia-south1"
}

variable "storefront_image" {
  description = "Container image for the storefront service. A placeholder until the deploy pipeline passes the built image — never a real image digest in this repo."
  type        = string
  default     = "gcr.io/PLACEHOLDER-PROJECT/commerce-storefront:PLACEHOLDER"
}

variable "api_image" {
  description = "Container image for the api service. A placeholder until the deploy pipeline passes the built image — never a real image digest in this repo."
  type        = string
  default     = "gcr.io/PLACEHOLDER-PROJECT/commerce-api:PLACEHOLDER"
}

variable "db_tier" {
  description = "Cloud SQL machine tier. Shared-core tiers require edition ENTERPRISE (see main.tf)."
  type        = string
  default     = "db-f1-micro"
}

variable "db_name" {
  description = "Database name inside the Cloud SQL instance."
  type        = string
  default     = "commerce"
}

variable "db_password_secret_id" {
  description = "Secret Manager secret id for the database password (entry only — the value is provisioned out of band)."
  type        = string
  default     = "commerce-db-password"
}

variable "psp_webhook_secret_id" {
  description = "Secret Manager secret id for the PSP webhook secret (entry only — the value is provisioned out of band)."
  type        = string
  default     = "commerce-psp-webhook-secret"
}

variable "agentic_webhook_secret_id" {
  description = "Secret Manager secret id for the agentic webhook secret (entry only — the value is provisioned out of band)."
  type        = string
  default     = "commerce-agentic-webhook-secret"
}
