variable "azure_location" {
  description = "Azure region for Intune Update Manager resources"
  type        = string
  default     = "southeastasia"
}

variable "environment" {
  description = "Deployment environment label (staging or production)"
  type        = string
  default     = "production"

  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be either staging or production."
  }
}

variable "resource_suffix" {
  description = "Unique lowercase alphanumeric suffix for globally named Azure Key Vault and PostgreSQL server"
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]{4,10}$", var.resource_suffix))
    error_message = "resource_suffix must be 4-10 lowercase alphanumeric characters."
  }
}

variable "container_image" {
  description = "Container image URI built from Dockerfile (ACR or GHCR)"
  type        = string
}

variable "app_url" {
  description = "Public HTTPS base URL for OIDC redirect construction"
  type        = string

  validation {
    condition     = startswith(var.app_url, "https://")
    error_message = "app_url must use https://."
  }
}

variable "azure_tenant_id" {
  description = "Single-tenant Microsoft Entra ID Tenant GUID"
  type        = string
}

variable "azure_client_id" {
  description = "Microsoft Entra ID App Registration Client ID"
  type        = string
}

variable "azure_client_secret" {
  description = "Microsoft Entra ID App Registration Client Secret"
  type        = string
  sensitive   = true
}

variable "session_secret" {
  description = "HMAC signing key for HTTP sessions (>= 32 chars)"
  type        = string
  sensitive   = true
}

variable "postgres_admin_username" {
  description = "PostgreSQL Flexible Server administrator login"
  type        = string
  default     = "intuneadmin"
}

variable "postgres_admin_password" {
  description = "PostgreSQL Flexible Server administrator password"
  type        = string
  sensitive   = true
}

variable "allow_public_postgres_access" {
  description = "Whether public network access is permitted on PostgreSQL Flexible Server (disable when using private VNet)"
  type        = bool
  default     = false
}

variable "alert_email" {
  description = "Operations email address for Azure Monitor production alerts"
  type        = string
  default     = "secops@contoso-th.com"
}

variable "alert_webhook_uri" {
  description = "Optional HTTPS SIEM / Teams / PagerDuty webhook URL for Azure Monitor Action Group"
  type        = string
  default     = ""
  sensitive   = true
}
