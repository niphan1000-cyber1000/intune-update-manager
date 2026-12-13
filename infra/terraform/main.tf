terraform {
  required_version = ">= 1.6.0"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
}

provider "azurerm" {
  features {
    key_vault {
      purge_soft_delete_on_destroy    = false
      recover_soft_deleted_key_vaults = true
    }
  }
}

data "azurerm_client_config" "current" {}

resource "azurerm_resource_group" "main" {
  name     = "rg-intune-um-${var.environment}"
  location = var.azure_location

  tags = {
    application = "intune-update-manager"
    environment = var.environment
    managed_by  = "terraform"
  }
}

resource "azurerm_log_analytics_workspace" "logs" {
  name                = "law-intune-um-${var.environment}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  sku                 = "PerGB2018"
  retention_in_days   = var.environment == "production" ? 90 : 30
}

resource "azurerm_key_vault" "secrets" {
  name                        = substr("kv-intuneum-${var.environment}-${var.resource_suffix}", 0, 24)
  location                    = azurerm_resource_group.main.location
  resource_group_name         = azurerm_resource_group.main.name
  tenant_id                   = var.azure_tenant_id
  sku_name                    = "standard"
  rbac_authorization_enabled  = true
  purge_protection_enabled    = var.environment == "production"
  soft_delete_retention_days  = 30
  enabled_for_disk_encryption = false

  network_acls {
    default_action = "Deny"
    bypass         = "AzureServices"
  }
}

# Managed PostgreSQL 16 Flexible Server with automated backups & TLS enforcement
resource "azurerm_postgresql_flexible_server" "postgres" {
  name                          = "psql-intune-um-${var.environment}-${var.resource_suffix}"
  resource_group_name           = azurerm_resource_group.main.name
  location                      = azurerm_resource_group.main.location
  version                       = "16"
  administrator_login           = var.postgres_admin_username
  administrator_password        = var.postgres_admin_password
  sku_name                      = var.environment == "production" ? "GP_Standard_D2s_v3" : "B_Standard_B1ms"
  storage_mb                    = var.environment == "production" ? 65536 : 32768
  backup_retention_days         = var.environment == "production" ? 30 : 7
  geo_redundant_backup_enabled  = var.environment == "production"
  public_network_access_enabled = var.allow_public_postgres_access

  dynamic "high_availability" {
    for_each = var.environment == "production" ? toset(["zone-redundant"]) : toset([])
    content {
      mode = "ZoneRedundant"
    }
  }
}

resource "azurerm_postgresql_flexible_server_configuration" "require_ssl" {
  name      = "require_secure_transport"
  server_id = azurerm_postgresql_flexible_server.postgres.id
  value     = "ON"
}

resource "azurerm_postgresql_flexible_server_database" "app_db" {
  name      = "intune_update_manager"
  server_id = azurerm_postgresql_flexible_server.postgres.id
  collation = "en_US.utf8"
  charset   = "utf8"
}

resource "azurerm_container_app_environment" "env" {
  name                       = "cae-intune-um-${var.environment}"
  location                   = azurerm_resource_group.main.location
  resource_group_name        = azurerm_resource_group.main.name
  log_analytics_workspace_id = azurerm_log_analytics_workspace.logs.id
}

resource "azurerm_container_app" "app" {
  name                         = "ca-intune-um-${var.environment}"
  container_app_environment_id = azurerm_container_app_environment.env.id
  resource_group_name          = azurerm_resource_group.main.name
  revision_mode                = "Single"

  identity {
    type = "SystemAssigned"
  }

  secret {
    name  = "database-url"
    value = "postgresql://${var.postgres_admin_username}:${urlencode(var.postgres_admin_password)}@${azurerm_postgresql_flexible_server.postgres.fqdn}:5432/${azurerm_postgresql_flexible_server_database.app_db.name}?sslmode=require"
  }

  secret {
    name  = "session-secret"
    value = var.session_secret
  }

  secret {
    name  = "azure-client-secret"
    value = var.azure_client_secret
  }

  template {
    min_replicas = var.environment == "production" ? 2 : 0
    max_replicas = 10

    container {
      name   = "intune-update-manager"
      image  = var.container_image
      cpu    = var.environment == "production" ? 1.0 : 0.5
      memory = var.environment == "production" ? "2Gi" : "1Gi"

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "PORT"
        value = "3000"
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
        name  = "AZURE_REDIRECT_URI"
        value = "${trimsuffix(var.app_url, "/")}/api/auth/entra/callback"
      }
      env {
        name        = "DATABASE_URL"
        secret_name = "database-url"
      }
      env {
        name        = "SESSION_SECRET"
        secret_name = "session-secret"
      }
      env {
        name        = "AZURE_CLIENT_SECRET"
        secret_name = "azure-client-secret"
      }

      liveness_probe {
        transport               = "HTTP"
        path                    = "/api/health/live"
        port                    = 3000
        initial_delay           = 10
        interval_seconds        = 30
        failure_count_threshold = 3
      }

      readiness_probe {
        transport               = "HTTP"
        path                    = "/api/health/ready"
        port                    = 3000
        initial_delay           = 5
        interval_seconds        = 10
        failure_count_threshold = 6
      }
    }
  }

  ingress {
    external_enabled           = true
    allow_insecure_connections = false
    target_port                = 3000
    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }
}

resource "azurerm_role_assignment" "app_kv_secrets_user" {
  scope                = azurerm_key_vault.secrets.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_container_app.app.identity[0].principal_id
}

# Encrypted Azure Storage Account for DR PostgreSQL Backups & Cold Audit Archives (R2.3 / R2.4)
resource "azurerm_storage_account" "dr_backups" {
  name                              = substr(lower("stintuneum${var.environment == "production" ? "prod" : "stg"}${var.resource_suffix}"), 0, 24)
  resource_group_name               = azurerm_resource_group.main.name
  location                          = azurerm_resource_group.main.location
  account_tier                      = "Standard"
  account_replication_type          = var.environment == "production" ? "GRS" : "LRS"
  https_traffic_only_enabled        = true
  min_tls_version                   = "TLS1_2"
  allow_nested_items_to_be_public   = false
  public_network_access_enabled     = false
  shared_access_key_enabled         = false
  infrastructure_encryption_enabled = true

  network_rules {
    default_action = "Deny"
    bypass         = ["AzureServices"]
  }

  blob_properties {
    versioning_enabled = true
    delete_retention_policy {
      days = 30
    }
    container_delete_retention_policy {
      days = 30
    }
  }

  tags = {
    application = "intune-update-manager"
    environment = var.environment
    purpose     = "dr-encrypted-backups"
  }
}

resource "azurerm_storage_container" "dr_backups" {
  name                  = "dr-backups"
  storage_account_id    = azurerm_storage_account.dr_backups.id
  container_access_type = "private"
}

resource "azurerm_role_assignment" "app_dr_storage_blob" {
  scope                = azurerm_storage_account.dr_backups.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_container_app.app.identity[0].principal_id
}
