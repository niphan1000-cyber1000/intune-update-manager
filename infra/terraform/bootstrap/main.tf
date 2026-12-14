# R5.3.2: Bootstrap Module for Terraform Remote State Storage (Azure Blob + Entra RBAC)
# Provisions an encrypted, versioned, soft-delete-protected Storage Account with
# shared access keys disabled so state access and Blob Lease locking are governed strictly by Entra RBAC.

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
  features {}
}

variable "azure_location" {
  description = "Azure region for Terraform state storage"
  type        = string
  default     = "southeastasia"
}

variable "resource_suffix" {
  description = "Unique lowercase alphanumeric suffix for the globally unique tfstate storage account"
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]{4,10}$", var.resource_suffix))
    error_message = "resource_suffix must be 4-10 lowercase alphanumeric characters."
  }
}

variable "deployer_principal_ids" {
  description = "Entra ID object IDs (deployment OIDC service principals / platform engineers) authorized for Storage Blob Data Contributor on state"
  type        = list(string)
  default     = []
}

variable "allowed_deployer_cidrs" {
  description = "Optional CIDR ranges permitted through storage network ACLs alongside AzureServices/VNet"
  type        = list(string)
  default     = []
}

resource "azurerm_resource_group" "tfstate" {
  name     = "rg-intune-um-tfstate"
  location = var.azure_location

  tags = {
    application = "intune-update-manager"
    purpose     = "terraform-remote-state"
    managed_by  = "terraform-bootstrap"
  }
}

resource "azurerm_storage_account" "tfstate" {
  name                              = substr(lower("stintuneumtfstate${var.resource_suffix}"), 0, 24)
  resource_group_name               = azurerm_resource_group.tfstate.name
  location                          = azurerm_resource_group.tfstate.location
  account_tier                      = "Standard"
  account_replication_type          = "GRS"
  https_traffic_only_enabled        = true
  min_tls_version                   = "TLS1_2"
  allow_nested_items_to_be_public   = false
  shared_access_key_enabled         = false
  infrastructure_encryption_enabled = true

  network_rules {
    default_action = "Deny"
    bypass         = ["AzureServices"]
    ip_rules       = var.allowed_deployer_cidrs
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
    purpose     = "terraform-remote-state"
  }
}

resource "azurerm_storage_container" "tfstate" {
  name                  = "tfstate"
  storage_account_id    = azurerm_storage_account.tfstate.id
  container_access_type = "private"
}

resource "azurerm_role_assignment" "tfstate_rbac" {
  for_each             = toset(var.deployer_principal_ids)
  scope                = azurerm_storage_account.tfstate.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = each.value
}

output "tfstate_resource_group_name" {
  description = "Resource group holding Terraform remote state storage"
  value       = azurerm_resource_group.tfstate.name
}

output "tfstate_storage_account_name" {
  description = "Storage account name for backend.hcl"
  value       = azurerm_storage_account.tfstate.name
}

output "tfstate_container_name" {
  description = "Private blob container name for Terraform state"
  value       = azurerm_storage_container.tfstate.name
}
