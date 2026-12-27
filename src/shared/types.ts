export type MediaType = 'image' | 'video' | 'audio' | 'sticker' | 'file';
export type SpecialIconType = 'like';
export type IgnoreMatchType = 'sender_key' | 'display_name';
export type UnsendAction = 'RESENT' | 'IGNORED' | 'FAILED';
export type RuntimeStatus = 'STOPPED' | 'LOGIN_OPEN' | 'MONITORING' | 'PAUSED' | 'AUTH_REQUIRED';
export type StorageMode = 'turso' | 'local';
export type EventCreatedSource = 'dashboard' | 'chat';
export type EventTargetScope = 'all_monitored' | 'specific';
export type EventRecurrence = 'once' | 'daily' | 'weekly' | 'monthly';
export type EventStatus = 'scheduled' | 'running' | 'completed' | 'paused' | 'failed';
export type EventDeliveryKind = 'main' | 'reminder' | 'manual';
export type EventDeliveryStatus = 'SENT' | 'FAILED' | 'SKIPPED_MISSED';
export type GeminiApiKeySource = 'db' | 'env' | 'none';

export interface AppSettings {
  listeningEnabled: boolean;
  resendTemplate: string;
  cacheTtlHours: number;
  maxCacheSizeMb: number;
  botName: string | null;
  botSenderKey: string | null;
  adminPassword: string;
  runOnStartup: boolean;
  port: number;
  eventCommandsEnabled: boolean;
  eventTemplate: string;
  eventInterGroupDelayMs: number;
  translateModel: string;
  translateContextCount: number;
  translateTemplate: string;
}

export interface AppLogger {
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

export interface GroupRecord {
  threadId: string;
  threadUrl: string;
  name: string;
  avatarUrl: string | null;
  isMonitored: boolean;
  isGroup?: boolean;
  antiUnsendEnabled?: boolean;
  botCommandsEnabled?: boolean;
  autoTranslateEnabled?: boolean;
  updatedAt: number;
}

export interface IgnoredUserRule {
  id: number;
  scopeThreadId: string | null;
  matchType: IgnoreMatchType;
  matchValue: string;
  resolvedSenderKey?: string | null;
  note: string;
  createdAt: number;
}

export interface CachedAttachment {
  id: number;
  localMsgId: string;
  mediaType: MediaType;
  filePath: string;
  fileSize: number;
  originalName: string;
}

export interface CachedMessage {
  localMsgId: string;
  threadId: string;
  senderName: string;
  senderKey: string | null;
  isSelf: boolean;
  textContent: string;
  specialIcon?: SpecialIconType | null;
  stickerId?: string | null;
  stickerUri?: string | null;
  hasOversizedMedia: boolean;
  failedMediaCount?: number;
  unsendHandled: boolean;
  createdAt: number;
}

export interface UnsendLogEntry {
  id: number;
  threadId: string;
  groupName: string;
  senderName: string;
  textContent: string;
  mediaCount: number;
  actionTaken: UnsendAction;
  errorMessage: string | null;
  detectedAt: number;
}

export interface RecentSender {
  threadId: string;
  groupName: string;
  senderName: string;
  senderKey: string | null;
  lastSeenAt: number;
}

export interface EventAttachment {
  filePath: string;
  originalName: string;
  fileSize: number;
}

export interface ScheduledEvent {
  id: number;
  title: string;
  content: string;
  creatorName: string;
  creatorKey: string | null;
  createdSource: EventCreatedSource;
  originThreadId: string | null;
  targetScope: EventTargetScope;
  targetThreadIds: string[];
  recurrence: EventRecurrence;
  eventAt: number;
  nextRunAt: number | null;
  remindBeforeMinutes: number | null;
  lastReminderForRunAt: number | null;
  attachments: EventAttachment[];
  enabled: boolean;
  status: EventStatus;
  lastRunAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EventDeliveryLog {
  id: number;
  eventId: number;
  occurrenceKey: string;
  kind: EventDeliveryKind;
  threadId: string;
  groupName: string;
  status: EventDeliveryStatus;
  errorMessage: string | null;
  deliveredAt: number;
}

export interface DbRowCounts {
  cachedMessages: number;
  unsendLogs: number;
  eventDeliveries: number;
}

export interface QuickCookieInput {
  cUser: string;
  xs: string;
  datr?: string;
  sb?: string;
  fr?: string;
}

export type WsServerEvent =
  | {
      type: 'state_updated';
      status: RuntimeStatus;
      tabStatuses: Record<string, 'listening' | 'loading' | 'error' | 'off'>;
      lastError?: string | null;
      lastErrorAt?: number | null;
    }
  | { type: 'unsend_logged'; entry: UnsendLogEntry }
  | { type: 'groups_updated'; groups: GroupRecord[] }
  | { type: 'events_updated'; events: ScheduledEvent[] }
  | { type: 'event_delivery_logged'; entry: EventDeliveryLog };
