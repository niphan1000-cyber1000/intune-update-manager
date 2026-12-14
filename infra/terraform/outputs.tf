output "container_app_url" {
  description = "Deployed Azure Container App HTTPS FQDN"
  value       = "https://${azurerm_container_app.app.ingress[0].fqdn}"
}

output "vnet_id" {
  description = "Isolated Azure Virtual Network ID"
  value       = azurerm_virtual_network.main.id
}

output "acr_login_server" {
  description = "Azure Container Registry login server (Private Endpoint + Managed Identity AcrPull enabled)"
  value       = azurerm_container_registry.acr.login_server
}

output "acr_private_endpoint_id" {
  description = "Private Endpoint ID securing Azure Container Registry inside snet-private-endpoints"
  value       = azurerm_private_endpoint.acr.id
}

output "acr_private_dns_zone" {
  description = "Private DNS zone resolving Private ACR inside the VNet"
  value       = azurerm_private_dns_zone.acr.name
}

output "ci_runner_subnet_id" {
  description = "Subnet ID designated for VNet-integrated CI/CD runners pushing to Private ACR"
  value       = azurerm_subnet.ci_runner.id
}

output "postgres_server_fqdn" {
  description = "Azure PostgreSQL Flexible Server private FQDN"
  value       = azurerm_postgresql_flexible_server.postgres.fqdn
}

output "postgres_private_dns_zone" {
  description = "Private DNS zone for Azure PostgreSQL Flexible Server"
  value       = azurerm_private_dns_zone.postgres.name
}

output "key_vault_uri" {
  description = "Azure Key Vault URI"
  value       = azurerm_key_vault.secrets.vault_uri
}

output "container_app_principal_id" {
  description = "User-Assigned Managed Identity Principal ID of the Azure Container App"
  value       = azurerm_user_assigned_identity.app.principal_id
}

output "container_app_identity_id" {
  description = "User-Assigned Managed Identity Resource ID"
  value       = azurerm_user_assigned_identity.app.id
}

output "dr_backup_storage_account" {
  description = "Encrypted Azure Storage Account name for DR PostgreSQL backups & audit archives"
  value       = azurerm_storage_account.dr_backups.name
}

output "dr_backup_container_name" {
  description = "Private Azure Blob container storing encrypted DR backups"
  value       = azurerm_storage_container.dr_backups.name
}

output "monitor_action_group_id" {
  description = "Azure Monitor Action Group resource ID for operational alert routing"
  value       = azurerm_monitor_action_group.ops.id
}

output "migration_job_name" {
  description = "Azure Container Apps Job name for Private VNet PostgreSQL schema migrations"
  value       = azurerm_container_app_job.db_migrate.name
}
