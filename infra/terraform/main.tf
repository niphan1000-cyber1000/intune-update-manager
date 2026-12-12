terraform {
  required_version = ">= 1.6.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

resource "google_service_account" "app_runtime" {
  account_id   = "intune-um-${var.environment}"
  display_name = "Intune Update Manager Runtime (${var.environment})"
}

# Managed Secret Manager shells (populate secret versions out-of-band via CI/ops)
resource "google_secret_manager_secret" "database_url" {
  secret_id = "intune-um-${var.environment}-database-url"
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret" "session_secret" {
  secret_id = "intune-um-${var.environment}-session-secret"
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret" "azure_client_secret" {
  secret_id = "intune-um-${var.environment}-azure-client-secret"
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_iam_member" "runtime_access" {
  for_each = toset([
    google_secret_manager_secret.database_url.id,
    google_secret_manager_secret.session_secret.id,
    google_secret_manager_secret.azure_client_secret.id,
  ])
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.app_runtime.email}"
}

# PostgreSQL 16 with Automated Backups & Point-in-Time Recovery (PITR)
resource "google_sql_database_instance" "postgres" {
  name                = "intune-um-${var.environment}-pg"
  database_version    = "POSTGRES_16"
  region              = var.region
  deletion_protection = var.environment == "production"

  settings {
    tier              = var.environment == "production" ? "db-custom-2-7680" : "db-f1-micro"
    availability_type = var.environment == "production" ? "REGIONAL" : "ZONAL"

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      start_time                     = "02:00"
      transaction_log_retention_days = 30
      backup_retention_settings {
        retained_backups = 30
      }
    }

    ip_configuration {
      ipv4_enabled = false
      ssl_mode     = "ENCRYPTED_ONLY"
    }
  }
}

resource "google_sql_database" "app_db" {
  name     = "intune_update_manager"
  instance = google_sql_database_instance.postgres.name
}

resource "google_cloud_run_v2_service" "app" {
  name     = "intune-update-manager-${var.environment}"
  location = var.region

  template {
    service_account = google_service_account.app_runtime.email
    scaling {
      min_instance_count = var.environment == "production" ? 2 : 0
      max_instance_count = 10
    }

    containers {
      image = var.container_image
      ports {
        container_port = 3000
      }

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "INTUNE_DATA_SOURCE"
        value = "graph"
      }
      env {
        name  = "ENABLE_DEMO_AUTH"
        value = "false"
      }
      env {
        name  = "APP_URL"
        value = var.app_url
      }
      env {
        name  = "AZURE_TENANT_ID"
        value = var.azure_tenant_id
      }
      env {
        name  = "AZURE_CLIENT_ID"
        value = var.azure_client_id
      }
      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.database_url.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "SESSION_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.session_secret.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "AZURE_CLIENT_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.azure_client_secret.secret_id
            version = "latest"
          }
        }
      }

      liveness_probe {
        http_get {
          path = "/api/health/live"
        }
        initial_delay_seconds = 10
        period_seconds        = 30
      }

      startup_probe {
        http_get {
          path = "/api/health/ready"
        }
        initial_delay_seconds = 5
        period_seconds        = 10
        failure_threshold     = 6
      }
    }
  }
}
