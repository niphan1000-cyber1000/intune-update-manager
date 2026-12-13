# R3.6: Azure Monitor Action Group, Metric Alerts & Log Analytics Query Alerts

resource "azurerm_monitor_action_group" "ops" {
  name                = "ag-intune-um-${var.environment}"
  resource_group_name = azurerm_resource_group.main.name
  short_name          = "intuneops"

  email_receiver {
    name                    = "secops-primary"
    email_address           = var.alert_email
    use_common_alert_schema = true
  }

  dynamic "webhook_receiver" {
    for_each = nonsensitive(var.alert_webhook_uri != "") ? toset(["siem-webhook"]) : toset([])
    content {
      name                    = "siem-webhook"
      service_uri             = var.alert_webhook_uri
      use_common_alert_schema = true
    }
  }
}

resource "azurerm_monitor_metric_alert" "postgres_cpu_high" {
  name                = "alert-psql-cpu-${var.environment}"
  resource_group_name = azurerm_resource_group.main.name
  scopes              = [azurerm_postgresql_flexible_server.postgres.id]
  description         = "PostgreSQL Flexible Server CPU utilization exceeded 80% over 15 minutes"
  severity            = 2
  frequency           = "PT5M"
  window_size         = "PT15M"

  criteria {
    metric_namespace = "Microsoft.DBforPostgreSQL/flexibleServers"
    metric_name      = "cpu_percent"
    aggregation      = "Average"
    operator         = "GreaterThan"
    threshold        = 80
  }

  action {
    action_group_id = azurerm_monitor_action_group.ops.id
  }
}

resource "azurerm_monitor_metric_alert" "postgres_storage_high" {
  name                = "alert-psql-storage-${var.environment}"
  resource_group_name = azurerm_resource_group.main.name
  scopes              = [azurerm_postgresql_flexible_server.postgres.id]
  description         = "PostgreSQL Flexible Server allocated storage exceeded 80%"
  severity            = 1
  frequency           = "PT5M"
  window_size         = "PT15M"

  criteria {
    metric_namespace = "Microsoft.DBforPostgreSQL/flexibleServers"
    metric_name      = "storage_percent"
    aggregation      = "Maximum"
    operator         = "GreaterThan"
    threshold        = 80
  }

  action {
    action_group_id = azurerm_monitor_action_group.ops.id
  }
}

resource "azurerm_monitor_scheduled_query_rules_alert_v2" "app_5xx_spike" {
  name                = "alert-ca-5xx-spike-${var.environment}"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location

  evaluation_frequency = "PT5M"
  window_duration      = "PT15M"
  scopes               = [azurerm_log_analytics_workspace.logs.id]
  severity             = 1
  description          = "Triggers when Intune Update Manager logs repeated HTTP 5xx or fatal runtime errors"

  criteria {
    query = <<-QUERY
      ContainerAppConsoleLogs_CL
      | where ContainerAppName_s == "ca-intune-um-${var.environment}"
      | where Log_s has_any ("DATABASE_UNAVAILABLE", "Internal server error", "\"level\":\"error\"")
      | summarize ErrorCount = count()
    QUERY

    time_aggregation_method = "Maximum"
    metric_measure_column   = "ErrorCount"
    threshold               = 5
    operator                = "GreaterThanOrEqual"

    failing_periods {
      minimum_failing_periods_to_trigger_alert = 1
      number_of_evaluation_periods             = 1
    }
  }

  action {
    action_groups = [azurerm_monitor_action_group.ops.id]
  }
}

resource "azurerm_monitor_scheduled_query_rules_alert_v2" "app_rbac_denials" {
  name                = "alert-ca-rbac-denials-${var.environment}"
  resource_group_name = azurerm_resource_group.main.name
  location            = azurerm_resource_group.main.location

  evaluation_frequency = "PT5M"
  window_duration      = "PT15M"
  scopes               = [azurerm_log_analytics_workspace.logs.id]
  severity             = 2
  description          = "Triggers on abnormal spikes in RBAC denials or Graph sync failures"

  criteria {
    query = <<-QUERY
      ContainerAppConsoleLogs_CL
      | where ContainerAppName_s == "ca-intune-um-${var.environment}"
      | where Log_s has_any ("Denied (RBAC)", "SEPARATION_OF_DUTIES", "GRAPH_VERIFICATION_FAILED")
      | summarize DenialCount = count()
    QUERY

    time_aggregation_method = "Maximum"
    metric_measure_column   = "DenialCount"
    threshold               = 10
    operator                = "GreaterThanOrEqual"

    failing_periods {
      minimum_failing_periods_to_trigger_alert = 1
      number_of_evaluation_periods             = 1
    }
  }

  action {
    action_groups = [azurerm_monitor_action_group.ops.id]
  }
}
