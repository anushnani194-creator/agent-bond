import { z } from 'zod';

export type MessageRole = 'owner' | 'member' | 'agent';
export type MediaType = 'text' | 'image' | 'pdf' | 'audio' | 'document';
export type DocumentStatus = 'auto_approved' | 'approved' | 'pending_approval' | 'rejected' | 'ignored';
export type TaskStatus = 'queued' | 'processing' | 'awaiting_approval' | 'completed' | 'failed' | 'ignored';
export type ApprovalStatus = 'pending' | 'approved_sent' | 'approved_silent' | 'rejected';
export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

// --- v2 Types ---
export type GroupTriggerMode = 'mention_only' | 'all_work';
export type ScheduleCadence = 'once' | 'daily' | 'weekly' | 'monthly' | 'cron';
export type ScheduleDeliveryMode = 'direct_send' | 'approval_first';


export interface SyncedGroupRecord {
  jid: string;
  subject: string;
  handle: string;
  isActive: boolean;
  isPaused: boolean;
  triggerMode: GroupTriggerMode;
  replyToOwnerTriggers: boolean;
  toneInstructions: string;
  replySignature: string;
  enabledSkillsJson: string;
  workingHoursJson: string | null;
  retentionDays: number;
  participantCount: number;
  syncedAt: string;
  updatedAt: string;
}

export interface SyncedContactRecord {
  jid: string;
  phone: string;
  displayName: string;
  pushName: string;
  handle: string;
  groupJidsJson: string;
  syncedAt: string;
  updatedAt: string;
}


export interface ScheduledJobRecord {
  id: number;
  name: string;
  groupJid: string;
  cadence: ScheduleCadence;
  scheduleExpr: string;
  runAtIso: string | null;
  timezone: string;
  prompt: string;
  skillName: string | null;
  deliveryMode: ScheduleDeliveryMode;
  runDuringSleep: boolean;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  createdAt: string;
}




export const LineItemSchema = z.object({
  description: z.string(),
  quantity: z.number().nullable().default(null),
  unit_price: z.number().nullable().default(null),
  amount: z.number().nullable().default(null),
});

export const ExtractedDocumentSchema = z.object({
  is_financial_document: z.boolean(),
  document_type: z
    .enum(['invoice', 'receipt', 'bill', 'credit_note', 'purchase_order', 'other'])
    .default('other'),
  vendor_name: z.string().nullable().default(null),
  invoice_number: z.string().nullable().default(null),
  invoice_date: z.string().nullable().default(null),
  due_date: z.string().nullable().default(null),
  currency: z.string().default('INR'),
  subtotal: z.number().nullable().default(null),
  tax_amount: z.number().nullable().default(null),
  tax_id: z.string().nullable().default(null),
  total_amount: z.number().nullable().default(null),
  payment_status: z.enum(['paid', 'unpaid', 'partial', 'unknown']).default('unknown'),
  category: z.string().default('Other'),
  summary: z.string().default(''),
  line_items: z.array(LineItemSchema).default([]),
});

export type ExtractedDocument = z.infer<typeof ExtractedDocumentSchema>;

export const PlannedActionSchema = z.object({
  tool: z.string(),
  description: z.string(),
  params: z.record(z.unknown()).default({}),
  sensitive: z.boolean().default(false),
});

export type PlannedAction = z.infer<typeof PlannedActionSchema>;

export const AgentOutputSchema = z.object({
  should_reply: z.boolean(),
  group_reply: z.string().nullable().default(null),
  internal_notes: z.string().default(''),
  requires_approval: z.boolean().default(false),
  approval_reason: z.string().nullable().default(null),
  skill_used: z.string().nullable().default(null),
  confidence: z.number().min(0).max(1).default(0.8),
  warnings: z.array(z.string()).default([]),
  extracted_document: ExtractedDocumentSchema.nullable().default(null),
  planned_actions: z.array(PlannedActionSchema).default([]),
  /** Files the agent made for the Owner/group (paths inside the workspace, e.g. work/invoice-001.pdf). */
  files: z.array(z.string()).optional(),
  /** Things the agent wants to check on later. */
  follow_ups: z.array(z.object({ at: z.string(), about: z.string(), group: z.string().nullable().optional() })).optional(),
  cancel_follow_ups: z.array(z.number()).optional(),
  /** Owner chat only: messages the Owner asked to post in a group (drafted for one-tap OK). */
  group_messages: z.array(z.object({ group: z.string(), message: z.string(), send_now: z.boolean().optional() })).optional(),
});

export type AgentOutput = z.infer<typeof AgentOutputSchema>;

export interface AppConfig {
  targetGroupJid: string;
  webHost: string;
  webPort: number;
  webAuthToken: string;
  ackDelayMs: number;
  ackMessage: string;
  sendTypingIndicator: boolean;
  defaultCurrency: string;
  maxAttachmentMb: number;
  whisperBin: string;
  whisperModel: string;
  ffmpegBin: string;
  claudeBin: string;
  claudeModel: string;
  codexBin: string;
  claudeTimeoutMs: number;
  dataDir: string;
  agentWorkspaceDir: string;
}

export interface LinuxDistroInfo {
  platform: NodeJS.Platform;
  id: string;
  name: string;
  family: 'arch' | 'debian' | 'fedora' | 'other';
  packageManager: 'pacman' | 'apt' | 'dnf' | 'unknown';
}

export type ToolStatus = 'ready' | 'needs_auth' | 'not_installed' | 'error';

export interface ToolCheckResult {
  name: string;
  status: ToolStatus;
  binaryPath: string | null;
  version: string | null;
  detail: string;
  installHint: string | null;
  authHint: string | null;
}

export interface PreflightReport {
  checkedAt: string;
  distro: LinuxDistroInfo;
  nodeVersion: string;
  nodeSupported: boolean;
  claude: ToolCheckResult;
  /** Optional second brain. */
  codex?: ToolCheckResult;
  ffmpeg: ToolCheckResult;
  whisper: ToolCheckResult;
  allCoreReady: boolean;
  voiceReady: boolean;
}

export interface GroupMessageRecord {
  id: number;
  waMessageId: string;
  groupJid: string;
  senderJid: string;
  senderName: string;
  role: MessageRole;
  mediaType: MediaType;
  body: string;
  transcript: string | null;
  attachmentPath: string | null;
  attachmentMime: string | null;
  attachmentHash: string | null;
  quotedWaMessageId: string | null;
  timestampMs: number;
  createdAt: string;
}

export interface DocumentRecord {
  id: number;
  messageId: number | null;
  waMessageId: string | null;
  groupJid: string;
  senderName: string;
  attachmentPath: string | null;
  attachmentHash: string | null;
  status: DocumentStatus;
  documentType: string;
  vendorName: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  dueDate: string | null;
  currency: string;
  subtotal: number | null;
  taxAmount: number | null;
  taxId: string | null;
  totalAmount: number | null;
  paymentStatus: string;
  category: string;
  summary: string;
  lineItemsJson: string;
  confidence: number;
  warningsJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskRecord {
  id: number;
  messageId: number;
  waMessageId: string;
  groupJid: string;
  status: TaskStatus;
  skillUsed: string | null;
  ackSent: boolean;
  finalReplySent: boolean;
  groupReply: string | null;
  internalNotes: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  /** The conversation it belongs to: tasks in one lane run one at a time, in order. */
  lane: string | null;
  /** How to run it again after a restart (null for tasks from before this was recorded). */
  job: TaskJob | null;
  /** Don't start before this time (rapid-fire messages are bundled until then). */
  notBeforeMs: number | null;
  attempts: number;
  /** Bond couldn't answer it (kept failing, or it came in while Bond was offline too long). */
  needsOwner: boolean;
}

export type TaskJobKind = 'member' | 'summon' | 'followup' | 'owner_cmd' | 'sched';

export interface TaskJob {
  /** A member's `#bond …` look-up in an internal group: read-only tools, small jobs only. */
  lookup?: boolean;
  kind: TaskJobKind;
  /** The message(s) it answers, oldest first; bundled messages are answered together. */
  messageIds: number[];
  directlyAddressed?: boolean;
  ownerInstruction?: string;
  sendDirect?: boolean;
  forceApproval?: boolean;
  ownerPreview?: boolean;
  /** Arrived while the agent was answering this earlier task in the same chat. */
  afterTaskId?: number;
}

export interface ApprovalRecord {
  id: number;
  taskId: number;
  messageId: number;
  documentId: number | null;
  groupJid: string;
  waMessageId: string;
  senderName: string;
  status: ApprovalStatus;
  reasonsJson: string;
  draftReply: string;
  finalReply: string | null;
  plannedActionsJson: string;
  extractedDocJson: string | null;
  ownerRepliedInGroup: boolean;
  ownerNote: string | null;
  createdAt: string;
  resolvedAt: string | null;
}



export interface ActivityLogRecord {
  id: number;
  level: LogLevel;
  category: string;
  message: string;
  metaJson: string | null;
  createdAt: string;
}

export interface HistorySearchHit {
  source: 'message' | 'document';
  id: number;
  timestamp: string;
  sender: string;
  role?: MessageRole;
  groupJid?: string;
  snippet: string;
  attachmentPath?: string | null;
}
