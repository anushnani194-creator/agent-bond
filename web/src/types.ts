export type ControlSurfaceMode = 'auto' | 'force_self_chat' | 'web_only';
export type PermissionTier = 'auto' | 'ask_me' | 'restricted';
export type PermissionRuleType = 'tool' | 'skill' | 'topic';
export type ScheduleCadence = 'once' | 'daily' | 'weekly' | 'monthly' | 'cron';
export type ScheduleDeliveryMode = 'direct_send' | 'approval_first';

export interface WorkingHoursSchedule {
  enabled: boolean;
  timezone: string;
  days: number[];
  startTime: string;
  endTime: string;
}

export interface RuntimeControlSnapshot {
  masterPaused: boolean;
  strictBlackoutPause: boolean;
  fullAutoMode: boolean;
  debounceMs: number;
  ownerTriggerPrefix: string;
  controlSurfaceMode: ControlSurfaceMode;
  activeControlSurface: 'web' | 'self_chat';
  webAppActive: boolean;
  phoneTakeoverActive: boolean;
  workingHours: WorkingHoursSchedule;
  rateLimitedUntil: string | null;
  dailyDigestEnabled: boolean;
  dailyDigestTime: string;
}

export interface DigestStats {
  activeGroups: number;
  tasksCompleted: number;
  approvalsPending: number;
  approvalsResolved: number;
  overnightPending: number;
  restrictedBlocked: number;
  oneTimeDmsSent: number;
  documentsLogged: number;
  totalLoggedAmount: number;
}

export interface StatusPayload {
  preflight: {
    checkedAt: string;
    distro: { name: string; family: string; packageManager: string };
    nodeVersion: string;
    claude: { status: string; version: string | null; detail: string };
    ffmpeg: { status: string; version: string | null; detail: string };
    whisper: { status: string; version: string | null; detail: string };
    allCoreReady: boolean;
    voiceReady: boolean;
  };
  setupSteps: Array<{ id: string; title: string; status: string; detail: string; command?: string }>;
  whatsapp: {
    status: string;
    qrDataUrl: string | null;
    ownJid: string | null;
    targetGroupJid: string;
    activeGroupJids: string[];
  };
  queue: { pending: number; processing: boolean };
  control: RuntimeControlSnapshot;
  digest: DigestStats;
  counts: {
    activeGroups: number;
    totalGroups: number;
    totalContacts: number;
    pendingApprovals: number;
    overnightPending: number;
    restrictedUnacked: number;
  };
}

export interface SyncedGroup {
  jid: string;
  subject: string;
  handle: string;
  isActive: boolean;
  isPaused: boolean;
  triggerMode: 'mention_only' | 'all_work';
  replyToOwnerTriggers: boolean;
  toneInstructions: string;
  replySignature: string;
  enabledSkillsJson: string;
  workingHoursJson: string | null;
  retentionDays: number;
  participantCount: number;
  syncedAt: string;
}

export interface SyncedContact {
  jid: string;
  phone: string;
  displayName: string;
  pushName: string;
  handle: string;
  groupJidsJson: string;
  syncedAt: string;
}

export interface ApprovalItem {
  id: number;
  taskId: number;
  messageId: number;
  documentId: number | null;
  groupJid: string;
  senderName: string;
  status: string;
  reasonsJson: string;
  draftReply: string;
  finalReply: string | null;
  ownerRepliedInGroup: boolean;
  createdAt: string;
}

export interface OvernightItem {
  id: number;
  messageId: number;
  groupJid: string;
  senderName: string;
  preview: string;
  status: string;
  createdAt: string;
}

export interface RestrictedAlert {
  id: number;
  groupJid: string;
  senderName: string;
  matchedRule: string;
  excerpt: string;
  acknowledged: boolean;
  createdAt: string;
}

export interface PermissionRule {
  id: number;
  tier: PermissionTier;
  scopeGroupJid: string | null;
  ruleType: PermissionRuleType;
  pattern: string;
  description: string;
  enabled: boolean;
}

export interface ScheduledJob {
  id: number;
  name: string;
  groupJid: string;
  cadence: ScheduleCadence;
  scheduleExpr: string;
  runAtIso: string | null;
  timezone: string;
  prompt: string;
  deliveryMode: ScheduleDeliveryMode;
  runDuringSleep: boolean;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
}

export interface LearningProposal {
  id: number;
  targetType: string;
  targetPath: string;
  title: string;
  rationale: string;
  beforeContent: string;
  proposedContent: string;
  status: string;
  createdAt: string;
}

export interface DocumentItem {
  id: number;
  groupJid: string;
  senderName: string;
  status: string;
  documentType: string;
  vendorName: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  currency: string;
  totalAmount: number | null;
  category: string;
  summary: string;
  createdAt: string;
}

export interface ActivityLog {
  id: number;
  level: string;
  category: string;
  message: string;
  createdAt: string;
}

export interface OneTimeDmLog {
  id: number;
  recipientJid: string;
  recipientName: string;
  handleUsed: string;
  prompt: string;
  messageSent: string;
  status: string;
  createdAt: string;
}
