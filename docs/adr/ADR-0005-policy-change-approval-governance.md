# ADR-0005: Policy Change Approval Governance & Configuration Rollback

- **Status**: Accepted
- **Date**: 2026-12-10

## Context
Modifying Windows Update Rings or expedited reboot deadlines can disrupt critical business workstations (ERP, SCADA, Treasury) across the enterprise.

## Decision
1. Introduce a structured Change Request lifecycle (`Pending Approval -> Approved -> Deployed -> Rolled Back / Rejected`):
   - **Create Change Request**: Validates policy parameters and calculates Impact Analysis (target group, affected endpoint count, API overlap warnings).
   - **Approval Gate**: Requires `Global Update Administrator` role and enforces **Separation of Duties** (requester cannot self-approve when another administrator exists, or requires explicit dual-control override flag in single-admin preview).
   - **Idempotent Deployment**: Requires an `Idempotency-Key` header on `/deploy` to prevent duplicate policy writes and stores immutable snapshots in `policy_versions` and `policy_deployment_history`.
   - **Configuration Rollback**: Pauses or restores prior Intune policy configuration while displaying an explicit notice that OS-level feature/quality patches already installed on endpoints cannot be automatically uninstalled via Intune configuration rollback.

## Consequences
- Establishes auditable enterprise change control over fleet-wide update policies.
