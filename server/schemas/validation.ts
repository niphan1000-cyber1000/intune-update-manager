import { z } from 'zod';

const deploymentGroupEnum = z.enum(['Pilot', 'Production', 'Critical Systems']);
const adminRoleEnum = z.enum([
  'Global Update Administrator',
  'Intune Policy Operator',
  'Compliance Auditor',
]);

export const claimAdminSchema = z.object({
  passcode: z.string().min(8, 'Passcode must be at least 8 characters.').max(128),
});

export const elevateSessionSchema = z.object({
  passcode: z.string().min(1, 'Admin passcode is required.').max(128),
  targetRole: adminRoleEnum.optional(),
  memberId: z.string().min(1).max(64).optional(),
});

export const systemSettingsPatchSchema = z.object({
  readOnlyDemoMode: z.boolean().optional(),
  requireChangeConfirmation: z.boolean().optional(),
  autoDetectApiOverlap: z.boolean().optional(),
  complianceSlaTargetPercent: z.number().int().min(50).max(100).optional(),
  staleDeviceThresholdDays: z.number().int().min(14).max(180).optional(),
});

export const createRingSchema = z.object({
  name: z.string().trim().min(3, 'Ring name must be at least 3 characters.').max(140),
  description: z.string().trim().max(400).optional().default('Custom enterprise Windows Update ring.'),
  deploymentGroup: deploymentGroupEnum.default('Production'),
  qualityUpdateDeferralDays: z.number().int().min(0).max(30).default(5),
  featureUpdateDeferralDays: z.number().int().min(0).max(365).default(0),
  deadlineForQualityUpdatesDays: z.number().int().min(1).max(30).default(5),
  deadlineForFeatureUpdatesDays: z.number().int().min(2).max(30).default(14),
  gracePeriodDays: z.number().int().min(0).max(7).default(2),
  autoRestartBehavior: z
    .enum([
      'Auto install and restart at maintenance time',
      'Auto install and restart without end-user control',
      'Reset to default',
      'Notify download',
    ])
    .default('Auto install and restart at maintenance time'),
  activeHoursStart: z.string().regex(/^\d{2}:\d{2}$/).default('08:00'),
  activeHoursEnd: z.string().regex(/^\d{2}:\d{2}$/).default('18:00'),
  allowWindows11Upgrade: z.boolean().default(true),
  confirmed: z.boolean().optional(),
});

export const updateRingSchema = z.object({
  qualityUpdateDeferralDays: z.number().int().min(0).max(30).optional(),
  featureUpdateDeferralDays: z.number().int().min(0).max(365).optional(),
  deadlineForQualityUpdatesDays: z.number().int().min(1).max(30).optional(),
  gracePeriodDays: z.number().int().min(0).max(7).optional(),
  status: z.enum(['Active', 'Paused']).optional(),
  autoRestartBehavior: z
    .enum([
      'Auto install and restart at maintenance time',
      'Auto install and restart without end-user control',
      'Reset to default',
      'Notify download',
    ])
    .optional(),
  confirmed: z.boolean().optional(),
});

export const createFeaturePolicySchema = z.object({
  name: z.string().trim().min(3).max(140),
  description: z.string().trim().max(400).optional().default(''),
  targetVersion: z.string().trim().min(3).max(80).default('Windows 11, version 24H2'),
  rolloutMode: z.enum(['Immediate', 'Gradual Rollout', 'Scheduled Offer']).default('Gradual Rollout'),
  offerStartDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default('2026-12-15'),
  deploymentGroup: deploymentGroupEnum.default('Production'),
  confirmed: z.boolean().optional(),
});

export const createQualityPolicySchema = z.object({
  name: z.string().trim().min(3).max(140),
  description: z.string().trim().max(400).optional().default(''),
  releaseId: z.string().trim().min(2).max(40).default('2026.12 B'),
  kbArticle: z.string().trim().min(3).max(60).default('KB5053598'),
  expediteEnabled: z.boolean().default(false),
  daysUntilForcedReboot: z.number().int().min(0).max(14).default(2),
  deploymentGroup: deploymentGroupEnum.default('Pilot'),
  confirmed: z.boolean().optional(),
});

export const updateDriverPolicySchema = z.object({
  approvalMethod: z.enum(['Automatic', 'Manual Review']).optional(),
  status: z.enum(['Active', 'Paused']).optional(),
  approvePendingDrivers: z.boolean().optional(),
  confirmed: z.boolean().optional(),
});

export const reassignGroupSchema = z.object({
  deviceId: z.string().trim().min(1).max(64),
  targetGroupId: z.string().trim().min(1).max(64),
  confirmed: z.boolean().optional(),
});

export const updateRbacSchema = z.object({
  role: adminRoleEnum,
  confirmed: z.boolean().optional(),
});

const scopeList = z.array(z.string().trim().min(1).max(200)).max(200);
export const updateDeviceScopeSchema = z.object({
  deviceScope: z.object({ categories: scopeList.optional(), groupIds: scopeList.optional() }).strict().nullable(),
  confirmed: z.boolean().optional(),
});

export const acknowledgeNotificationSchema = z.object({
  acknowledged: z.boolean().default(true),
});

export const createChangeRequestSchema = z.object({
  title: z.string().trim().min(3).max(200),
  changeType: z.enum([
    'Create Update Ring',
    'Modify Update Ring',
    'Create Feature Policy',
    'Create Quality Policy',
    'Approve Driver Batch',
    'Reassign Deployment Group',
  ]),
  targetPolicyId: z.string().trim().max(128).optional(),
  targetPolicyName: z.string().trim().min(2).max(200),
  deploymentGroup: deploymentGroupEnum.default('Production'),
  payload: z.record(z.string(), z.unknown()),
});

export const approveChangeRequestSchema = z.object({
  decision: z.enum(['Approved', 'Rejected']).default('Approved'),
  notes: z.string().trim().max(500).optional(),
});

export const breakGlassApproveSchema = z.object({
  incidentTicket: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._-]{4,64}$/, 'Incident ticket ID must be 4-64 alphanumeric/._- characters (e.g. INC-2026-001).'),
  justification: z
    .string()
    .trim()
    .min(15, 'Emergency break-glass justification must be at least 15 characters.')
    .max(500),
  breakGlassPassphrase: z.string().max(128).optional(),
  confirmBreakGlass: z.literal(true),
});
