# ADR-0001: Microsoft Graph API Plane Separation

- **Status**: Accepted
- **Date**: 2026-12-10

## Context
Microsoft Intune exposes two distinct API surfaces for Windows updates:
1. Intune Device Management (`windowsUpdateForBusinessConfiguration` device configurations / Update Rings).
2. Windows Update for Business Deployment Service (`/admin/windows/updates/*` for Feature, Expedited Quality, and Driver policies).

Microsoft explicitly warns that targeting the same Entra ID group with non-zero Ring feature deferrals alongside WUfB Deployment Service Feature Update policies causes overlapping setting conflicts and unpredictable update suppression.

## Decision
1. Model `apiPlane` explicitly on every policy (`Intune WUfB Ring API` vs `WUfB Deployment Service (Graph)`).
2. Implement deterministic conflict detection (`detectPolicyConflicts`) checking active Update Rings against active Feature Update policies targeting the same `entraGroupId`.
3. Provide one-click guided remediation (setting `featureUpdateDeferralDays = 0` on the overlapping ring) routed through Change Governance.

## Consequences
- Prevents silent OS upgrade freezes caused by conflicting deferral policies.
- Requires operators to verify policy plane impact prior to deployment approval.
