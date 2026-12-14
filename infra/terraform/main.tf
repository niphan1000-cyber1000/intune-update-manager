terraform {
  required_version = ">= 1.6.0"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }

  # R5.3.2: Remote State stored in Azure Storage with native Blob Lease locking,
  # versioning, soft-delete recovery, and Entra ID RBAC authentication (no static storage keys).
  # Supply target coordinates at init via: terraform init -backend-config=backend.hcl
  backend "azurerm" {
    use_azuread_auth = true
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

# R4.1: Isolated Azure Virtual Network, Delegated Subnets & NSGs
resource "azurerm_virtual_network" "main" {
  name                = "vnet-intune-um-${var.environment}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  address_space       = [var.vnet_address_space]

  tags = {
    application = "intune-update-manager"
    environment = var.environment
  }
}

resource "azurerm_subnet" "container_apps" {
  name                 = "snet-container-apps"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = [var.container_apps_subnet_prefix]

  delegation {
    name = "container-apps-delegation"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_subnet" "postgres" {
  name                 = "snet-postgres"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = [var.postgres_subnet_prefix]
  service_endpoints    = ["Microsoft.Storage"]

  delegation {
    name = "postgres-flexible-delegation"
    service_delegation {
      name    = "Microsoft.DBforPostgreSQL/flexibleServers"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_subnet" "private_endpoints" {
  name                 = "snet-private-endpoints"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = [var.private_endpoints_subnet_prefix]
}

resource "azurerm_subnet" "ci_runner" {
  name                 = "snet-ci-runner"
  resource_group_name  = azurerm_resource_group.main.name
  virtual_network_name = azurerm_virtual_network.main.name
  address_prefixes     = [var.ci_runner_subnet_prefix]
}

resource "azurerm_network_security_group" "postgres" {
  name                = "nsg-psql-${var.environment}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name

  security_rule {
    name                       = "AllowContainerAppsPostgres"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "5432"
    source_address_prefix      = var.container_apps_subnet_prefix
    destination_address_prefix = var.postgres_subnet_prefix
  }

  security_rule {
    name                       = "DenyAllOtherInbound"
    priority                   = 4096
    direction                  = "Inbound"
    access                     = "Deny"
    protocol                   = "*"
    source_port_range          = "*"
    destination_port_range     = "*"
    source_address_prefix      = "*"
    destination_address_prefix = "*"
  }
}

resource "azurerm_subnet_network_security_group_association" "postgres" {
  subnet_id                 = azurerm_subnet.postgres.id
  network_security_group_id = azurerm_network_security_group.postgres.id
}

resource "azurerm_network_security_group" "private_endpoints" {
  name                = "nsg-pe-${var.environment}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name

  security_rule {
    name                       = "AllowVnetHttpsInbound"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "443"
    source_address_prefix      = var.container_apps_subnet_prefix
    destination_address_prefix = var.private_endpoints_subnet_prefix
  }

  security_rule {
    name                       = "AllowCiRunnerHttpsInbound"
    priority                   = 110
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "443"
    source_address_prefix      = var.ci_runner_subnet_prefix
    destination_address_prefix = var.private_endpoints_subnet_prefix
  }

  security_rule {
    name                       = "DenyAllOtherInbound"
    priority                   = 4096
    direction                  = "Inbound"
    access                     = "Deny"
    protocol                   = "*"
    source_port_range          = "*"
    destination_port_range     = "*"
    source_address_prefix      = "*"
    destination_address_prefix = "*"
  }
}

resource "azurerm_subnet_network_security_group_association" "private_endpoints" {
  subnet_id                 = azurerm_subnet.private_endpoints.id
  network_security_group_id = azurerm_network_security_group.private_endpoints.id
}

resource "azurerm_log_analytics_workspace" "logs" {
  name                = "law-intune-um-${var.environment}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  sku                 = "PerGB2018"
  retention_in_days   = var.environment == "production" ? 90 : 30
}

# R4.1: User-Assigned Managed Identity for Key Vault Secret References, ACR Pull & DR Blob Access
resource "azurerm_user_assigned_identity" "app" {
  name                = "id-intune-um-${var.environment}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
}

# R4.1 / R5.3.3: Private Azure Container Registry (Premium SKU, zero public ingress, Private Endpoint + Managed Identity AcrPull)
resource "azurerm_container_registry" "acr" {
  name                          = substr(lower("acrintuneum${var.environment == "production" ? "prod" : "stg"}${var.resource_suffix}"), 0, 50)
  resource_group_name           = azurerm_resource_group.main.name
  location                      = azurerm_resource_group.main.location
  sku                           = "Premium"
  admin_enabled                 = false
  anonymous_pull_enabled        = false
  public_network_access_enabled = false
  network_rule_bypass_option    = "AzureServices"
  data_endpoint_enabled         = true

  tags = {
    application = "intune-update-manager"
    environment = var.environment
  }
}

resource "azurerm_private_dns_zone" "acr" {
  name                = "privatelink.azurecr.io"
  resource_group_name = azurerm_resource_group.main.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "acr" {
  name                  = "pdnslink-acr-${var.environment}"
  resource_group_name   = azurerm_resource_group.main.name
  private_dns_zone_name = azurerm_private_dns_zone.acr.name
  virtual_network_id    = azurerm_virtual_network.main.id
  registration_enabled  = false
}

resource "azurerm_private_endpoint" "acr" {
  name                = "pe-acr-intune-um-${var.environment}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  subnet_id           = azurerm_subnet.private_endpoints.id

  private_service_connection {
    name                           = "psc-acr"
    private_connection_resource_id = azurerm_container_registry.acr.id
    subresource_names              = ["registry"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "default"
    private_dns_zone_ids = [azurerm_private_dns_zone.acr.id]
  }
}

resource "azurerm_role_assignment" "app_acr_pull" {
  scope                = azurerm_container_registry.acr.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.app.principal_id
}

resource "azurerm_key_vault" "secrets" {
  name                          = substr("kv-intuneum-${var.environment}-${var.resource_suffix}", 0, 24)
  location                      = azurerm_resource_group.main.location
  resource_group_name           = azurerm_resource_group.main.name
  tenant_id                     = var.azure_tenant_id
  sku_name                      = "standard"
  rbac_authorization_enabled    = true
  purge_protection_enabled      = var.environment == "production"
  soft_delete_retention_days    = 30
  enabled_for_disk_encryption   = false
  public_network_access_enabled = var.environment != "production"

  network_acls {
    default_action = "Deny"
    bypass         = "AzureServices"
  }
}

resource "azurerm_private_dns_zone" "key_vault" {
  name                = "privatelink.vaultcore.azure.net"
  resource_group_name = azurerm_resource_group.main.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "key_vault" {
  name                  = "pdnslink-kv-${var.environment}"
  resource_group_name   = azurerm_resource_group.main.name
  private_dns_zone_name = azurerm_private_dns_zone.key_vault.name
  virtual_network_id    = azurerm_virtual_network.main.id
  registration_enabled  = false
}

resource "azurerm_private_endpoint" "key_vault" {
  name                = "pe-kv-intune-um-${var.environment}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  subnet_id           = azurerm_subnet.private_endpoints.id

  private_service_connection {
    name                           = "psc-key-vault"
    private_connection_resource_id = azurerm_key_vault.secrets.id
    subresource_names              = ["vault"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "default"
    private_dns_zone_ids = [azurerm_private_dns_zone.key_vault.id]
  }
}

resource "azurerm_role_assignment" "app_kv_secrets_user" {
  scope                = azurerm_key_vault.secrets.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.app.principal_id
}

# R4.1: Private DNS & Delegated VNet Integration for PostgreSQL 16 Flexible Server
resource "azurerm_private_dns_zone" "postgres" {
  name                = "privatelink.postgres.database.azure.com"
  resource_group_name = azurerm_resource_group.main.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "postgres" {
  name                  = "pdnslink-psql-${var.environment}"
  resource_group_name   = azurerm_resource_group.main.name
  private_dns_zone_name = azurerm_private_dns_zone.postgres.name
  virtual_network_id    = azurerm_virtual_network.main.id
  registration_enabled  = false
}

# Managed PostgreSQL 16 Flexible Server with private VNet networking, automated backups & TLS enforcement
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
  delegated_subnet_id           = azurerm_subnet.postgres.id
  private_dns_zone_id           = azurerm_private_dns_zone.postgres.id

  dynamic "high_availability" {
    for_each = var.environment == "production" ? toset(["zone-redundant"]) : toset([])
    content {
      mode = "ZoneRedundant"
    }
  }

  depends_on = [azurerm_private_dns_zone_virtual_network_link.postgres]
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

# R4.1: Key Vault Secrets referenced via Managed Identity (no raw secret values in Container App manifest)
resource "azurerm_key_vault_secret" "database_url" {
  name         = "database-url"
  value        = "postgresql://${var.postgres_admin_username}:${urlencode(var.postgres_admin_password)}@${azurerm_postgresql_flexible_server.postgres.fqdn}:5432/${azurerm_postgresql_flexible_server_database.app_db.name}?sslmode=require"
  key_vault_id = azurerm_key_vault.secrets.id
  content_type = "application/x-connection-string"

  depends_on = [azurerm_private_endpoint.key_vault]
}

resource "azurerm_key_vault_secret" "session_secret" {
  name         = "session-secret"
  value        = var.session_secret
  key_vault_id = azurerm_key_vault.secrets.id
  content_type = "text/plain"

  depends_on = [azurerm_private_endpoint.key_vault]
}

resource "azurerm_key_vault_secret" "azure_client_secret" {
  name         = "azure-client-secret"
  value        = var.azure_client_secret
  key_vault_id = azurerm_key_vault.secrets.id
  content_type = "text/plain"

  depends_on = [azurerm_private_endpoint.key_vault]
}

resource "azurerm_key_vault_secret" "backup_encryption_key" {
  name         = "backup-encryption-key"
  value        = var.backup_encryption_key
  key_vault_id = azurerm_key_vault.secrets.id
  content_type = "text/plain"

  depends_on = [azurerm_private_endpoint.key_vault]
}

resource "azurerm_key_vault_secret" "break_glass_passphrase" {
  name         = "break-glass-passphrase"
  value        = var.break_glass_passphrase
  key_vault_id = azurerm_key_vault.secrets.id
  content_type = "text/plain"

  depends_on = [azurerm_private_endpoint.key_vault]
}

resource "azurerm_container_app_environment" "env" {
  name                           = "cae-intune-um-${var.environment}"
  location                       = azurerm_resource_group.main.location
  resource_group_name            = azurerm_resource_group.main.name
  log_analytics_workspace_id     = azurerm_log_analytics_workspace.logs.id
  infrastructure_subnet_id       = azurerm_subnet.container_apps.id
  internal_load_balancer_enabled = var.internal_only_ingress
}

resource "azurerm_container_app" "app" {
  name                         = "ca-intune-um-${var.environment}"
  container_app_environment_id = azurerm_container_app_environment.env.id
  resource_group_name          = azurerm_resource_group.main.name
  revision_mode                = "Single"

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.app.id]
  }

  registry {
    server   = azurerm_container_registry.acr.login_server
    identity = azurerm_user_assigned_identity.app.id
  }

  secret {
    name                = "database-url"
    key_vault_secret_id = azurerm_key_vault_secret.database_url.versionless_id
    identity            = azurerm_user_assigned_identity.app.id
  }

  secret {
    name                = "session-secret"
    key_vault_secret_id = azurerm_key_vault_secret.session_secret.versionless_id
    identity            = azurerm_user_assigned_identity.app.id
  }

  secret {
    name                = "azure-client-secret"
    key_vault_secret_id = azurerm_key_vault_secret.azure_client_secret.versionless_id
    identity            = azurerm_user_assigned_identity.app.id
  }

  secret {
    name                = "backup-encryption-key"
    key_vault_secret_id = azurerm_key_vault_secret.backup_encryption_key.versionless_id
    identity            = azurerm_user_assigned_identity.app.id
  }

  secret {
    name                = "break-glass-passphrase"
    key_vault_secret_id = azurerm_key_vault_secret.break_glass_passphrase.versionless_id
    identity            = azurerm_user_assigned_identity.app.id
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
        name  = "SKIP_RUNTIME_MIGRATIONS"
        value = "true"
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
      env {
        name        = "BACKUP_ENCRYPTION_KEY"
        secret_name = "backup-encryption-key"
      }
      env {
        name        = "BREAK_GLASS_PASSPHRASE"
        secret_name = "break-glass-passphrase"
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
    external_enabled           = !var.internal_only_ingress
    allow_insecure_connections = false
    target_port                = 3000
    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  lifecycle {
    precondition {
      condition     = var.environment != "production" || var.internal_only_ingress || var.waf_edge_protected
      error_message = "Production deployments must keep internal_only_ingress = true unless waf_edge_protected = true (Azure Front Door / App Gateway WAF verified)."
    }
  }

  depends_on = [
    azurerm_role_assignment.app_kv_secrets_user,
    azurerm_role_assignment.app_acr_pull,
    azurerm_role_assignment.app_dr_storage_blob,
    azurerm_private_endpoint.acr,
    azurerm_private_dns_zone_virtual_network_link.acr,
  ]
}

# R5.3.1: Isolated Azure Container Apps Job for Private VNet PostgreSQL Schema Migrations
# Runs idempotent versioned migrations inside snet-container-apps using Managed Identity + Key Vault
# so GitHub-hosted runners never require public PostgreSQL network access and API replicas never race on DDL.
resource "azurerm_container_app_job" "db_migrate" {
  name                         = "caj-intune-um-migrate-${var.environment}"
  location                     = azurerm_resource_group.main.location
  resource_group_name          = azurerm_resource_group.main.name
  container_app_environment_id = azurerm_container_app_environment.env.id

  replica_timeout_in_seconds = 600
  replica_retry_limit        = 2

  manual_trigger_config {
    parallelism              = 1
    replica_completion_count = 1
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.app.id]
  }

  registry {
    server   = azurerm_container_registry.acr.login_server
    identity = azurerm_user_assigned_identity.app.id
  }

  secret {
    name                = "database-url"
    key_vault_secret_id = azurerm_key_vault_secret.database_url.versionless_id
    identity            = azurerm_user_assigned_identity.app.id
  }

  template {
    container {
      name    = "db-migrate"
      image   = var.container_image
      cpu     = 0.5
      memory  = "1Gi"
      command = ["node"]
      args    = ["migrate.mjs", "--require-db"]

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "INTUNE_DATA_SOURCE"
        value = "graph"
      }
      env {
        name  = "DATABASE_SSL"
        value = "true"
      }
      env {
        name        = "DATABASE_URL"
        secret_name = "database-url"
      }
    }
  }

  tags = {
    application = "intune-update-manager"
    environment = var.environment
    purpose     = "database-migration"
  }

  depends_on = [
    azurerm_role_assignment.app_kv_secrets_user,
    azurerm_role_assignment.app_acr_pull,
    azurerm_private_endpoint.acr,
    azurerm_private_dns_zone_virtual_network_link.acr,
    azurerm_postgresql_flexible_server_database.app_db,
    azurerm_key_vault_secret.database_url,
  ]
}

# Encrypted Azure Storage Account for DR PostgreSQL Backups & Cold Audit Archives (R2.3 / R2.4 / R4.1)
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

resource "azurerm_private_dns_zone" "storage_blob" {
  name                = "privatelink.blob.core.windows.net"
  resource_group_name = azurerm_resource_group.main.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "storage_blob" {
  name                  = "pdnslink-blob-${var.environment}"
  resource_group_name   = azurerm_resource_group.main.name
  private_dns_zone_name = azurerm_private_dns_zone.storage_blob.name
  virtual_network_id    = azurerm_virtual_network.main.id
  registration_enabled  = false
}

resource "azurerm_private_endpoint" "dr_storage_blob" {
  name                = "pe-blob-intune-um-${var.environment}"
  location            = azurerm_resource_group.main.location
  resource_group_name = azurerm_resource_group.main.name
  subnet_id           = azurerm_subnet.private_endpoints.id

  private_service_connection {
    name                           = "psc-dr-storage-blob"
    private_connection_resource_id = azurerm_storage_account.dr_backups.id
    subresource_names              = ["blob"]
    is_manual_connection           = false
  }

  private_dns_zone_group {
    name                 = "default"
    private_dns_zone_ids = [azurerm_private_dns_zone.storage_blob.id]
  }
}

resource "azurerm_role_assignment" "app_dr_storage_blob" {
  scope                = azurerm_storage_account.dr_backups.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.app.principal_id
}
