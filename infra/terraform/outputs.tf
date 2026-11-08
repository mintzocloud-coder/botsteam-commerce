# Wave 0066 — IaC outputs for the commerce staging deployment.

output "storefront_url" {
  description = "Public URL of the storefront Cloud Run service."
  value       = google_cloud_run_v2_service.storefront.uri
}

output "api_url" {
  description = "Public URL of the api Cloud Run service."
  value       = google_cloud_run_v2_service.api.uri
}

output "cloudsql_instance_name" {
  description = "Name of the Cloud SQL instance."
  value       = google_sql_database_instance.commerce.name
}

output "cloudsql_connection_name" {
  description = "Connection name (project:region:instance) for Cloud SQL Auth Proxy / Cloud Run connectors."
  value       = google_sql_database_instance.commerce.connection_name
}

output "deployer_service_account" {
  description = "Email of the deployer service account."
  value       = google_service_account.deployer.email
}

output "secret_ids" {
  description = "Secret Manager secret ids created by this module (entries only — values are never output)."
  value = [
    google_secret_manager_secret.db_password.secret_id,
    google_secret_manager_secret.psp_webhook_secret.secret_id,
    google_secret_manager_secret.agentic_webhook_secret.secret_id,
  ]
}
