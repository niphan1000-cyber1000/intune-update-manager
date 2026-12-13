output "container_app_url" {
  description = "Deployed Azure Container App HTTPS FQDN"
  value       = "https://${azurerm_container_app.app.ingress[0].fqdn}"
}

output "postgres_server_fqdn" {
  description = "Azure PostgreSQL Flexible Server FQDN"
  value       = azurerm_postgresql_flexible_server.postgres.fqdn
}

output "key_vault_uri" {
  description = "Azure Key Vault URI"
  value       = azurerm_key_vault.secrets.vault_uri
}

output "container_app_principal_id" {
  description = "Managed Identity Principal ID of the Azure Container App"
  value       = azurerm_container_app.app.identity[0].principal_id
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
