export type ScheduleCadence = 'once' | 'daily' | 'weekly' | 'monthly' | 'cron';
export type ScheduleDeliveryMode = 'direct_send' | 'approval_first';
export type AgentProvider = 'claude' | 'codex';

export interface RuntimeControlSnapshot {
  masterPaused: boolean;
  debounceMs: number;
  ownerTriggerPrefix: string;
  provider: AgentProvider;
  fallbackEnabled: boolean;
  rateLimitedUntil: string | null;
  whatsappAsk: { enabled: boolean; graceMs: number };
}

export interface ToolCheck {
  name: string;
  status: string;
  binaryPath?: string | null;
  version: string | null;
  detail: string;
  installHint?: string | null;
  authHint?: string | null;
}

export interface StatusPayload {
  preflight: {
    checkedAt: string;
    distro: { name: string; family: string; packageManager: string };
    nodeVersion: string;
    claude: ToolCheck;
    codex?: ToolCheck;
    ffmpeg: ToolCheck;
    whisper: ToolCheck;
    allCoreReady: boolean;
    voiceReady: boolean;
  };
  setupSteps: Array<{ id: string; title: string; status: string; detail: string; command?: string }>;
  whatsapp: {
    status: WhatsAppStatus;
    qrDataUrl: string | null;
    ownJid: string | null;
    connection: WhatsAppConnectionInfo | null;
    enabled?: boolean;
    lastDirectorySyncAt: string | null;
  };
  queue: { pending: number; processing: boolean };
  control: RuntimeControlSnapshot;
  counts: {
    activeGroups: number;
    totalGroups: number;
    totalContacts: number;
    pendingApprovals: number;
    pendingPermissions: number;
    missedMessages?: number;
  };
}

/** A message Bond couldn't answer: it kept failing, or it came in while Bond was offline too long. */
export interface MissedMessageView {
  taskId: number;
  groupJid: string;
  groupSubject: string;
  senderName: string;
  text: string;
  sentAtMs: number | null;
  reason: string;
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
  participantCount: number;
  syncedAt: string;
  /** What the agent does for members: answers everyone, #bond look-ups, or drafts on a mention. */
  rule?: 'auto' | 'lookup' | 'drafts';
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

export type WhatsAppStatus =
  | 'disconnected'
  | 'connecting'
  | 'reconnecting'
  | 'qr_ready'
  | 'connected'
  | 'logged_out';

/** Is WhatsApp really working — not just "connected"? (see gateway computeHealth) */
export type WhatsAppHealth = 'working' | 'not_receiving' | 'broken_link' | WhatsAppStatus;

export interface WhatsAppConnectionInfo {
  status: WhatsAppStatus;
  health?: WhatsAppHealth;
  lastMessageAt?: string | null;
  watchingSince?: string | null;
  ownDecryptFailures?: number;
  connectedSince: string | null;
  reconnectAttempts: number;
  nextRetryAt: string | null;
  lastDisconnect: { code: number | null; reason: string; at: string } | null;
}

export interface ApprovalView extends ApprovalItem {
  isPreview: boolean;
  groupSubject: string;
  groupHandle?: string;
  messageBody: string;
}

export interface FeedMessage {
  id: number;
  groupJid: string;
  role: 'member' | 'owner' | 'agent';
  senderName: string;
  mediaType: string;
  body: string;
  transcript: string | null;
  hasAttachment: boolean;
  attachmentName: string | null;
  timestampMs: number;
  /** null = the agent never looked at it; 'ignored' = read, no reply needed */
  taskStatus: string | null;
}

export interface OwnerChatEntry {
  id: number;
  role: 'owner' | 'agent';
  text: string;
  meta: {
    ok?: boolean;
    action?: string;
    targetJid?: string;
    approvalId?: number;
    permissionRequestId?: number;
    /** 'whatsapp' when the Owner asked from their WhatsApp self-chat. */
    source?: string;
    /** Files the Owner sent with the message. */
    attachments?: Array<{ name: string; mime: string; size: number; ref?: string }>;
    /** Files the agent made (paths in its folder, e.g. work/invoice.pdf). */
    files?: string[];
  } | null;
  createdMs: number;
}

export interface FeedPayload {
  messages: FeedMessage[];
  ownerChat: OwnerChatEntry[];
  approvals: ApprovalView[];
  permissions: PermissionRequestView[];
  processingGroups: string[];
}

/** A tool call the agent's CLI refused because it isn't allowed yet — waiting for the Owner. */
export interface PermissionRequestView {
  id: number;
  provider: AgentProvider;
  sessionId: string;
  tools: Array<{ tool: string; input: unknown; label: string; risk: ToolRisk; riskLabel: string; account: string | null }>;
  /** False for money, sending, sharing and deleting: asked every time. */
  canAlways: boolean;
  canTask?: boolean;
  superseded?: boolean;
  origin: 'group' | 'owner_chat';
  groupJid: string | null;
  taskId: number | null;
  messageId: number | null;
  summary: string;
  status: 'pending' | 'allowed' | 'denied';
  createdAt: string;
  resolvedAt: string | null;
  groupSubject: string | null;
  messageBody: string | null;
  senderName: string | null;
}

export type PermissionDecision = 'allow_once' | 'allow_task' | 'allow_always' | 'deny';

export type ToolRisk = 'read' | 'draft' | 'change' | 'send' | 'share' | 'delete' | 'money';

export interface ConnectorInfo {
  name: string;
  label: string;
  toolPrefix: string;
  source: 'claude.ai' | 'local';
  status: 'connected' | 'needs_auth' | 'failed' | 'unknown';
  /** Off → blocked in the CLI's settings; the agent can't see it. */
  enabled: boolean;
  account: string | null;
  business: boolean;
  tools: { autoInPrivate: number; ask: number; alwaysAsk: number; alwaysAskExamples: string[] };
}

export interface ConnectorsPayload {
  checking: boolean;
  checkedAt: string | null;
  items: ConnectorInfo[];
  error: string | null;
  policy: { businessAccount: string | null; privateReads: boolean; workbench: boolean };
}

export interface ProviderInfo {
  cli: ToolCheck | null;
  model: string;
  models: Array<{ id: string; label: string; hint: string }>;
}

export interface AgentOverview {
  provider: AgentProvider;
  fallbackEnabled: boolean;
  rateLimitedUntil: string | null;
  whatsappAsk: { enabled: boolean; graceMs: number; available: boolean };
  /** The Bond Desk group (null = the agent uses your "Message yourself" chat). */
  desk: { jid: string; subject: string; participantCount: number; warning: string | null } | null;
  /** Groups with only you in them that can become the Bond Desk. */
  deskCandidates: Array<{ jid: string; subject: string }>;
  providers: Record<AgentProvider, ProviderInfo>;
  whatsapp: {
    enabled: boolean;
    status: WhatsAppStatus;
    ownJid: string | null;
    qrDataUrl: string | null;
    connection: WhatsAppConnectionInfo | null;
  };
  allowedTools: Array<{ id: string; label: string }>;
  skills: Array<{ name: string; description: string }>;
}

/** One line on what the agent does in a group, shared by the Groups page and the Chat header. */
export function replyRuleText(g: SyncedGroup): string {
  if (!g.isActive) return 'agent not watching';
  if (g.isPaused) return 'reads only · paused';
  if (g.rule === 'auto') return 'answers everyone directly · your ! commands';
  if (g.rule === 'lookup') return 'team #bond look-ups (read-only) · your ! commands · drafts when you\'re mentioned';
  return 'your ! commands · drafts for you when you\'re mentioned';
}
