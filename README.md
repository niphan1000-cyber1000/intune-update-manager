# Intune Update Manager

An enterprise-grade **Windows Update Management Dashboard** for IT Administrators built with **React 19, TypeScript, Tailwind CSS, and Node.js + Express**, architected for **Microsoft Entra ID (MSAL)**, **Microsoft Graph API** (Intune Device Management & Windows Update for Business Deployment Service), and **PostgreSQL**.

---

## Architecture Overview

```text
[ IT Admin Browser (React 19 + Tailwind) ]
              │  HTTPS + Bearer Session (No Microsoft secrets in frontend)
              ▼
[ Node.js + Express + TypeScript Backend (/api/*) ]
   ├── RBAC & Read-Only Safeguard Middleware
   ├── Immutable Audit Trail Recorder
   ├── Policy Overlap Conflict Detector (Intune Rings vs WUfB DS)
   ├── Report Generator (CSV + Excel .xlsx)
   ├── Phase 1: Clearly Isolated Mock Dataset (server/data/mockIntuneStore.ts)
   └── Phase 2/3: Microsoft Graph Adapter (server/services/graphAdapter.ts)
              │  Server-Side OAuth 2.0 / MSAL Token Acquisition
              ▼
   [ Microsoft Entra ID ] ──▶ [ Microsoft Graph API ] ──▶ [ Windows 10/11 Fleet ]
```

### Important Microsoft Graph API Design Guardrail
Microsoft provides two distinct API planes for Windows Update orchestration:
1. **Intune Device Management (`deviceConfigurations` / WUfB Rings)** — manages deferral periods, deadlines, grace periods, and active hours.
2. **Windows Update for Business Deployment Service (`/admin/windows/updates/*`)** — manages targeted Feature Update versions, Expedited Security Quality patches, and Driver approval gates.

As Microsoft warns, targeting the same Entra ID group with non-zero Ring feature deferrals alongside WUfB Deployment Service Feature Update policies causes overlapping policy conflicts. **Intune Update Manager** automatically detects and flags these overlaps and offers a controlled remediation workflow.

---

## Core Modules

| Module | Capabilities |
| :--- | :--- |
| **Dashboard** | Fleet KPIs, Intune-style Security Update Status breakdown (`Critical`, `Exposed`, `Current`, `Unknown build`, `Not checked in 90+ days`), Quality & Feature compliance donuts, 8-week deployment trends, Windows version distribution, and active alerts. |
| **Device Inventory** | Searchable, multi-filter Windows 10/11 inventory with OS builds, check-in status, error codes, and slide-over Device Inspector showing BitLocker status, Windows 11 eligibility, and per-device KB update history. |
| **Update Policies** | Manage Windows Update Rings, Feature Update Policies, Quality Security Update Policies, and Driver Update Policies with API conflict guardrails and mandatory confirmation dialogs. |
| **Deployment Groups** | Staged rollout management for **Pilot**, **Production**, and **Critical Systems** Entra ID groups with audited device reassignment. |
| **Compliance** | Non-compliant device queue, Windows Update Agent HRESULT error diagnostics (`0x800f0922`, `0x80070070`, `0x80248007`, `0x800705b4`) with remediation guidance, and departmental SLA tracking. |
| **Reports** | Live preview and downloadable **CSV** (formula-injection protected) and **Microsoft Excel (`.xlsx`)** exports for Compliance, Failed Updates, Windows Versions, and Update History. |
| **Notifications** | Severity-filtered operational alerts with acknowledgement tracking and deep links to affected views. |
| **Administration** | Microsoft Entra ID / Graph API readiness status, RBAC directory (`Global Update Administrator`, `Intune Policy Operator`, `Compliance Auditor`), searchable Audit Logs, and Read-Only Demonstration safeguards. |

---

## Phased Deployment Strategy

### Phase 1 (Current Default — Demonstration & Governance Validation)
- Operates on a clearly labeled **Mock Demonstration Dataset** (`INTUNE_DATA_SOURCE=mock`) — never pretending to represent live tenant telemetry.
- **Read-Only Demonstration Mode** is enabled by default so no accidental policy mutations occur until a `Global Update Administrator` explicitly unlocks Sandbox Write Mode under **Administration → Settings**.

### Phase 2 (Read-Only Microsoft Graph Integration)
1. Register a confidential client application in **Microsoft Entra ID**.
2. Grant least-privilege read-only Microsoft Graph permissions:
   - `DeviceManagementManagedDevices.Read.All`
   - `DeviceManagementConfiguration.Read.All`
   - `WindowsUpdates.Read.All`
   - `Group.Read.All`
3. Provision PostgreSQL using `server/db/schema.sql`.
4. Configure server-side environment variables (see `.env.example`):
   - `INTUNE_DATA_SOURCE=graph`
   - `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `DATABASE_URL`

### Phase 3 (Controlled Policy Management)
1. Grant write permissions only after RBAC and change-management approvals:
   - `DeviceManagementConfiguration.ReadWrite.All`
   - `WindowsUpdates.ReadWrite.All`
2. Keep `requireChangeConfirmation=true` and `autoDetectApiOverlap=true` enabled so every modification requires explicit admin confirmation and writes an audit record.

---

## Folder Structure

```text
├── server.ts                         # Express entry point (port 3000 + Vite middleware)
├── server/
│   ├── types.ts                      # Shared domain models
│   ├── db/schema.sql                 # PostgreSQL relational schema
│   ├── data/mockIntuneStore.ts       # Isolated Phase 1 mock dataset & conflict detector
│   ├── middleware/auth.ts            # HMAC-signed Bearer session & RBAC enforcement
│   ├── services/graphAdapter.ts      # Server-side Entra ID / Graph API integration layer
│   └── routes/api.ts                 # Validated REST API & CSV/XLSX report generator
├── src/
│   ├── App.tsx                       # Responsive enterprise shell + light/dark mode
│   ├── index.css                     # Tailwind v4 + @custom-variant dark + typography
│   ├── services/apiClient.ts         # Typed API client (in-memory Bearer auth)
│   └── components/
│       ├── DashboardView.tsx
│       ├── DeviceInventoryView.tsx
│       ├── UpdatePoliciesView.tsx
│       ├── DeploymentGroupsView.tsx
│       ├── ComplianceView.tsx
│       ├── ReportsView.tsx
│       ├── NotificationsView.tsx
│       ├── AdministrationView.tsx
│       ├── ConfirmActionModal.tsx
│       └── StatusIndicator.tsx
└── .env.example                      # Server-side environment variable template
```

---

## Phase 0 Documentation & Governance

Full architecture blueprints, ADRs, PRD, and security design documents live under `docs/`:
- `docs/architecture/architecture-blueprint.md`
- `docs/architecture/repository-structure.md`
- `docs/adr/ADR-0001-api-plane-separation.md` through `ADR-0005-policy-change-approval-governance.md`
- `docs/prd/intune-update-manager-prd.md`
- `docs/security/security-design.md`

---

## Local Development & Verification

```bash
npm install
npm run dev       # Starts hardened Express API + Vite React dev server on http://localhost:3000
npm run lint      # Runs TypeScript type-check (tsc --noEmit)
npm test          # Runs Vitest unit & Supertest security integration tests
npm run build     # Builds production frontend bundle
npm start         # Runs production TypeScript server via tsx
```
