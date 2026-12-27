import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createClient, type Client, type InStatement, type InValue, type Row } from '@libsql/client';
import {
  normalizeFcaCookieEntry,
  type BrowserProfile,
  type FcaCookieEntry,
  type PersistedSessionBundle
} from '../messenger/mqtt-types.js';
import {
  decryptSecret,
  encryptSecret,
  hashAdminPassword,
  isEncryptedEnvelope,
  isHashedAdminPassword,
  verifyAdminPassword as verifyStoredAdminPassword
} from '../security/secret-crypto.js';
import type {
  AppSettings,
  CachedAttachment,
  CachedMessage,
  DbRowCounts,
  EventAttachment,
  EventCreatedSource,
  EventDeliveryKind,
  EventDeliveryLog,
  EventDeliveryStatus,
  EventRecurrence,
  EventStatus,
  EventTargetScope,
  GroupRecord,
  IgnoredUserRule,
  IgnoreMatchType,
  MediaType,
  RecentSender,
  ScheduledEvent,
  SpecialIconType,
  StorageMode,
  UnsendAction,
  UnsendLogEntry
} from '../shared/types.js';

export interface CreateScheduledEventInput {
  title: string;
  content: string;
  creatorName: string;
  creatorKey?: string | null;
  createdSource: EventCreatedSource;
  originThreadId?: string | null;
  targetScope: EventTargetScope;
  targetThreadIds?: string[];
  recurrence: EventRecurrence;
  eventAt: number;
  nextRunAt?: number | null;
  remindBeforeMinutes?: number | null;
  lastReminderForRunAt?: number | null;
  attachments?: EventAttachment[];
  enabled?: boolean;
  status?: EventStatus;
  lastRunAt?: number | null;
  lastError?: string | null;
}

export type UpdateScheduledEventPatch = Partial<Omit<ScheduledEvent, 'id' | 'createdAt' | 'updatedAt'>>;

const FB_APPSTATE_KEY = '__fbAppStateJson';
const GEMINI_API_KEY_SETTINGS_KEY = '__geminiApiKey';
const DELETE_BATCH_SIZE = 200;
const ENCRYPTION_KEY_BYTE_LENGTH = 32;
const MISSING_KEY_DECRYPT_ERROR = 'Dữ liệu phiên đã được mã hoá nhưng thiếu khoá giải mã.';

const DEFAULT_SETTINGS: AppSettings = {
  listeningEnabled: true,
  resendTemplate: '[{{sender}}] vừa thu hồi: {{content}}',
  cacheTtlHours: 24,
  maxCacheSizeMb: 80,
  botName: null,
  botSenderKey: null,
  adminPassword: '',
  runOnStartup: false,
  port: 3789,
  eventCommandsEnabled: true,
  eventTemplate: '📢 [THÔNG BÁO SỰ KIỆN]\n👤 Người tạo: {{creator}}\n🕒 Thời gian: {{time}}\n📌 {{content}}',
  eventInterGroupDelayMs: 2500,
  translateModel: 'gemini-3.5-flash-lite',
  translateContextCount: 10,
  translateTemplate: '{{translation}}'
};

interface ResolvedDatabaseTarget {
  url: string;
  authToken?: string;
  storageMode: StorageMode;
  isInMemory: boolean;
}

function resolveDatabaseTarget(target: string | { url: string; authToken?: string }): ResolvedDatabaseTarget {
  const rawUrl = typeof target === 'string' ? target : target.url;
  const authToken = typeof target === 'string' ? undefined : target.authToken;

  if (rawUrl === ':memory:' || /^file::memory:(?:\?.*)?$/i.test(rawUrl)) {
    return {
      url: rawUrl,
      storageMode: 'local',
      isInMemory: true
    };
  }

  if (/^(?:libsql|https?|wss?):/i.test(rawUrl)) {
    return {
      url: rawUrl,
      authToken,
      storageMode: 'turso',
      isInMemory: false
    };
  }

  if (/^file:/i.test(rawUrl)) {
    try {
      const localPath = fileURLToPath(rawUrl);
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
    } catch {
      // Relative or non-standard file: URI; let libSQL resolve it directly
    }
    return {
      url: rawUrl,
      storageMode: 'local',
      isInMemory: false
    };
  }

  const resolvedPath = path.resolve(rawUrl);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  return {
    url: pathToFileURL(resolvedPath).href,
    storageMode: 'local',
    isInMemory: false
  };
}

function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return Buffer.from(value);
  }
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return Buffer.from(String(value ?? ''), 'utf8');
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function isValidBrowserProfile(raw: unknown): raw is BrowserProfile {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return false;
  }
  const candidate = raw as Record<string, unknown>;
  return (
    typeof candidate.userAgent === 'string' &&
    candidate.userAgent.trim().length > 0 &&
    typeof candidate.secChUa === 'string' &&
    typeof candidate.secChUaFullVersionList === 'string' &&
    typeof candidate.secChUaPlatform === 'string' &&
    typeof candidate.secChUaPlatformVersion === 'string' &&
    typeof candidate.capturedAt === 'number' &&
    Number.isFinite(candidate.capturedAt)
  );
}

function parseAppStatePayload(plaintext: string): {
  fbAppStateJson: string;
  browserProfile: BrowserProfile | null;
} {
  try {
    const parsed: unknown = JSON.parse(plaintext);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as Record<string, unknown>).cookies)
    ) {
      const obj = parsed as Record<string, unknown>;
      return {
        fbAppStateJson: JSON.stringify(obj.cookies),
        browserProfile: isValidBrowserProfile(obj.browserProfile)
          ? { ...obj.browserProfile }
          : null
      };
    }
    if (Array.isArray(parsed)) {
      return {
        fbAppStateJson: JSON.stringify(parsed),
        browserProfile: null
      };
    }
  } catch {
    // Non-JSON payload; keep plaintext as-is
  }
  return {
    fbAppStateJson: plaintext,
    browserProfile: null
  };
}

export class AppDatabase {
  private readonly client: Client;
  private readonly storageMode: StorageMode;
  private readonly isInMemory: boolean;
  private readonly encryptionKey: Buffer | null;

  private settingsCache: AppSettings = { ...DEFAULT_SETTINGS };
  private fbAppStateJsonCache = '';
  private geminiApiKeyCache = '';
  private browserProfileCache: BrowserProfile | null = null;
  private appStateDecryptError: string | null = null;
  private groupsCache = new Map<string, GroupRecord>();
  private ignoredUsersCache: IgnoredUserRule[] = [];
  private nextEventWakeAtMs: number | null = null;

  private constructor(
    client: Client,
    storageMode: StorageMode,
    isInMemory: boolean,
    encryptionKey: Buffer | null
  ) {
    this.client = client;
    this.storageMode = storageMode;
    this.isInMemory = isInMemory;
    this.encryptionKey = encryptionKey;
  }

  static async open(
    target: string | { url: string; authToken?: string },
    options?: { encryptionKey?: Buffer }
  ): Promise<AppDatabase> {
    const encryptionKey = options?.encryptionKey ?? null;
    if (
      encryptionKey !== null &&
      (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== ENCRYPTION_KEY_BYTE_LENGTH)
    ) {
      throw new Error('Khoá mã hoá phải có độ dài đúng 32 byte.');
    }

    const resolved = resolveDatabaseTarget(target);
    const client = createClient(
      resolved.storageMode === 'turso'
        ? { url: resolved.url, authToken: resolved.authToken }
        : { url: resolved.url, concurrency: 1, timeout: 5000 }
    );

    const db = new AppDatabase(client, resolved.storageMode, resolved.isInMemory, encryptionKey);
    try {
      await db.initSchema();
      await db.hydrateCaches();
      return db;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  private async initSchema(): Promise<void> {
    if (this.storageMode === 'local' && !this.isInMemory) {
      await this.client.execute('PRAGMA journal_mode = WAL');
    }
    await this.client.execute('PRAGMA foreign_keys = ON');

    await this.client.executeMultiple(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS groups (
        thread_id TEXT PRIMARY KEY,
        thread_url TEXT NOT NULL,
        name TEXT NOT NULL,
        avatar_url TEXT,
        is_monitored INTEGER NOT NULL DEFAULT 0,
        is_group INTEGER NOT NULL DEFAULT 1,
        anti_unsend_enabled INTEGER NOT NULL DEFAULT 1,
        bot_commands_enabled INTEGER NOT NULL DEFAULT 1,
        auto_translate_enabled INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ignored_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_thread_id TEXT NULL,
        match_type TEXT NOT NULL,
        match_value TEXT NOT NULL,
        resolved_sender_key TEXT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cached_messages (
        local_msg_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        sender_key TEXT,
        is_self INTEGER NOT NULL DEFAULT 0,
        text_content TEXT NOT NULL DEFAULT '',
        special_icon TEXT NULL,
        sticker_id TEXT NULL,
        sticker_uri TEXT NULL,
        has_oversized_media INTEGER NOT NULL DEFAULT 0,
        failed_media_count INTEGER NOT NULL DEFAULT 0,
        unsend_handled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cached_messages_created_at ON cached_messages(created_at);
      CREATE INDEX IF NOT EXISTS idx_cached_messages_thread_id ON cached_messages(thread_id);

      CREATE TABLE IF NOT EXISTS cached_attachments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        local_msg_id TEXT NOT NULL REFERENCES cached_messages(local_msg_id) ON DELETE CASCADE,
        media_type TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        original_name TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cached_attachments_msg ON cached_attachments(local_msg_id);

      CREATE TABLE IF NOT EXISTS unsend_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        group_name TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        text_content TEXT NOT NULL,
        media_count INTEGER NOT NULL DEFAULT 0,
        action_taken TEXT NOT NULL,
        error_message TEXT,
        detected_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_unsend_logs_detected_at ON unsend_logs(detected_at DESC);

      CREATE TABLE IF NOT EXISTS scheduled_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        creator_name TEXT NOT NULL,
        creator_key TEXT NULL,
        created_source TEXT NOT NULL,
        origin_thread_id TEXT NULL,
        target_scope TEXT NOT NULL,
        target_thread_ids_json TEXT NOT NULL DEFAULT '[]',
        recurrence TEXT NOT NULL,
        event_at INTEGER NOT NULL,
        next_run_at INTEGER NULL,
        remind_before_minutes INTEGER NULL,
        last_reminder_for_run_at INTEGER NULL,
        attachment_paths_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        last_run_at INTEGER NULL,
        last_error TEXT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_scheduled_events_next_run ON scheduled_events(enabled, next_run_at);

      CREATE TABLE IF NOT EXISTS event_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id INTEGER NOT NULL REFERENCES scheduled_events(id) ON DELETE CASCADE,
        occurrence_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        group_name TEXT NOT NULL,
        status TEXT NOT NULL,
        error_message TEXT NULL,
        delivered_at INTEGER NOT NULL,
        UNIQUE(event_id, occurrence_key, thread_id)
      );

      CREATE INDEX IF NOT EXISTS idx_event_deliveries_time ON event_deliveries(delivered_at DESC);

      CREATE TABLE IF NOT EXISTS event_attachment_blobs (
        event_id INTEGER NOT NULL REFERENCES scheduled_events(id) ON DELETE CASCADE,
        file_name TEXT NOT NULL,
        data BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (event_id, file_name)
      );
    `);

    await this.ensureColumns('ignored_users', [
      { name: 'resolved_sender_key', sql: 'ALTER TABLE ignored_users ADD COLUMN resolved_sender_key TEXT NULL' }
    ]);
    await this.ensureColumns('groups', [
      { name: 'is_group', sql: 'ALTER TABLE groups ADD COLUMN is_group INTEGER NOT NULL DEFAULT 1' },
      { name: 'anti_unsend_enabled', sql: 'ALTER TABLE groups ADD COLUMN anti_unsend_enabled INTEGER NOT NULL DEFAULT 1' },
      { name: 'bot_commands_enabled', sql: 'ALTER TABLE groups ADD COLUMN bot_commands_enabled INTEGER NOT NULL DEFAULT 1' },
      { name: 'auto_translate_enabled', sql: 'ALTER TABLE groups ADD COLUMN auto_translate_enabled INTEGER NOT NULL DEFAULT 0' }
    ]);
    await this.ensureColumns('cached_messages', [
      { name: 'special_icon', sql: 'ALTER TABLE cached_messages ADD COLUMN special_icon TEXT NULL' },
      { name: 'sticker_id', sql: 'ALTER TABLE cached_messages ADD COLUMN sticker_id TEXT NULL' },
      { name: 'sticker_uri', sql: 'ALTER TABLE cached_messages ADD COLUMN sticker_uri TEXT NULL' },
      { name: 'failed_media_count', sql: 'ALTER TABLE cached_messages ADD COLUMN failed_media_count INTEGER NOT NULL DEFAULT 0' }
    ]);
  }

  private async ensureColumns(table: string, columns: Array<{ name: string; sql: string }>): Promise<void> {
    const rs = await this.client.execute(`PRAGMA table_info(${table})`);
    const existing = new Set(rs.rows.map((row) => String(row.name)));
    for (const col of columns) {
      if (!existing.has(col.name)) {
        await this.client.execute(col.sql);
      }
    }
  }

  private async hydrateCaches(): Promise<void> {
    const [settingsRs, groupsRs, ignoredRs] = await this.client.batch(
      [
        'SELECT key, value FROM settings',
        'SELECT * FROM groups',
        'SELECT * FROM ignored_users ORDER BY created_at DESC, id DESC'
      ],
      'read'
    );

    const mergedSettings: AppSettings = { ...DEFAULT_SETTINGS };
    const record = mergedSettings as unknown as Record<string, unknown>;
    let rawAppState = '';
    let rawGeminiApiKey = '';
    for (const row of settingsRs.rows) {
      const key = String(row.key);
      const val = String(row.value);
      if (key === FB_APPSTATE_KEY) {
        rawAppState = val;
      } else if (key === GEMINI_API_KEY_SETTINGS_KEY) {
        rawGeminiApiKey = val;
      } else if (Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) {
        try {
          record[key] = JSON.parse(val);
        } catch {
          // keep default if malformed
        }
      }
    }

    const migrationStmts: InStatement[] = [];
    let nextFbAppStateJson = '';
    let nextBrowserProfile: BrowserProfile | null = null;
    let nextDecryptError: string | null = null;

    if (rawAppState.trim().length > 0) {
      if (this.encryptionKey) {
        try {
          const { plaintext, wasLegacyPlaintext } = decryptSecret(rawAppState, this.encryptionKey);
          const parsed = parseAppStatePayload(plaintext);
          nextFbAppStateJson = parsed.fbAppStateJson;
          nextBrowserProfile = parsed.browserProfile;
          if (wasLegacyPlaintext) {
            migrationStmts.push({
              sql: `INSERT INTO settings (key, value) VALUES (?, ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
              args: [FB_APPSTATE_KEY, encryptSecret(plaintext, this.encryptionKey)]
            });
          }
        } catch (err) {
          nextFbAppStateJson = '';
          nextBrowserProfile = null;
          nextDecryptError = err instanceof Error ? err.message : String(err);
        }
      } else if (isEncryptedEnvelope(rawAppState)) {
        nextFbAppStateJson = '';
        nextBrowserProfile = null;
        nextDecryptError = MISSING_KEY_DECRYPT_ERROR;
      } else {
        const parsed = parseAppStatePayload(rawAppState);
        nextFbAppStateJson = parsed.fbAppStateJson;
        nextBrowserProfile = parsed.browserProfile;
      }
    }

    if (
      typeof mergedSettings.adminPassword === 'string' &&
      mergedSettings.adminPassword.trim().length > 0 &&
      !isHashedAdminPassword(mergedSettings.adminPassword)
    ) {
      const hashedPassword = hashAdminPassword(mergedSettings.adminPassword);
      mergedSettings.adminPassword = hashedPassword;
      migrationStmts.push({
        sql: `INSERT INTO settings (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        args: ['adminPassword', JSON.stringify(hashedPassword)]
      });
    }

    let nextGeminiApiKey = '';
    if (rawGeminiApiKey.trim().length > 0) {
      if (this.encryptionKey) {
        try {
          const { plaintext, wasLegacyPlaintext } = decryptSecret(rawGeminiApiKey, this.encryptionKey);
          nextGeminiApiKey = plaintext.trim();
          if (wasLegacyPlaintext && nextGeminiApiKey) {
            migrationStmts.push({
              sql: `INSERT INTO settings (key, value) VALUES (?, ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
              args: [GEMINI_API_KEY_SETTINGS_KEY, encryptSecret(nextGeminiApiKey, this.encryptionKey)]
            });
          }
        } catch {
          nextGeminiApiKey = '';
        }
      } else if (!isEncryptedEnvelope(rawGeminiApiKey)) {
        nextGeminiApiKey = rawGeminiApiKey.trim();
      }
    }

    if (migrationStmts.length > 0) {
      await this.client.batch(migrationStmts, 'write');
    }

    this.settingsCache = mergedSettings;
    this.fbAppStateJsonCache = nextFbAppStateJson;
    this.geminiApiKeyCache = nextGeminiApiKey;
    this.browserProfileCache = nextBrowserProfile;
    this.appStateDecryptError = nextDecryptError;

    this.groupsCache.clear();
    for (const row of groupsRs.rows) {
      const mapped = this.mapGroupRow(row);
      this.groupsCache.set(mapped.threadId, mapped);
    }

    this.ignoredUsersCache = ignoredRs.rows.map((r) => this.mapIgnoredUserRow(r));
    await this.refreshNextEventWakeAtMs();
  }

  private async refreshNextEventWakeAtMs(): Promise<void> {
    const rs = await this.client.execute(
      `SELECT next_run_at, remind_before_minutes, last_reminder_for_run_at
       FROM scheduled_events
       WHERE enabled = 1 AND next_run_at IS NOT NULL`
    );

    let earliest: number | null = null;
    for (const row of rs.rows) {
      const nextRunAt = Number(row.next_run_at);
      if (earliest === null || nextRunAt < earliest) {
        earliest = nextRunAt;
      }
      const remindMinutes = row.remind_before_minutes != null ? Number(row.remind_before_minutes) : 0;
      const lastReminder = row.last_reminder_for_run_at != null ? Number(row.last_reminder_for_run_at) : null;
      if (remindMinutes > 0 && lastReminder !== nextRunAt) {
        const remindAt = nextRunAt - remindMinutes * 60_000;
        if (earliest === null || remindAt < earliest) {
          earliest = remindAt;
        }
      }
    }
    this.nextEventWakeAtMs = earliest;
  }

  // --- Synchronous RAM-cached getters ---

  getStorageMode(): StorageMode {
    return this.storageMode;
  }

  getSettings(): AppSettings {
    return { ...this.settingsCache };
  }

  getFbAppStateJson(): string {
    return this.fbAppStateJsonCache;
  }

  getGeminiApiKey(): string {
    return this.geminiApiKeyCache;
  }

  hasGeminiApiKey(): boolean {
    return this.geminiApiKeyCache.trim().length > 0;
  }

  async updateGeminiApiKey(apiKey: string): Promise<void> {
    const trimmed = apiKey.trim();
    const valueToStore =
      trimmed.length === 0
        ? ''
        : this.encryptionKey
          ? encryptSecret(trimmed, this.encryptionKey)
          : trimmed;

    await this.client.execute({
      sql: `INSERT INTO settings (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      args: [GEMINI_API_KEY_SETTINGS_KEY, valueToStore]
    });
    this.geminiApiKeyCache = trimmed;
  }

  getBrowserProfile(): BrowserProfile | null {
    return this.browserProfileCache ? { ...this.browserProfileCache } : null;
  }

  getAppStateDecryptError(): string | null {
    return this.appStateDecryptError;
  }

  verifyAdminPassword(candidate: string): boolean {
    return verifyStoredAdminPassword(candidate, this.settingsCache.adminPassword);
  }

  listGroups(): GroupRecord[] {
    const items = Array.from(this.groupsCache.values(), (g) => ({ ...g }));
    items.sort((a, b) => {
      if (a.isMonitored !== b.isMonitored) return a.isMonitored ? -1 : 1;
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      return 0;
    });
    return items;
  }

  getGroup(threadId: string): GroupRecord | null {
    const g = this.groupsCache.get(threadId);
    return g ? { ...g } : null;
  }

  listIgnoredUsers(): IgnoredUserRule[] {
    return this.ignoredUsersCache.map((r) => ({ ...r }));
  }

  getNextEventWakeAtMs(): number | null {
    return this.nextEventWakeAtMs;
  }

  // --- Settings & Private AppState ---

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    const stmts: InStatement[] = [];
    const nextCache: AppSettings = { ...this.settingsCache };
    const nextRecord = nextCache as unknown as Record<string, unknown>;

    for (const [key, val] of Object.entries(patch)) {
      if (val !== undefined && Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) {
        let valueToPersist: unknown = val;
        if (key === 'adminPassword' && typeof val === 'string') {
          if (val.trim().length === 0) {
            valueToPersist = '';
          } else if (!isHashedAdminPassword(val)) {
            valueToPersist = hashAdminPassword(val);
          }
        }
        stmts.push({
          sql: `INSERT INTO settings (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          args: [key, JSON.stringify(valueToPersist)]
        });
        nextRecord[key] = valueToPersist;
      }
    }

    if (stmts.length > 0) {
      await this.client.batch(stmts, 'write');
      this.settingsCache = nextCache;
    }
    return this.getSettings();
  }

  async setSessionBundle(
    bundle: { cookies: FcaCookieEntry[]; browserProfile?: BrowserProfile } | null
  ): Promise<void> {
    if (!bundle || bundle.cookies.length === 0) {
      await this.client.execute({
        sql: `INSERT INTO settings (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        args: [FB_APPSTATE_KEY, '']
      });
      this.fbAppStateJsonCache = '';
      this.browserProfileCache = null;
      this.appStateDecryptError = null;
      return;
    }

    const browserProfile = bundle.browserProfile ? { ...bundle.browserProfile } : null;
    const payload: PersistedSessionBundle = browserProfile
      ? { cookies: bundle.cookies, browserProfile }
      : { cookies: bundle.cookies };
    const serialized = JSON.stringify(payload);
    const valueToStore = this.encryptionKey
      ? encryptSecret(serialized, this.encryptionKey)
      : serialized;

    await this.client.execute({
      sql: `INSERT INTO settings (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      args: [FB_APPSTATE_KEY, valueToStore]
    });
    this.fbAppStateJsonCache = JSON.stringify(bundle.cookies);
    this.browserProfileCache = browserProfile;
    this.appStateDecryptError = null;
  }

  async setFbAppStateJson(raw: string): Promise<void> {
    if (raw.trim() === '') {
      await this.setSessionBundle(null);
      return;
    }

    let serializedToStore = raw;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((item) => normalizeFcaCookieEntry(item) !== null)) {
        const payload: PersistedSessionBundle = this.browserProfileCache
          ? {
              cookies: parsed as FcaCookieEntry[],
              browserProfile: { ...this.browserProfileCache }
            }
          : { cookies: parsed as FcaCookieEntry[] };
        serializedToStore = JSON.stringify(payload);
      }
    } catch {
      // Non-JSON payload; persist raw string as-is (encrypted if encryptionKey is set)
    }

    const valueToStore = this.encryptionKey
      ? encryptSecret(serializedToStore, this.encryptionKey)
      : serializedToStore;

    await this.client.execute({
      sql: `INSERT INTO settings (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      args: [FB_APPSTATE_KEY, valueToStore]
    });
    this.fbAppStateJsonCache = raw;
    this.appStateDecryptError = null;
  }

  // --- Groups ---

  async upsertGroups(
    groups: Array<Pick<GroupRecord, 'threadId' | 'threadUrl' | 'name' | 'avatarUrl' | 'isGroup'>>
  ): Promise<GroupRecord[]> {
    if (groups.length === 0) {
      return this.listGroups();
    }

    const now = Date.now();
    const stmts: InStatement[] = groups.map((g) => ({
      sql: `INSERT INTO groups (thread_id, thread_url, name, avatar_url, is_monitored, is_group, updated_at)
            VALUES (?, ?, ?, ?, 0, ?, ?)
            ON CONFLICT(thread_id) DO UPDATE SET
              thread_url = excluded.thread_url,
              name = excluded.name,
              avatar_url = COALESCE(excluded.avatar_url, groups.avatar_url),
              is_group = CASE WHEN ? = 1 THEN excluded.is_group ELSE groups.is_group END,
              updated_at = excluded.updated_at`,
      args: [
        g.threadId,
        g.threadUrl,
        g.name,
        g.avatarUrl,
        g.isGroup === false ? 0 : 1,
        now,
        typeof g.isGroup === 'boolean' ? 1 : 0
      ]
    }));

    await this.client.batch(stmts, 'write');

    for (const g of groups) {
      const existing = this.groupsCache.get(g.threadId);
      if (existing) {
        this.groupsCache.set(g.threadId, {
          ...existing,
          threadUrl: g.threadUrl,
          name: g.name,
          avatarUrl: g.avatarUrl ?? existing.avatarUrl,
          isGroup: typeof g.isGroup === 'boolean' ? g.isGroup : (existing.isGroup ?? true),
          updatedAt: now
        });
      } else {
        this.groupsCache.set(g.threadId, {
          threadId: g.threadId,
          threadUrl: g.threadUrl,
          name: g.name,
          avatarUrl: g.avatarUrl,
          isMonitored: false,
          isGroup: g.isGroup === false ? false : true,
          antiUnsendEnabled: true,
          botCommandsEnabled: true,
          autoTranslateEnabled: false,
          updatedAt: now
        });
      }
    }

    return this.listGroups();
  }

  async setGroupMonitored(threadId: string, isMonitored: boolean): Promise<GroupRecord | null> {
    return this.updateGroupSettings(threadId, { isMonitored });
  }

  async updateGroupSettings(
    threadId: string,
    patch: {
      isMonitored?: boolean;
      antiUnsendEnabled?: boolean;
      botCommandsEnabled?: boolean;
      autoTranslateEnabled?: boolean;
    }
  ): Promise<GroupRecord | null> {
    const existing = this.groupsCache.get(threadId);
    if (!existing) return null;

    const now = Date.now();
    const next: GroupRecord = {
      ...existing,
      isMonitored: typeof patch.isMonitored === 'boolean' ? patch.isMonitored : existing.isMonitored,
      antiUnsendEnabled:
        typeof patch.antiUnsendEnabled === 'boolean'
          ? patch.antiUnsendEnabled
          : (existing.antiUnsendEnabled ?? true),
      botCommandsEnabled:
        typeof patch.botCommandsEnabled === 'boolean'
          ? patch.botCommandsEnabled
          : (existing.botCommandsEnabled ?? true),
      autoTranslateEnabled:
        typeof patch.autoTranslateEnabled === 'boolean'
          ? patch.autoTranslateEnabled
          : (existing.autoTranslateEnabled ?? false),
      updatedAt: now
    };

    await this.client.execute({
      sql: `UPDATE groups
            SET is_monitored = ?, anti_unsend_enabled = ?, bot_commands_enabled = ?, auto_translate_enabled = ?, updated_at = ?
            WHERE thread_id = ?`,
      args: [
        next.isMonitored ? 1 : 0,
        next.antiUnsendEnabled ? 1 : 0,
        next.botCommandsEnabled ? 1 : 0,
        next.autoTranslateEnabled ? 1 : 0,
        now,
        threadId
      ]
    });

    this.groupsCache.set(threadId, next);
    return { ...next };
  }

  async clearGroups(): Promise<number> {
    const rs = await this.client.execute('DELETE FROM groups');
    this.groupsCache.clear();
    return rs.rowsAffected;
  }

  async deleteUnmonitoredGroups(): Promise<number> {
    const rs = await this.client.execute('DELETE FROM groups WHERE is_monitored = 0');
    for (const [threadId, group] of this.groupsCache.entries()) {
      if (!group.isMonitored) {
        this.groupsCache.delete(threadId);
      }
    }
    return rs.rowsAffected;
  }

  private mapGroupRow(row: Row): GroupRecord {
    return {
      threadId: String(row.thread_id),
      threadUrl: String(row.thread_url),
      name: String(row.name),
      avatarUrl: row.avatar_url != null ? String(row.avatar_url) : null,
      isMonitored: Number(row.is_monitored) === 1,
      isGroup: row.is_group === undefined ? true : Number(row.is_group) === 1,
      antiUnsendEnabled:
        row.anti_unsend_enabled === undefined ? true : Number(row.anti_unsend_enabled) === 1,
      botCommandsEnabled:
        row.bot_commands_enabled === undefined ? true : Number(row.bot_commands_enabled) === 1,
      autoTranslateEnabled:
        row.auto_translate_enabled === undefined ? false : Number(row.auto_translate_enabled) === 1,
      updatedAt: Number(row.updated_at)
    };
  }

  // --- Ignored Users ---

  async addIgnoredUser(rule: Omit<IgnoredUserRule, 'id' | 'createdAt'>): Promise<IgnoredUserRule> {
    const createdAt = Date.now();
    const resolvedSenderKey = rule.resolvedSenderKey ?? null;
    const rs = await this.client.execute({
      sql: `INSERT INTO ignored_users (scope_thread_id, match_type, match_value, resolved_sender_key, note, created_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: [rule.scopeThreadId, rule.matchType, rule.matchValue, resolvedSenderKey, rule.note, createdAt]
    });

    const created: IgnoredUserRule = {
      id: Number(rs.lastInsertRowid),
      scopeThreadId: rule.scopeThreadId,
      matchType: rule.matchType,
      matchValue: rule.matchValue,
      resolvedSenderKey,
      note: rule.note,
      createdAt
    };

    this.ignoredUsersCache.unshift(created);
    this.ignoredUsersCache.sort((a, b) => (a.createdAt !== b.createdAt ? b.createdAt - a.createdAt : b.id - a.id));
    return { ...created };
  }

  async setIgnoredUserResolvedKey(id: number, resolvedSenderKey: string | null): Promise<boolean> {
    const rs = await this.client.execute({
      sql: 'UPDATE ignored_users SET resolved_sender_key = ? WHERE id = ?',
      args: [resolvedSenderKey, id]
    });
    if (rs.rowsAffected > 0) {
      this.ignoredUsersCache = this.ignoredUsersCache.map((r) =>
        r.id === id ? { ...r, resolvedSenderKey } : r
      );
      return true;
    }
    return false;
  }

  async removeIgnoredUser(id: number): Promise<boolean> {
    const rs = await this.client.execute({
      sql: 'DELETE FROM ignored_users WHERE id = ?',
      args: [id]
    });
    if (rs.rowsAffected > 0) {
      this.ignoredUsersCache = this.ignoredUsersCache.filter((r) => r.id !== id);
      return true;
    }
    return false;
  }

  private mapIgnoredUserRow(row: Row): IgnoredUserRule {
    return {
      id: Number(row.id),
      scopeThreadId: row.scope_thread_id != null ? String(row.scope_thread_id) : null,
      matchType: row.match_type as IgnoreMatchType,
      matchValue: String(row.match_value),
      resolvedSenderKey: row.resolved_sender_key != null ? String(row.resolved_sender_key) : null,
      note: String(row.note),
      createdAt: Number(row.created_at)
    };
  }

  // --- Cached Messages & Attachments ---

  async saveCachedMessage(
    msg: CachedMessage,
    attachments: Array<Omit<CachedAttachment, 'id'>>
  ): Promise<void> {
    const stmts: InStatement[] = [
      {
        sql: `INSERT INTO cached_messages (
                local_msg_id, thread_id, sender_name, sender_key, is_self,
                text_content, special_icon, sticker_id, sticker_uri, has_oversized_media, failed_media_count, unsend_handled, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(local_msg_id) DO UPDATE SET
                sender_key = COALESCE(excluded.sender_key, cached_messages.sender_key),
                text_content = excluded.text_content,
                special_icon = COALESCE(excluded.special_icon, cached_messages.special_icon),
                sticker_id = COALESCE(excluded.sticker_id, cached_messages.sticker_id),
                sticker_uri = COALESCE(excluded.sticker_uri, cached_messages.sticker_uri),
                has_oversized_media = excluded.has_oversized_media,
                failed_media_count = MAX(cached_messages.failed_media_count, excluded.failed_media_count)`,
        args: [
          msg.localMsgId,
          msg.threadId,
          msg.senderName,
          msg.senderKey,
          msg.isSelf ? 1 : 0,
          msg.textContent,
          msg.specialIcon ?? null,
          msg.stickerId ?? null,
          msg.stickerUri ?? null,
          msg.hasOversizedMedia ? 1 : 0,
          Math.max(0, Math.floor(msg.failedMediaCount ?? 0)),
          msg.unsendHandled ? 1 : 0,
          msg.createdAt
        ]
      },
      {
        sql: 'DELETE FROM cached_attachments WHERE local_msg_id = ?',
        args: [msg.localMsgId]
      },
      ...attachments.map((att) => ({
        sql: `INSERT INTO cached_attachments (local_msg_id, media_type, file_path, file_size, original_name)
              VALUES (?, ?, ?, ?, ?)`,
        args: [att.localMsgId, att.mediaType, att.filePath, att.fileSize, att.originalName]
      }))
    ];

    await this.client.batch(stmts, 'write');
  }

  async addCachedAttachments(
    localMsgId: string,
    attachments: Array<Omit<CachedAttachment, 'id'>>,
    hasOversizedMedia = false,
    failedMediaCount = 0
  ): Promise<void> {
    const existsRs = await this.client.execute({
      sql: 'SELECT 1 FROM cached_messages WHERE local_msg_id = ?',
      args: [localMsgId]
    });
    if (existsRs.rows.length === 0) {
      return;
    }
    const safeFailedCount = Math.max(0, Math.floor(failedMediaCount));
    if (!hasOversizedMedia && attachments.length === 0 && safeFailedCount === 0) {
      return;
    }

    const stmts: InStatement[] = [
      {
        sql: 'UPDATE cached_messages SET has_oversized_media = CASE WHEN ? = 1 THEN 1 ELSE has_oversized_media END, failed_media_count = failed_media_count + ? WHERE local_msg_id = ?',
        args: [hasOversizedMedia ? 1 : 0, safeFailedCount, localMsgId]
      },
      ...attachments.map((att) => ({
        sql: `INSERT INTO cached_attachments (local_msg_id, media_type, file_path, file_size, original_name)
              VALUES (?, ?, ?, ?, ?)`,
        args: [localMsgId, att.mediaType, att.filePath, att.fileSize, att.originalName]
      }))
    ];

    await this.client.batch(stmts, 'write');
  }

  async updateCachedMessageText(localMsgId: string, textContent: string): Promise<void> {
    await this.client.execute({
      sql: 'UPDATE cached_messages SET text_content = ? WHERE local_msg_id = ?',
      args: [textContent, localMsgId]
    });
  }

  async updateCachedMessageSpecialIcon(localMsgId: string, specialIcon: SpecialIconType): Promise<void> {
    await this.client.execute({
      sql: 'UPDATE cached_messages SET special_icon = COALESCE(special_icon, ?) WHERE local_msg_id = ?',
      args: [specialIcon, localMsgId]
    });
  }

  async updateCachedMessageNativeSticker(
    localMsgId: string,
    stickerId: string,
    stickerUri: string
  ): Promise<void> {
    await this.client.execute({
      sql: 'UPDATE cached_messages SET sticker_id = COALESCE(sticker_id, ?), sticker_uri = COALESCE(sticker_uri, ?) WHERE local_msg_id = ?',
      args: [stickerId, stickerUri, localMsgId]
    });
  }

  async getCachedMessage(
    localMsgId: string
  ): Promise<(CachedMessage & { attachments: CachedAttachment[] }) | null> {
    const [msgRs, attRs] = await this.client.batch(
      [
        { sql: 'SELECT * FROM cached_messages WHERE local_msg_id = ?', args: [localMsgId] },
        { sql: 'SELECT * FROM cached_attachments WHERE local_msg_id = ? ORDER BY id ASC', args: [localMsgId] }
      ],
      'read'
    );

    const row = msgRs.rows[0];
    if (!row) return null;

    return {
      localMsgId: String(row.local_msg_id),
      threadId: String(row.thread_id),
      senderName: String(row.sender_name),
      senderKey: row.sender_key != null ? String(row.sender_key) : null,
      isSelf: Number(row.is_self) === 1,
      textContent: String(row.text_content),
      specialIcon: row.special_icon != null ? (String(row.special_icon) as SpecialIconType) : null,
      stickerId: row.sticker_id != null ? String(row.sticker_id) : null,
      stickerUri: row.sticker_uri != null ? String(row.sticker_uri) : null,
      hasOversizedMedia: Number(row.has_oversized_media) === 1,
      failedMediaCount: Number(row.failed_media_count ?? 0),
      unsendHandled: Number(row.unsend_handled) === 1,
      createdAt: Number(row.created_at),
      attachments: attRs.rows.map((a) => ({
        id: Number(a.id),
        localMsgId: String(a.local_msg_id),
        mediaType: a.media_type as MediaType,
        filePath: String(a.file_path),
        fileSize: Number(a.file_size),
        originalName: String(a.original_name)
      }))
    };
  }

  async getRecentThreadMessages(
    threadId: string,
    limit: number,
    excludeLocalMsgId?: string
  ): Promise<Array<{ senderName: string; textContent: string; createdAt: number }>> {
    const safeLimit = Math.max(0, Math.floor(limit));
    if (safeLimit === 0) {
      return [];
    }

    const sql = excludeLocalMsgId
      ? `SELECT sender_name, text_content, created_at
         FROM cached_messages
         WHERE thread_id = ?
           AND local_msg_id != ?
           AND TRIM(text_content) != ''
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`
      : `SELECT sender_name, text_content, created_at
         FROM cached_messages
         WHERE thread_id = ?
           AND TRIM(text_content) != ''
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`;
    const args: InValue[] = excludeLocalMsgId
      ? [threadId, excludeLocalMsgId, safeLimit]
      : [threadId, safeLimit];

    const rs = await this.client.execute({ sql, args });
    return rs.rows
      .map((row) => ({
        senderName: String(row.sender_name),
        textContent: String(row.text_content),
        createdAt: Number(row.created_at)
      }))
      .reverse();
  }

  async listDistinctSenderNamesForThread(threadId: string): Promise<string[]> {
    const rs = await this.client.execute({
      sql: `SELECT DISTINCT sender_name
            FROM cached_messages
            WHERE thread_id = ?
              AND TRIM(sender_name) != ''
            ORDER BY sender_name ASC`,
      args: [threadId]
    });
    return rs.rows.map((row) => String(row.sender_name).trim()).filter(Boolean);
  }

  async getBestSenderNameForKey(threadId: string, senderKey: string): Promise<string | null> {
    const trimmedKey = senderKey.trim();
    if (!trimmedKey) {
      return null;
    }

    const rs = await this.client.execute({
      sql: `SELECT sender_name
            FROM cached_messages
            WHERE sender_key = ?
              AND is_self = 0
              AND TRIM(sender_name) != ''
              AND LOWER(TRIM(sender_name)) NOT IN ('unknown', 'facebook user', 'facebook', 'messenger')
            ORDER BY
              CASE WHEN thread_id = ? THEN 0 ELSE 1 END ASC,
              created_at DESC
            LIMIT 50`,
      args: [trimmedKey, threadId]
    });

    let best: string | null = null;
    let bestWords = 0;
    for (const r of rs.rows) {
      const name = String(r.sender_name).trim();
      if (!name) continue;
      const words = name.split(/\s+/).length;
      if (best === null || words > bestWords || (words === bestWords && name.length > best.length)) {
        best = name;
        bestWords = words;
      }
    }
    return best;
  }

  async markUnsendHandled(localMsgId: string): Promise<boolean> {
    const rs = await this.client.execute({
      sql: 'UPDATE cached_messages SET unsend_handled = 1 WHERE local_msg_id = ? AND unsend_handled = 0',
      args: [localMsgId]
    });
    return rs.rowsAffected === 1;
  }

  async listRecentSenders(limit = 50): Promise<RecentSender[]> {
    const rs = await this.client.execute({
      sql: `SELECT
              cm.thread_id AS threadId,
              COALESCE(g.name, cm.thread_id) AS groupName,
              cm.sender_name AS senderName,
              MAX(cm.sender_key) AS senderKey,
              MAX(cm.created_at) AS lastSeenAt
            FROM cached_messages cm
            LEFT JOIN groups g ON g.thread_id = cm.thread_id
            WHERE cm.is_self = 0 AND TRIM(cm.sender_name) != ''
            GROUP BY cm.thread_id, cm.sender_name
            ORDER BY lastSeenAt DESC
            LIMIT ?`,
      args: [limit]
    });

    return rs.rows.map((r) => ({
      threadId: String(r.threadId),
      groupName: String(r.groupName),
      senderName: String(r.senderName),
      senderKey: r.senderKey != null ? String(r.senderKey) : null,
      lastSeenAt: Number(r.lastSeenAt)
    }));
  }

  async listExpiredMessageIds(cutoffMs: number): Promise<string[]> {
    const rs = await this.client.execute({
      sql: 'SELECT local_msg_id FROM cached_messages WHERE created_at < ? ORDER BY created_at ASC, rowid ASC',
      args: [cutoffMs]
    });
    return rs.rows.map((r) => String(r.local_msg_id));
  }

  async listCachedMessagesOldestFirst(): Promise<
    Array<{ localMsgId: string; createdAt: number; totalBytes: number }>
  > {
    const rs = await this.client.execute(`
      SELECT
        cm.local_msg_id AS localMsgId,
        cm.created_at AS createdAt,
        COALESCE(SUM(ca.file_size), 0) AS totalBytes
      FROM cached_messages cm
      LEFT JOIN cached_attachments ca ON ca.local_msg_id = cm.local_msg_id
      GROUP BY cm.local_msg_id
      ORDER BY cm.created_at ASC, cm.rowid ASC
    `);
    return rs.rows.map((r) => ({
      localMsgId: String(r.localMsgId),
      createdAt: Number(r.createdAt),
      totalBytes: Number(r.totalBytes)
    }));
  }

  async getCacheAggregateStats(): Promise<{ totalBytes: number; messageCount: number }> {
    const [msgRs, attRs] = await this.client.batch(
      [
        'SELECT COUNT(*) AS cnt FROM cached_messages',
        'SELECT COALESCE(SUM(file_size), 0) AS bytes FROM cached_attachments'
      ],
      'read'
    );
    return {
      messageCount: Number(msgRs.rows[0]?.cnt ?? 0),
      totalBytes: Number(attRs.rows[0]?.bytes ?? 0)
    };
  }

  async deleteCachedMessages(localMsgIds: string[]): Promise<string[]> {
    const res = await this.deleteCachedMessagesDetailed(localMsgIds);
    return res.filePaths;
  }

  private async deleteCachedMessagesDetailed(
    localMsgIds: string[]
  ): Promise<{ deletedCount: number; filePaths: string[] }> {
    if (localMsgIds.length === 0) {
      return { deletedCount: 0, filePaths: [] };
    }

    const uniqueIds = Array.from(new Set(localMsgIds));
    let deletedCount = 0;
    const filePaths: string[] = [];

    for (const chunk of chunkArray(uniqueIds, DELETE_BATCH_SIZE)) {
      const ph = placeholders(chunk.length);
      const args: InValue[] = chunk;
      const results = await this.client.batch(
        [
          {
            sql: `SELECT ca.file_path
                  FROM cached_attachments ca
                  INNER JOIN cached_messages cm ON cm.local_msg_id = ca.local_msg_id
                  WHERE cm.local_msg_id IN (${ph})
                  ORDER BY ca.id ASC`,
            args
          },
          {
            sql: `DELETE FROM cached_attachments WHERE local_msg_id IN (${ph})`,
            args
          },
          {
            sql: `DELETE FROM cached_messages WHERE local_msg_id IN (${ph})`,
            args
          }
        ],
        'write'
      );

      for (const row of results[0].rows) {
        filePaths.push(String(row.file_path));
      }
      deletedCount += results[2].rowsAffected;
    }

    return { deletedCount, filePaths };
  }

  async pruneExcessCachedMessages(
    maxRows: number
  ): Promise<{ deletedCount: number; filePaths: string[] }> {
    if (maxRows <= 0) {
      const allRs = await this.client.execute(
        'SELECT local_msg_id FROM cached_messages ORDER BY created_at ASC, rowid ASC'
      );
      const ids = allRs.rows.map((r) => String(r.local_msg_id));
      return this.deleteCachedMessagesDetailed(ids);
    }

    const countRs = await this.client.execute('SELECT COUNT(*) AS cnt FROM cached_messages');
    const total = Number(countRs.rows[0]?.cnt ?? 0);
    const excess = total - maxRows;
    if (excess <= 0) {
      return { deletedCount: 0, filePaths: [] };
    }

    const excessRs = await this.client.execute({
      sql: 'SELECT local_msg_id FROM cached_messages ORDER BY created_at ASC, rowid ASC LIMIT ?',
      args: [excess]
    });
    const ids = excessRs.rows.map((r) => String(r.local_msg_id));
    return this.deleteCachedMessagesDetailed(ids);
  }

  // --- Unsend Logs ---

  async recordUnsendLog(entry: Omit<UnsendLogEntry, 'id' | 'detectedAt'>): Promise<UnsendLogEntry> {
    const detectedAt = Date.now();
    const rs = await this.client.execute({
      sql: `INSERT INTO unsend_logs (
              thread_id, group_name, sender_name, text_content,
              media_count, action_taken, error_message, detected_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        entry.threadId,
        entry.groupName,
        entry.senderName,
        entry.textContent,
        entry.mediaCount,
        entry.actionTaken,
        entry.errorMessage,
        detectedAt
      ]
    });
    return {
      id: Number(rs.lastInsertRowid),
      ...entry,
      detectedAt
    };
  }

  async listUnsendLogs(limit = 100): Promise<UnsendLogEntry[]> {
    const rs = await this.client.execute({
      sql: 'SELECT * FROM unsend_logs ORDER BY detected_at DESC, id DESC LIMIT ?',
      args: [limit]
    });
    return rs.rows.map((r) => ({
      id: Number(r.id),
      threadId: String(r.thread_id),
      groupName: String(r.group_name),
      senderName: String(r.sender_name),
      textContent: String(r.text_content),
      mediaCount: Number(r.media_count),
      actionTaken: r.action_taken as UnsendAction,
      errorMessage: r.error_message != null ? String(r.error_message) : null,
      detectedAt: Number(r.detected_at)
    }));
  }

  async pruneUnsendLogs(cutoffMs: number, maxRows?: number): Promise<number> {
    return this.pruneByAgeAndLimit('unsend_logs', 'detected_at', cutoffMs, maxRows);
  }

  async pruneUnsendLogsOlderThan(cutoffMs: number): Promise<number> {
    return this.pruneUnsendLogs(cutoffMs);
  }

  // --- Scheduled Events & Deliveries ---

  async createScheduledEvent(input: CreateScheduledEventInput): Promise<ScheduledEvent> {
    const now = Date.now();
    const enabled = input.enabled ?? true;
    const status: EventStatus = input.status ?? (enabled ? 'scheduled' : 'paused');
    const nextRunAt = input.nextRunAt !== undefined ? input.nextRunAt : input.eventAt;
    const targetThreadIds = input.targetThreadIds ?? [];
    const attachments = input.attachments ?? [];

    const rs = await this.client.execute({
      sql: `INSERT INTO scheduled_events (
              title, content, creator_name, creator_key, created_source, origin_thread_id,
              target_scope, target_thread_ids_json, recurrence, event_at, next_run_at,
              remind_before_minutes, last_reminder_for_run_at, attachment_paths_json,
              enabled, status, last_run_at, last_error, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        input.title,
        input.content,
        input.creatorName,
        input.creatorKey ?? null,
        input.createdSource,
        input.originThreadId ?? null,
        input.targetScope,
        JSON.stringify(targetThreadIds),
        input.recurrence,
        input.eventAt,
        nextRunAt,
        input.remindBeforeMinutes ?? null,
        input.lastReminderForRunAt ?? null,
        JSON.stringify(attachments),
        enabled ? 1 : 0,
        status,
        input.lastRunAt ?? null,
        input.lastError ?? null,
        now,
        now
      ]
    });

    await this.refreshNextEventWakeAtMs();
    return (await this.getScheduledEvent(Number(rs.lastInsertRowid)))!;
  }

  async getScheduledEvent(id: number): Promise<ScheduledEvent | null> {
    const rs = await this.client.execute({
      sql: 'SELECT * FROM scheduled_events WHERE id = ?',
      args: [id]
    });
    const row = rs.rows[0];
    return row ? this.mapScheduledEventRow(row) : null;
  }

  async listScheduledEvents(): Promise<ScheduledEvent[]> {
    const rs = await this.client.execute(`
      SELECT * FROM scheduled_events
      ORDER BY enabled DESC, CASE WHEN next_run_at IS NULL THEN 1 ELSE 0 END ASC, next_run_at ASC, id DESC
    `);
    return rs.rows.map((r) => this.mapScheduledEventRow(r));
  }

  async listDueScheduledEvents(nowMs: number): Promise<ScheduledEvent[]> {
    const rs = await this.client.execute({
      sql: `SELECT * FROM scheduled_events
            WHERE enabled = 1
              AND next_run_at IS NOT NULL
              AND (
                next_run_at <= ?
                OR (
                  remind_before_minutes IS NOT NULL
                  AND remind_before_minutes > 0
                  AND (last_reminder_for_run_at IS NULL OR last_reminder_for_run_at != next_run_at)
                  AND (next_run_at - remind_before_minutes * 60000) <= ?
                )
              )
            ORDER BY next_run_at ASC, id ASC`,
      args: [nowMs, nowMs]
    });
    return rs.rows.map((r) => this.mapScheduledEventRow(r));
  }

  async listActiveScheduledEventsForThread(threadId: string, limit = 10): Promise<ScheduledEvent[]> {
    if (limit <= 0) return [];
    const rs = await this.client.execute(`
      SELECT * FROM scheduled_events
      WHERE enabled = 1 AND next_run_at IS NOT NULL
      ORDER BY next_run_at ASC, id ASC
    `);

    return rs.rows
      .map((r) => this.mapScheduledEventRow(r))
      .filter((e) => e.targetScope === 'all_monitored' || e.targetThreadIds.includes(threadId))
      .slice(0, limit);
  }

  async listActiveUpcomingEventsForThread(threadId: string, limit = 10): Promise<ScheduledEvent[]> {
    return this.listActiveScheduledEventsForThread(threadId, limit);
  }

  async updateScheduledEvent(id: number, patch: UpdateScheduledEventPatch): Promise<ScheduledEvent | null> {
    const existing = await this.getScheduledEvent(id);
    if (!existing) return null;

    const updatedAt = Date.now();
    const pick = <K extends keyof UpdateScheduledEventPatch>(key: K): ScheduledEvent[K] =>
      patch[key] !== undefined ? (patch[key] as ScheduledEvent[K]) : existing[key];

    const next: ScheduledEvent = {
      id: existing.id,
      title: pick('title'),
      content: pick('content'),
      creatorName: pick('creatorName'),
      creatorKey: pick('creatorKey'),
      createdSource: pick('createdSource'),
      originThreadId: pick('originThreadId'),
      targetScope: pick('targetScope'),
      targetThreadIds: pick('targetThreadIds'),
      recurrence: pick('recurrence'),
      eventAt: pick('eventAt'),
      nextRunAt: pick('nextRunAt'),
      remindBeforeMinutes: pick('remindBeforeMinutes'),
      lastReminderForRunAt: pick('lastReminderForRunAt'),
      attachments: pick('attachments'),
      enabled: pick('enabled'),
      status: pick('status'),
      lastRunAt: pick('lastRunAt'),
      lastError: pick('lastError'),
      createdAt: existing.createdAt,
      updatedAt
    };

    await this.client.execute({
      sql: `UPDATE scheduled_events SET
              title = ?,
              content = ?,
              creator_name = ?,
              creator_key = ?,
              created_source = ?,
              origin_thread_id = ?,
              target_scope = ?,
              target_thread_ids_json = ?,
              recurrence = ?,
              event_at = ?,
              next_run_at = ?,
              remind_before_minutes = ?,
              last_reminder_for_run_at = ?,
              attachment_paths_json = ?,
              enabled = ?,
              status = ?,
              last_run_at = ?,
              last_error = ?,
              updated_at = ?
            WHERE id = ?`,
      args: [
        next.title,
        next.content,
        next.creatorName,
        next.creatorKey,
        next.createdSource,
        next.originThreadId,
        next.targetScope,
        JSON.stringify(next.targetThreadIds),
        next.recurrence,
        next.eventAt,
        next.nextRunAt,
        next.remindBeforeMinutes,
        next.lastReminderForRunAt,
        JSON.stringify(next.attachments),
        next.enabled ? 1 : 0,
        next.status,
        next.lastRunAt,
        next.lastError,
        next.updatedAt,
        id
      ]
    });

    await this.refreshNextEventWakeAtMs();
    return next;
  }

  async deleteScheduledEvent(id: number): Promise<ScheduledEvent | null> {
    const existing = await this.getScheduledEvent(id);
    if (!existing) return null;

    await this.client.batch(
      [
        { sql: 'DELETE FROM event_deliveries WHERE event_id = ?', args: [id] },
        { sql: 'DELETE FROM event_attachment_blobs WHERE event_id = ?', args: [id] },
        { sql: 'DELETE FROM scheduled_events WHERE id = ?', args: [id] }
      ],
      'write'
    );
    await this.refreshNextEventWakeAtMs();
    return existing;
  }

  async hasEventDelivery(eventId: number, occurrenceKey: string, threadId: string): Promise<boolean> {
    const rs = await this.client.execute({
      sql: 'SELECT 1 FROM event_deliveries WHERE event_id = ? AND occurrence_key = ? AND thread_id = ? LIMIT 1',
      args: [eventId, occurrenceKey, threadId]
    });
    return rs.rows.length > 0;
  }

  async recordEventDelivery(
    entry: Omit<EventDeliveryLog, 'id' | 'deliveredAt'>
  ): Promise<EventDeliveryLog | null> {
    const deliveredAt = Date.now();
    const rs = await this.client.execute({
      sql: `INSERT OR IGNORE INTO event_deliveries (
              event_id, occurrence_key, kind, thread_id, group_name, status, error_message, delivered_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        entry.eventId,
        entry.occurrenceKey,
        entry.kind,
        entry.threadId,
        entry.groupName,
        entry.status,
        entry.errorMessage,
        deliveredAt
      ]
    });

    if (rs.rowsAffected !== 1) return null;
    return {
      id: Number(rs.lastInsertRowid),
      ...entry,
      deliveredAt
    };
  }

  async listEventDeliveries(limit = 100): Promise<EventDeliveryLog[]> {
    const rs = await this.client.execute({
      sql: 'SELECT * FROM event_deliveries ORDER BY delivered_at DESC, id DESC LIMIT ?',
      args: [limit]
    });
    return rs.rows.map((r) => ({
      id: Number(r.id),
      eventId: Number(r.event_id),
      occurrenceKey: String(r.occurrence_key),
      kind: r.kind as EventDeliveryKind,
      threadId: String(r.thread_id),
      groupName: String(r.group_name),
      status: r.status as EventDeliveryStatus,
      errorMessage: r.error_message != null ? String(r.error_message) : null,
      deliveredAt: Number(r.delivered_at)
    }));
  }

  async pruneEventDeliveries(cutoffMs: number, maxRows?: number): Promise<number> {
    return this.pruneByAgeAndLimit('event_deliveries', 'delivered_at', cutoffMs, maxRows);
  }

  async pruneEventDeliveriesOlderThan(cutoffMs: number): Promise<number> {
    return this.pruneEventDeliveries(cutoffMs);
  }

  // --- Event Attachment Blobs (Turso Restart Recovery) ---

  async saveEventAttachmentBlobs(
    eventId: number,
    blobs: Array<{ fileName: string; data: Buffer }>
  ): Promise<void> {
    const now = Date.now();
    const stmts: InStatement[] = [
      {
        sql: 'DELETE FROM event_attachment_blobs WHERE event_id = ?',
        args: [eventId]
      },
      ...blobs.map((blob) => ({
        sql: `INSERT INTO event_attachment_blobs (event_id, file_name, data, updated_at)
              VALUES (?, ?, ?, ?)`,
        args: [eventId, blob.fileName, new Uint8Array(blob.data), now]
      }))
    ];

    await this.client.batch(stmts, 'write');
  }

  async getEventAttachmentBlobs(
    eventId: number
  ): Promise<Array<{ fileName: string; data: Buffer }>> {
    const rs = await this.client.execute({
      sql: 'SELECT file_name, data FROM event_attachment_blobs WHERE event_id = ? ORDER BY file_name ASC',
      args: [eventId]
    });
    return rs.rows.map((r) => ({
      fileName: String(r.file_name),
      data: toBuffer(r.data)
    }));
  }

  async pruneCompletedOnceEventBlobs(cutoffMs: number): Promise<number> {
    const [deleteRs] = await this.client.batch(
      [
        {
          sql: `DELETE FROM event_attachment_blobs
                WHERE event_id IN (
                  SELECT id FROM scheduled_events
                  WHERE recurrence = 'once'
                    AND status IN ('completed', 'failed')
                    AND updated_at < ?
                )`,
          args: [cutoffMs]
        },
        {
          sql: `UPDATE scheduled_events
                SET attachment_paths_json = '[]'
                WHERE recurrence = 'once'
                  AND status IN ('completed', 'failed')
                  AND updated_at < ?
                  AND attachment_paths_json != '[]'`,
          args: [cutoffMs]
        }
      ],
      'write'
    );
    return deleteRs.rowsAffected;
  }

  // --- Diagnostics & Maintenance ---

  async getTableRowCounts(): Promise<DbRowCounts> {
    const [msgRs, logRs, delRs] = await this.client.batch(
      [
        'SELECT COUNT(*) AS cnt FROM cached_messages',
        'SELECT COUNT(*) AS cnt FROM unsend_logs',
        'SELECT COUNT(*) AS cnt FROM event_deliveries'
      ],
      'read'
    );
    return {
      cachedMessages: Number(msgRs.rows[0]?.cnt ?? 0),
      unsendLogs: Number(logRs.rows[0]?.cnt ?? 0),
      eventDeliveries: Number(delRs.rows[0]?.cnt ?? 0)
    };
  }

  async checkpointWal(): Promise<void> {
    if (this.isInMemory || this.storageMode === 'turso') {
      return;
    }
    try {
      await this.client.execute('PRAGMA wal_checkpoint(TRUNCATE)');
      await this.client.execute('PRAGMA optimize');
    } catch {
      // Best-effort WAL maintenance; never fail callers on busy lock
    }
  }

  close(): void {
    this.client.close();
  }

  // --- Shared Private Helpers ---

  private async pruneByAgeAndLimit(
    table: 'unsend_logs' | 'event_deliveries',
    timeColumn: 'detected_at' | 'delivered_at',
    cutoffMs: number,
    maxRows?: number
  ): Promise<number> {
    const ageRs = await this.client.execute({
      sql: `DELETE FROM ${table} WHERE ${timeColumn} < ?`,
      args: [cutoffMs]
    });
    let pruned = ageRs.rowsAffected;

    if (maxRows !== undefined) {
      if (maxRows <= 0) {
        const allRs = await this.client.execute(`DELETE FROM ${table}`);
        pruned += allRs.rowsAffected;
      } else {
        const countRs = await this.client.execute(`SELECT COUNT(*) AS cnt FROM ${table}`);
        const total = Number(countRs.rows[0]?.cnt ?? 0);
        const excess = total - maxRows;
        if (excess > 0) {
          const capRs = await this.client.execute({
            sql: `DELETE FROM ${table}
                  WHERE id IN (
                    SELECT id FROM ${table}
                    ORDER BY ${timeColumn} ASC, id ASC
                    LIMIT ?
                  )`,
            args: [excess]
          });
          pruned += capRs.rowsAffected;
        }
      }
    }

    return pruned;
  }

  private mapScheduledEventRow(row: Row): ScheduledEvent {
    const targetThreadIds = this.parseJsonArray<string>(row.target_thread_ids_json).map(String);
    const attachments = this.parseJsonArray<EventAttachment>(row.attachment_paths_json).map((a) => ({
      filePath: String(a.filePath),
      originalName: String(a.originalName),
      fileSize: Number(a.fileSize)
    }));

    return {
      id: Number(row.id),
      title: String(row.title),
      content: String(row.content),
      creatorName: String(row.creator_name),
      creatorKey: row.creator_key != null ? String(row.creator_key) : null,
      createdSource: row.created_source as EventCreatedSource,
      originThreadId: row.origin_thread_id != null ? String(row.origin_thread_id) : null,
      targetScope: row.target_scope as EventTargetScope,
      targetThreadIds,
      recurrence: row.recurrence as EventRecurrence,
      eventAt: Number(row.event_at),
      nextRunAt: row.next_run_at != null ? Number(row.next_run_at) : null,
      remindBeforeMinutes: row.remind_before_minutes != null ? Number(row.remind_before_minutes) : null,
      lastReminderForRunAt:
        row.last_reminder_for_run_at != null ? Number(row.last_reminder_for_run_at) : null,
      attachments,
      enabled: Number(row.enabled) === 1,
      status: row.status as EventStatus,
      lastRunAt: row.last_run_at != null ? Number(row.last_run_at) : null,
      lastError: row.last_error != null ? String(row.last_error) : null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    };
  }

  private parseJsonArray<T>(raw: unknown): T[] {
    if (typeof raw !== 'string') return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
}
