variable "project_id" {
  description = "Google Cloud Project ID hosting Intune Update Manager"
  type        = string
}

variable "region" {
  description = "Primary deployment region"
  type        = string
  default     = "asia-southeast1"
}

variable "environment" {
  description = "Deployment environment label (staging or production)"
  type        = string
  default     = "production"
}

variable "container_image" {
  description = "Container image URI built from Dockerfile"
  type        = string
}

variable "app_url" {
  description = "Public HTTPS base URL for OIDC redirect construction"
  type        = string
}

variable "azure_tenant_id" {
  description = "Single-tenant Microsoft Entra ID Tenant GUID"
  type        = string
}

variable "azure_client_id" {
  description = "Microsoft Entra ID App Registration Client ID"
  type        = string
}
