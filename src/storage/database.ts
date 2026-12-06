import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  AppSettings,
  CachedAttachment,
  CachedMessage,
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

const DEFAULT_SETTINGS: AppSettings = {
  listeningEnabled: true,
  resendTemplate: '[{{sender}}] vừa thu hồi: {{content}}',
  cacheTtlHours: 24,
  maxCacheSizeMb: 2048,
  botName: null,
  botSenderKey: null,
  adminPassword: '',
  runOnStartup: false,
  port: 3789,
  eventCommandsEnabled: true,
  eventTemplate: '📢 [THÔNG BÁO SỰ KIỆN]\n👤 Người tạo: {{creator}}\n🕒 Thời gian: {{time}}\n📌 {{content}}',
  eventInterGroupDelayMs: 2500
};

export class AppDatabase {
  private readonly db: Database.Database;
  private readonly isInMemory: boolean;
  private settingsCache: AppSettings | null = null;

  constructor(dbPath: string) {
    this.isInMemory = dbPath === ':memory:';
    if (!this.isInMemory) {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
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
    `);

    const ignoredCols = this.db
      .prepare('PRAGMA table_info(ignored_users)')
      .all() as Array<{ name: string }>;
    if (!ignoredCols.some((c) => c.name === 'resolved_sender_key')) {
      this.db.exec('ALTER TABLE ignored_users ADD COLUMN resolved_sender_key TEXT NULL');
    }

    const groupCols = this.db
      .prepare('PRAGMA table_info(groups)')
      .all() as Array<{ name: string }>;
    if (!groupCols.some((c) => c.name === 'is_group')) {
      this.db.exec('ALTER TABLE groups ADD COLUMN is_group INTEGER NOT NULL DEFAULT 1');
    }
    if (!groupCols.some((c) => c.name === 'anti_unsend_enabled')) {
      this.db.exec('ALTER TABLE groups ADD COLUMN anti_unsend_enabled INTEGER NOT NULL DEFAULT 1');
    }
    if (!groupCols.some((c) => c.name === 'bot_commands_enabled')) {
      this.db.exec('ALTER TABLE groups ADD COLUMN bot_commands_enabled INTEGER NOT NULL DEFAULT 1');
    }

    const cachedCols = this.db
      .prepare('PRAGMA table_info(cached_messages)')
      .all() as Array<{ name: string }>;
    if (!cachedCols.some((c) => c.name === 'special_icon')) {
      this.db.exec('ALTER TABLE cached_messages ADD COLUMN special_icon TEXT NULL');
    }
    if (!cachedCols.some((c) => c.name === 'sticker_id')) {
      this.db.exec('ALTER TABLE cached_messages ADD COLUMN sticker_id TEXT NULL');
    }
    if (!cachedCols.some((c) => c.name === 'sticker_uri')) {
      this.db.exec('ALTER TABLE cached_messages ADD COLUMN sticker_uri TEXT NULL');
    }
  }

  getSettings(): AppSettings {
    if (this.settingsCache !== null) {
      return { ...this.settingsCache };
    }
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
    const merged: AppSettings = { ...DEFAULT_SETTINGS };
    const record = merged as unknown as Record<string, unknown>;
    for (const row of rows) {
      if (row.key in DEFAULT_SETTINGS) {
        try {
          record[row.key] = JSON.parse(row.value);
        } catch {
          // keep default if malformed
        }
      }
    }
    this.settingsCache = merged;
    return { ...merged };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const upsert = this.db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    const tx = this.db.transaction((entries: Array<[string, unknown]>) => {
      for (const [key, val] of entries) {
        if (val !== undefined && key in DEFAULT_SETTINGS) {
          upsert.run(key, JSON.stringify(val));
        }
      }
    });
    tx(Object.entries(patch));
    this.settingsCache = null;
    return this.getSettings();
  }

  upsertGroups(
    groups: Array<Pick<GroupRecord, 'threadId' | 'threadUrl' | 'name' | 'avatarUrl' | 'isGroup'>>
  ): GroupRecord[] {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO groups (thread_id, thread_url, name, avatar_url, is_monitored, is_group, updated_at)
      VALUES (@threadId, @threadUrl, @name, @avatarUrl, 0, @isGroup, @updatedAt)
      ON CONFLICT(thread_id) DO UPDATE SET
        thread_url = excluded.thread_url,
        name = excluded.name,
        avatar_url = COALESCE(excluded.avatar_url, groups.avatar_url),
        is_group = CASE WHEN @hasExplicitIsGroup = 1 THEN excluded.is_group ELSE groups.is_group END,
        updated_at = excluded.updated_at
    `);
    const tx = this.db.transaction((items: typeof groups) => {
      for (const g of items) {
        stmt.run({
          threadId: g.threadId,
          threadUrl: g.threadUrl,
          name: g.name,
          avatarUrl: g.avatarUrl,
          isGroup: g.isGroup === false ? 0 : 1,
          hasExplicitIsGroup: typeof g.isGroup === 'boolean' ? 1 : 0,
          updatedAt: now
        });
      }
    });
    tx(groups);
    return this.listGroups();
  }

  getGroup(threadId: string): GroupRecord | null {
    const row = this.db.prepare('SELECT * FROM groups WHERE thread_id = ?').get(threadId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapGroupRow(row) : null;
  }

  setGroupMonitored(threadId: string, isMonitored: boolean): GroupRecord | null {
    return this.updateGroupSettings(threadId, { isMonitored });
  }

  updateGroupSettings(
    threadId: string,
    patch: {
      isMonitored?: boolean;
      antiUnsendEnabled?: boolean;
      botCommandsEnabled?: boolean;
    }
  ): GroupRecord | null {
    const existing = this.getGroup(threadId);
    if (!existing) return null;

    const now = Date.now();
    const nextMonitored =
      typeof patch.isMonitored === 'boolean' ? patch.isMonitored : existing.isMonitored;
    const nextAntiUnsend =
      typeof patch.antiUnsendEnabled === 'boolean'
        ? patch.antiUnsendEnabled
        : (existing.antiUnsendEnabled ?? true);
    const nextBotCommands =
      typeof patch.botCommandsEnabled === 'boolean'
        ? patch.botCommandsEnabled
        : (existing.botCommandsEnabled ?? true);

    this.db
      .prepare(
        `UPDATE groups
         SET is_monitored = ?, anti_unsend_enabled = ?, bot_commands_enabled = ?, updated_at = ?
         WHERE thread_id = ?`
      )
      .run(
        nextMonitored ? 1 : 0,
        nextAntiUnsend ? 1 : 0,
        nextBotCommands ? 1 : 0,
        now,
        threadId
      );
    return this.getGroup(threadId);
  }

  listGroups(): GroupRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM groups ORDER BY is_monitored DESC, updated_at DESC, name ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapGroupRow(r));
  }

  clearGroups(): number {
    const info = this.db.prepare('DELETE FROM groups').run();
    return Number(info.changes);
  }

  deleteUnmonitoredGroups(): number {
    const info = this.db.prepare('DELETE FROM groups WHERE is_monitored = 0').run();
    return Number(info.changes);
  }

  private mapGroupRow(row: Record<string, unknown>): GroupRecord {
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
      updatedAt: Number(row.updated_at)
    };
  }

  addIgnoredUser(rule: Omit<IgnoredUserRule, 'id' | 'createdAt'>): IgnoredUserRule {
    const createdAt = Date.now();
    const resolvedSenderKey = rule.resolvedSenderKey ?? null;
    const info = this.db
      .prepare(`
        INSERT INTO ignored_users (scope_thread_id, match_type, match_value, resolved_sender_key, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(rule.scopeThreadId, rule.matchType, rule.matchValue, resolvedSenderKey, rule.note, createdAt);
    return {
      id: Number(info.lastInsertRowid),
      scopeThreadId: rule.scopeThreadId,
      matchType: rule.matchType,
      matchValue: rule.matchValue,
      resolvedSenderKey,
      note: rule.note,
      createdAt
    };
  }

  setIgnoredUserResolvedKey(id: number, resolvedSenderKey: string | null): boolean {
    const info = this.db
      .prepare('UPDATE ignored_users SET resolved_sender_key = ? WHERE id = ?')
      .run(resolvedSenderKey, id);
    return info.changes > 0;
  }

  removeIgnoredUser(id: number): boolean {
    const info = this.db.prepare('DELETE FROM ignored_users WHERE id = ?').run(id);
    return info.changes > 0;
  }

  listIgnoredUsers(): IgnoredUserRule[] {
    const rows = this.db
      .prepare('SELECT * FROM ignored_users ORDER BY created_at DESC, id DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      scopeThreadId: r.scope_thread_id != null ? String(r.scope_thread_id) : null,
      matchType: r.match_type as IgnoreMatchType,
      matchValue: String(r.match_value),
      resolvedSenderKey: r.resolved_sender_key != null ? String(r.resolved_sender_key) : null,
      note: String(r.note),
      createdAt: Number(r.created_at)
    }));
  }

  saveCachedMessage(msg: CachedMessage, attachments: Array<Omit<CachedAttachment, 'id'>>): void {
    const insertMsg = this.db.prepare(`
      INSERT INTO cached_messages (
        local_msg_id, thread_id, sender_name, sender_key, is_self,
        text_content, special_icon, sticker_id, sticker_uri, has_oversized_media, unsend_handled, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(local_msg_id) DO UPDATE SET
        sender_key = COALESCE(excluded.sender_key, cached_messages.sender_key),
        text_content = excluded.text_content,
        special_icon = COALESCE(excluded.special_icon, cached_messages.special_icon),
        sticker_id = COALESCE(excluded.sticker_id, cached_messages.sticker_id),
        sticker_uri = COALESCE(excluded.sticker_uri, cached_messages.sticker_uri),
        has_oversized_media = excluded.has_oversized_media
    `);
    const deleteAtts = this.db.prepare('DELETE FROM cached_attachments WHERE local_msg_id = ?');
    const insertAtt = this.db.prepare(`
      INSERT INTO cached_attachments (local_msg_id, media_type, file_path, file_size, original_name)
      VALUES (?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction(() => {
      insertMsg.run(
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
        msg.unsendHandled ? 1 : 0,
        msg.createdAt
      );
      deleteAtts.run(msg.localMsgId);
      for (const att of attachments) {
        insertAtt.run(att.localMsgId, att.mediaType, att.filePath, att.fileSize, att.originalName);
      }
    });
    tx();
  }

  addCachedAttachments(
    localMsgId: string,
    attachments: Array<Omit<CachedAttachment, 'id'>>,
    hasOversizedMedia = false
  ): void {
    const exists = this.db
      .prepare('SELECT 1 FROM cached_messages WHERE local_msg_id = ?')
      .get(localMsgId);
    if (!exists) {
      return;
    }

    const updateFlag = this.db.prepare(
      'UPDATE cached_messages SET has_oversized_media = CASE WHEN ? = 1 THEN 1 ELSE has_oversized_media END WHERE local_msg_id = ?'
    );
    const insertAtt = this.db.prepare(`
      INSERT INTO cached_attachments (local_msg_id, media_type, file_path, file_size, original_name)
      VALUES (?, ?, ?, ?, ?)
    `);

    const tx = this.db.transaction(() => {
      updateFlag.run(hasOversizedMedia ? 1 : 0, localMsgId);
      for (const att of attachments) {
        insertAtt.run(localMsgId, att.mediaType, att.filePath, att.fileSize, att.originalName);
      }
    });
    tx();
  }

  getCacheAggregateStats(): { totalBytes: number; messageCount: number } {
    const msgRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM cached_messages')
      .get() as { cnt: number };
    const attRow = this.db
      .prepare('SELECT COALESCE(SUM(file_size), 0) AS bytes FROM cached_attachments')
      .get() as { bytes: number };
    return {
      messageCount: Number(msgRow?.cnt ?? 0),
      totalBytes: Number(attRow?.bytes ?? 0)
    };
  }

  updateCachedMessageText(localMsgId: string, textContent: string): void {
    this.db
      .prepare('UPDATE cached_messages SET text_content = ? WHERE local_msg_id = ?')
      .run(textContent, localMsgId);
  }

  updateCachedMessageSpecialIcon(localMsgId: string, specialIcon: SpecialIconType): void {
    this.db
      .prepare('UPDATE cached_messages SET special_icon = COALESCE(special_icon, ?) WHERE local_msg_id = ?')
      .run(specialIcon, localMsgId);
  }

  updateCachedMessageNativeSticker(
    localMsgId: string,
    stickerId: string,
    stickerUri: string
  ): void {
    this.db
      .prepare(
        'UPDATE cached_messages SET sticker_id = COALESCE(sticker_id, ?), sticker_uri = COALESCE(sticker_uri, ?) WHERE local_msg_id = ?'
      )
      .run(stickerId, stickerUri, localMsgId);
  }

  getBestSenderNameForKey(threadId: string, senderKey: string): string | null {
    const trimmedKey = senderKey.trim();
    if (!trimmedKey) {
      return null;
    }
    const rows = this.db
      .prepare(`
        SELECT sender_name
        FROM cached_messages
        WHERE sender_key = ?
          AND is_self = 0
          AND TRIM(sender_name) != ''
          AND sender_name != 'Unknown'
        ORDER BY
          CASE WHEN thread_id = ? THEN 0 ELSE 1 END ASC,
          created_at DESC
        LIMIT 50
      `)
      .all(trimmedKey, threadId) as Array<{ sender_name: string }>;

    let best: string | null = null;
    let bestWords = 0;
    for (const r of rows) {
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

  getCachedMessage(localMsgId: string): (CachedMessage & { attachments: CachedAttachment[] }) | null {
    const row = this.db
      .prepare('SELECT * FROM cached_messages WHERE local_msg_id = ?')
      .get(localMsgId) as Record<string, unknown> | undefined;
    if (!row) return null;

    const attRows = this.db
      .prepare('SELECT * FROM cached_attachments WHERE local_msg_id = ? ORDER BY id ASC')
      .all(localMsgId) as Array<Record<string, unknown>>;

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
      unsendHandled: Number(row.unsend_handled) === 1,
      createdAt: Number(row.created_at),
      attachments: attRows.map((a) => ({
        id: Number(a.id),
        localMsgId: String(a.local_msg_id),
        mediaType: a.media_type as MediaType,
        filePath: String(a.file_path),
        fileSize: Number(a.file_size),
        originalName: String(a.original_name)
      }))
    };
  }

  markUnsendHandled(localMsgId: string): boolean {
    const info = this.db
      .prepare('UPDATE cached_messages SET unsend_handled = 1 WHERE local_msg_id = ? AND unsend_handled = 0')
      .run(localMsgId);
    return info.changes === 1;
  }

  recordUnsendLog(entry: Omit<UnsendLogEntry, 'id' | 'detectedAt'>): UnsendLogEntry {
    const detectedAt = Date.now();
    const info = this.db
      .prepare(`
        INSERT INTO unsend_logs (
          thread_id, group_name, sender_name, text_content,
          media_count, action_taken, error_message, detected_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.threadId,
        entry.groupName,
        entry.senderName,
        entry.textContent,
        entry.mediaCount,
        entry.actionTaken,
        entry.errorMessage,
        detectedAt
      );
    return {
      id: Number(info.lastInsertRowid),
      ...entry,
      detectedAt
    };
  }

  listUnsendLogs(limit = 100): UnsendLogEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM unsend_logs ORDER BY detected_at DESC, id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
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

  listRecentSenders(limit = 50): RecentSender[] {
    const rows = this.db
      .prepare(`
        SELECT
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
        LIMIT ?
      `)
      .all(limit) as RecentSender[];
    return rows;
  }

  listExpiredMessageIds(cutoffMs: number): string[] {
    const rows = this.db
      .prepare('SELECT local_msg_id FROM cached_messages WHERE created_at < ? ORDER BY created_at ASC, rowid ASC')
      .all(cutoffMs) as Array<{ local_msg_id: string }>;
    return rows.map((r) => String(r.local_msg_id));
  }

  listCachedMessagesOldestFirst(): Array<{ localMsgId: string; totalBytes: number }> {
    const rows = this.db
      .prepare(`
        SELECT
          cm.local_msg_id AS localMsgId,
          COALESCE(SUM(ca.file_size), 0) AS totalBytes
        FROM cached_messages cm
        LEFT JOIN cached_attachments ca ON ca.local_msg_id = cm.local_msg_id
        GROUP BY cm.local_msg_id
        ORDER BY cm.created_at ASC, cm.rowid ASC
      `)
      .all() as Array<{ localMsgId: string; totalBytes: number }>;
    return rows.map((r) => ({
      localMsgId: String(r.localMsgId),
      totalBytes: Number(r.totalBytes)
    }));
  }

  deleteCachedMessages(localMsgIds: string[]): string[] {
    if (localMsgIds.length === 0) return [];
    const uniqueIds = Array.from(new Set(localMsgIds));
    const selectAtts = this.db.prepare(
      'SELECT file_path FROM cached_attachments WHERE local_msg_id = ? ORDER BY id ASC'
    );
    const deleteMsg = this.db.prepare('DELETE FROM cached_messages WHERE local_msg_id = ?');

    const tx = this.db.transaction((ids: string[]) => {
      const deletedPaths: string[] = [];
      for (const id of ids) {
        const attRows = selectAtts.all(id) as Array<{ file_path: string }>;
        const info = deleteMsg.run(id);
        if (info.changes > 0) {
          for (const row of attRows) {
            deletedPaths.push(String(row.file_path));
          }
        }
      }
      return deletedPaths;
    });

    return tx(uniqueIds);
  }

  pruneUnsendLogsOlderThan(cutoffMs: number): number {
    const info = this.db.prepare('DELETE FROM unsend_logs WHERE detected_at < ?').run(cutoffMs);
    return info.changes;
  }

  createScheduledEvent(input: CreateScheduledEventInput): ScheduledEvent {
    const now = Date.now();
    const enabled = input.enabled ?? true;
    const status: EventStatus = input.status ?? (enabled ? 'scheduled' : 'paused');
    const nextRunAt = input.nextRunAt !== undefined ? input.nextRunAt : input.eventAt;
    const targetThreadIds = input.targetThreadIds ?? [];
    const attachments = input.attachments ?? [];

    const info = this.db
      .prepare(`
        INSERT INTO scheduled_events (
          title, content, creator_name, creator_key, created_source, origin_thread_id,
          target_scope, target_thread_ids_json, recurrence, event_at, next_run_at,
          remind_before_minutes, last_reminder_for_run_at, attachment_paths_json,
          enabled, status, last_run_at, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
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
      );

    return this.getScheduledEvent(Number(info.lastInsertRowid))!;
  }

  getScheduledEvent(id: number): ScheduledEvent | null {
    const row = this.db
      .prepare('SELECT * FROM scheduled_events WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapScheduledEventRow(row) : null;
  }

  listScheduledEvents(): ScheduledEvent[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM scheduled_events
        ORDER BY enabled DESC, CASE WHEN next_run_at IS NULL THEN 1 ELSE 0 END ASC, next_run_at ASC, id DESC
      `)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapScheduledEventRow(r));
  }

  listActiveUpcomingEventsForThread(threadId: string, limit = 10): ScheduledEvent[] {
    if (limit <= 0) return [];
    const rows = this.db
      .prepare(`
        SELECT * FROM scheduled_events
        WHERE enabled = 1 AND next_run_at IS NOT NULL
        ORDER BY next_run_at ASC, id ASC
      `)
      .all() as Array<Record<string, unknown>>;

    return rows
      .map((r) => this.mapScheduledEventRow(r))
      .filter((e) => e.targetScope === 'all_monitored' || e.targetThreadIds.includes(threadId))
      .slice(0, limit);
  }

  updateScheduledEvent(id: number, patch: UpdateScheduledEventPatch): ScheduledEvent | null {
    const existing = this.getScheduledEvent(id);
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

    this.db
      .prepare(`
        UPDATE scheduled_events SET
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
        WHERE id = ?
      `)
      .run(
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
      );

    return next;
  }

  deleteScheduledEvent(id: number): ScheduledEvent | null {
    const existing = this.getScheduledEvent(id);
    if (!existing) return null;
    this.db.prepare('DELETE FROM scheduled_events WHERE id = ?').run(id);
    return existing;
  }

  hasEventDelivery(eventId: number, occurrenceKey: string, threadId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM event_deliveries WHERE event_id = ? AND occurrence_key = ? AND thread_id = ? LIMIT 1')
      .get(eventId, occurrenceKey, threadId);
    return Boolean(row);
  }

  recordEventDelivery(entry: Omit<EventDeliveryLog, 'id' | 'deliveredAt'>): EventDeliveryLog | null {
    const deliveredAt = Date.now();
    const info = this.db
      .prepare(`
        INSERT OR IGNORE INTO event_deliveries (
          event_id, occurrence_key, kind, thread_id, group_name, status, error_message, delivered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.eventId,
        entry.occurrenceKey,
        entry.kind,
        entry.threadId,
        entry.groupName,
        entry.status,
        entry.errorMessage,
        deliveredAt
      );

    if (info.changes !== 1) return null;
    return {
      id: Number(info.lastInsertRowid),
      ...entry,
      deliveredAt
    };
  }

  listEventDeliveries(limit = 100): EventDeliveryLog[] {
    const rows = this.db
      .prepare('SELECT * FROM event_deliveries ORDER BY delivered_at DESC, id DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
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

  private mapScheduledEventRow(row: Record<string, unknown>): ScheduledEvent {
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
      lastReminderForRunAt: row.last_reminder_for_run_at != null ? Number(row.last_reminder_for_run_at) : null,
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

  pruneEventDeliveriesOlderThan(cutoffMs: number): number {
    const info = this.db
      .prepare('DELETE FROM event_deliveries WHERE delivered_at < ?')
      .run(cutoffMs);
    return Number(info.changes);
  }

  checkpointWal(): void {
    if (this.isInMemory) {
      return;
    }
    try {
      this.db.pragma('wal_checkpoint(TRUNCATE)');
      this.db.pragma('optimize');
    } catch {
      // Best-effort WAL maintenance; never fail callers on busy lock
    }
  }

  close(): void {
    this.db.close();
  }
}
