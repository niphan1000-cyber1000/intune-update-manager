output "service_url" {
  description = "Deployed Cloud Run service URL"
  value       = google_cloud_run_v2_service.app.uri
}

output "postgres_instance_connection_name" {
  description = "Cloud SQL PostgreSQL instance connection name"
  value       = google_sql_database_instance.postgres.connection_name
}

output "runtime_service_account" {
  description = "Runtime IAM service account email"
  value       = google_service_account.app_runtime.email
}
