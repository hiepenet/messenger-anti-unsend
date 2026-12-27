import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';
import { createClient } from '@libsql/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { isEncryptedEnvelope, isHashedAdminPassword } from '../../src/security/secret-crypto.js';
import type { BrowserProfile, FcaCookieEntry } from '../../src/messenger/mqtt-types.js';

const remoteMockState = vi.hoisted(() => ({
  interceptRemoteToMemory: false,
  capturedUrls: [] as Array<{ url: string; authToken?: string }>
}));

vi.mock('@libsql/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@libsql/client')>();
  return {
    ...actual,
    createClient: (config: Parameters<typeof actual.createClient>[0]) => {
      if (
        remoteMockState.interceptRemoteToMemory &&
        /^(?:libsql|https?):/i.test(config.url)
      ) {
        remoteMockState.capturedUrls.push({
          url: config.url,
          authToken: config.authToken
        });
        return actual.createClient({ url: ':memory:' });
      }
      return actual.createClient(config);
    }
  };
});

import { AppDatabase } from '../../src/storage/database.js';

describe('AppDatabase', () => {
  let db: AppDatabase;
  let tempDir: string;

  beforeEach(async () => {
    remoteMockState.interceptRemoteToMemory = false;
    remoteMockState.capturedUrls = [];
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-unsend-db-'));
    db = await AppDatabase.open(':memory:');
  });

  afterEach(async () => {
    db.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // On Windows, native libsql Statement wrappers retain Arc<Connection> until V8 GC finalizes them
      v8.setFlagsFromString('--expose_gc');
      const gc = vm.runInNewContext('gc') as () => void;
      gc();
      await new Promise((r) => setTimeout(r, 40));
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('provides spec default settings (including 80 MB cache cap) and persists partial updates', async () => {
    const defaults = db.getSettings();
    expect(defaults.listeningEnabled).toBe(true);
    expect(defaults.resendTemplate).toBe('[{{sender}}] vừa thu hồi: {{content}}');
    expect(defaults.cacheTtlHours).toBe(24);
    expect(defaults.maxCacheSizeMb).toBe(80);
    expect(defaults.adminPassword).toBe('');
    expect(defaults.runOnStartup).toBe(false);

    const updated = await db.updateSettings({
      cacheTtlHours: 12,
      botName: 'Bot Phụ',
      botSenderKey: 'bot.1'
    });
    expect(updated.cacheTtlHours).toBe(12);
    expect(updated.botName).toBe('Bot Phụ');
    expect(updated.botSenderKey).toBe('bot.1');
    expect(updated.maxCacheSizeMb).toBe(80);
  });

  it('supports :memory:, local filesystem paths, file: URLs, and reports storageMode accurately', async () => {
    expect(db.getStorageMode()).toBe('local');

    const fileDbPath = path.join(tempDir, 'nested', 'local.db');
    const fileDb = await AppDatabase.open(fileDbPath);
    try {
      expect(fileDb.getStorageMode()).toBe('local');
      expect(fs.existsSync(fileDbPath)).toBe(true);
      await fileDb.updateSettings({ botName: 'FileBot' });
      await fileDb.checkpointWal();
    } finally {
      fileDb.close();
    }

    const fileUrlDb = await AppDatabase.open(pathToFileURL(fileDbPath).href);
    try {
      expect(fileUrlDb.getStorageMode()).toBe('local');
      expect(fileUrlDb.getSettings().botName).toBe('FileBot');
    } finally {
      fileUrlDb.close();
    }

    remoteMockState.interceptRemoteToMemory = true;
    const tursoDb = await AppDatabase.open({
      url: 'libsql://my-db-org.turso.io',
      authToken: 'test-token'
    });
    try {
      expect(tursoDb.getStorageMode()).toBe('turso');
      expect(remoteMockState.capturedUrls).toEqual([
        { url: 'libsql://my-db-org.turso.io', authToken: 'test-token' }
      ]);
      await expect(tursoDb.checkpointWal()).resolves.toBeUndefined();
    } finally {
      tursoDb.close();
    }
  });

  it('persists fbAppStateJson privately without exposing it in getSettings()', async () => {
    expect(db.getFbAppStateJson()).toBe('');

    const fileDbPath = path.join(tempDir, 'appstate.db');
    const fileDb = await AppDatabase.open(fileDbPath);
    const cookiePayload = JSON.stringify([{ key: 'c_user', value: '10001' }]);
    try {
      await fileDb.setFbAppStateJson(cookiePayload);
      expect(fileDb.getFbAppStateJson()).toBe(cookiePayload);
      const settings = fileDb.getSettings() as unknown as Record<string, unknown>;
      expect('__fbAppStateJson' in settings).toBe(false);
      expect('fbAppStateJson' in settings).toBe(false);
    } finally {
      fileDb.close();
    }

    const reopened = await AppDatabase.open(fileDbPath);
    try {
      expect(reopened.getFbAppStateJson()).toBe(cookiePayload);
      await reopened.setFbAppStateJson('');
      expect(reopened.getFbAppStateJson()).toBe('');
    } finally {
      reopened.close();
    }
  });

  it('preserves isMonitored when upserting refreshed group metadata and supports clear/deleteUnmonitored caches', async () => {
    await db.upsertGroups([
      { threadId: '1001', threadUrl: 'https://www.messenger.com/t/1001', name: 'Nhóm A', avatarUrl: null },
      { threadId: '1002', threadUrl: 'https://www.messenger.com/t/1002', name: 'Nhóm B', avatarUrl: null }
    ]);
    expect(db.listGroups().find((g) => g.threadId === '1001')?.isMonitored).toBe(false);

    await db.setGroupMonitored('1001', true);
    await db.upsertGroups([
      {
        threadId: '1001',
        threadUrl: 'https://www.messenger.com/t/1001',
        name: 'Nhóm A Đổi Tên',
        avatarUrl: 'https://img/1.png'
      }
    ]);
    const groupA = db.getGroup('1001');
    expect(groupA?.name).toBe('Nhóm A Đổi Tên');
    expect(groupA?.avatarUrl).toBe('https://img/1.png');
    expect(groupA?.isMonitored).toBe(true);

    // Mutating returned group does not affect RAM cache
    if (groupA) {
      groupA.name = 'MUTATED';
    }
    expect(db.getGroup('1001')?.name).toBe('Nhóm A Đổi Tên');

    expect(await db.deleteUnmonitoredGroups()).toBe(1);
    expect(db.listGroups().map((g) => g.threadId)).toEqual(['1001']);

    expect(await db.clearGroups()).toBe(1);
    expect(db.listGroups()).toEqual([]);
    expect(db.getGroup('1001')).toBeNull();
  });

  it('manages global and per-group ignored_users rules in RAM cache', async () => {
    const rule = await db.addIgnoredUser({
      scopeThreadId: '1001',
      matchType: 'display_name',
      matchValue: 'Nguyễn Văn B',
      note: 'Quản trị viên'
    });
    expect(rule.id).toBeGreaterThan(0);
    expect(db.listIgnoredUsers()).toHaveLength(1);

    expect(await db.setIgnoredUserResolvedKey(rule.id, '1000999')).toBe(true);
    expect(db.listIgnoredUsers()[0].resolvedSenderKey).toBe('1000999');
    expect(await db.setIgnoredUserResolvedKey(999_999, 'nope')).toBe(false);

    expect(await db.removeIgnoredUser(rule.id)).toBe(true);
    expect(db.listIgnoredUsers()).toHaveLength(0);
    expect(await db.removeIgnoredUser(rule.id)).toBe(false);
  });

  it('stores cached messages with attachments, updates edited text, exposes recent non-self senders, and atomically marks unsendHandled once', async () => {
    await db.upsertGroups([
      { threadId: '1001', threadUrl: 'https://www.messenger.com/t/1001', name: 'Nhóm A', avatarUrl: null }
    ]);
    await db.saveCachedMessage(
      {
        localMsgId: 'm1',
        threadId: '1001',
        senderName: 'Nguyễn Văn A',
        senderKey: 'user.a',
        isSelf: false,
        textContent: 'Xin chào',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: 1_700_000_000_000
      },
      [{ localMsgId: 'm1', mediaType: 'image', filePath: 'D:/tmp/1.jpg', fileSize: 1024, originalName: '1.jpg' }]
    );
    await db.saveCachedMessage(
      {
        localMsgId: 'm2',
        threadId: '1001',
        senderName: 'Bot Phụ',
        senderKey: 'bot.1',
        isSelf: true,
        textContent: 'Tin của bot',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: 1_700_000_005_000
      },
      []
    );

    expect((await db.getCachedMessage('m1'))?.attachments).toHaveLength(1);
    await db.updateCachedMessageText('m1', 'Xin chào đã sửa');
    expect((await db.getCachedMessage('m1'))?.textContent).toBe('Xin chào đã sửa');

    await db.updateCachedMessageNativeSticker('m1', 'stk-123', 'https://cdn/stk.png');
    expect((await db.getCachedMessage('m1'))?.stickerId).toBe('stk-123');
    expect((await db.getCachedMessage('m1'))?.stickerUri).toBe('https://cdn/stk.png');

    expect(await db.getBestSenderNameForKey('1001', 'user.a')).toBe('Nguyễn Văn A');

    const senders = await db.listRecentSenders();
    expect(senders).toHaveLength(1);
    expect(senders[0]).toEqual(expect.objectContaining({ senderName: 'Nguyễn Văn A', groupName: 'Nhóm A' }));

    expect(await db.markUnsendHandled('m1')).toBe(true);
    expect(await db.markUnsendHandled('m1')).toBe(false);

    const log = await db.recordUnsendLog({
      threadId: '1001',
      groupName: 'Nhóm A',
      senderName: 'Nguyễn Văn A',
      textContent: 'Xin chào đã sửa',
      mediaCount: 1,
      actionTaken: 'RESENT',
      errorMessage: null
    });
    expect((await db.listUnsendLogs())[0].id).toBe(log.id);
  });

  it('persists specialIcon, supports decoupled addCachedAttachments, tracks isGroup on groups, and computes fast aggregate cache stats', async () => {
    await db.upsertGroups([
      {
        threadId: 'g1',
        threadUrl: 'https://www.messenger.com/t/g1',
        name: 'Nhóm Chung',
        avatarUrl: null,
        isGroup: true
      },
      {
        threadId: 'dm1',
        threadUrl: 'https://www.messenger.com/t/dm1',
        name: 'Chat 1-1',
        avatarUrl: null,
        isGroup: false
      }
    ]);

    const groups = db.listGroups();
    expect(groups.find((g) => g.threadId === 'g1')?.isGroup).toBe(true);
    expect(groups.find((g) => g.threadId === 'dm1')?.isGroup).toBe(false);

    await db.saveCachedMessage(
      {
        localMsgId: 'm-like',
        threadId: 'g1',
        senderName: 'An',
        senderKey: '10001',
        isSelf: false,
        textContent: '',
        specialIcon: 'like',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: 1_700_000_010_000
      },
      []
    );
    expect((await db.getCachedMessage('m-like'))?.specialIcon).toBe('like');

    await db.saveCachedMessage(
      {
        localMsgId: 'm-decoupled',
        threadId: 'g1',
        senderName: 'Bình',
        senderKey: '10002',
        isSelf: false,
        textContent: 'Đang tải video',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: 1_700_000_011_000
      },
      []
    );

    await db.addCachedAttachments(
      'm-decoupled',
      [
        {
          localMsgId: 'm-decoupled',
          mediaType: 'video',
          filePath: 'D:/tmp/clip.mp4',
          fileSize: 4096,
          originalName: 'clip.mp4'
        }
      ],
      true
    );

    const updated = await db.getCachedMessage('m-decoupled');
    expect(updated?.hasOversizedMedia).toBe(true);
    expect(updated?.attachments).toHaveLength(1);
    expect(updated?.attachments[0].fileSize).toBe(4096);

    expect(await db.getCacheAggregateStats()).toEqual({
      messageCount: 2,
      totalBytes: 4096
    });
  });

  it('includes event bot default settings and persists partial updates', async () => {
    const defaults = db.getSettings();
    expect(defaults.eventCommandsEnabled).toBe(true);
    expect(defaults.eventTemplate).toContain('{{creator}}');
    expect(defaults.eventTemplate).toContain('{{content}}');
    expect(defaults.eventInterGroupDelayMs).toBe(2500);

    const updated = await db.updateSettings({
      eventCommandsEnabled: false,
      eventTemplate: 'Sự kiện {{title}}: {{content}} bởi {{creator}} lúc {{time}}',
      eventInterGroupDelayMs: 4000
    });
    expect(updated.eventCommandsEnabled).toBe(false);
    expect(updated.eventTemplate).toBe('Sự kiện {{title}}: {{content}} bởi {{creator}} lúc {{time}}');
    expect(updated.eventInterGroupDelayMs).toBe(4000);

    const reloaded = db.getSettings();
    expect(reloaded.eventCommandsEnabled).toBe(false);
    expect(reloaded.eventTemplate).toBe('Sự kiện {{title}}: {{content}} bởi {{creator}} lúc {{time}}');
    expect(reloaded.eventInterGroupDelayMs).toBe(4000);
  });

  it('supports full scheduled_events CRUD, active thread upcoming query, and cascade delete', async () => {
    const baseTime = 1_800_000_000_000;

    const evAll = await db.createScheduledEvent({
      title: 'Họp tổng kết',
      content: 'Họp toàn team lúc 20h',
      creatorName: 'Admin',
      creatorKey: 'admin.1',
      createdSource: 'dashboard',
      originThreadId: null,
      targetScope: 'all_monitored',
      targetThreadIds: [],
      recurrence: 'weekly',
      eventAt: baseTime + 60_000,
      nextRunAt: baseTime + 60_000,
      remindBeforeMinutes: 15,
      attachments: [{ filePath: 'D:/tmp/agenda.pdf', originalName: 'agenda.pdf', fileSize: 2048 }]
    });
    expect(evAll.id).toBeGreaterThan(0);
    expect(evAll.enabled).toBe(true);
    expect(evAll.status).toBe('scheduled');
    expect(evAll.attachments).toEqual([
      { filePath: 'D:/tmp/agenda.pdf', originalName: 'agenda.pdf', fileSize: 2048 }
    ]);

    const evSpecificMatch = await db.createScheduledEvent({
      title: 'Nhắc deadline',
      content: 'Nộp báo cáo',
      creatorName: 'Minh',
      creatorKey: null,
      createdSource: 'chat',
      originThreadId: 'g-1',
      targetScope: 'specific',
      targetThreadIds: ['g-1', 'g-2'],
      recurrence: 'once',
      eventAt: baseTime + 30_000,
      nextRunAt: baseTime + 30_000,
      remindBeforeMinutes: null
    });

    const evOtherThread = await db.createScheduledEvent({
      title: 'Nhóm khác',
      content: 'Chỉ gửi g-9',
      creatorName: 'Lan',
      createdSource: 'chat',
      originThreadId: 'g-9',
      targetScope: 'specific',
      targetThreadIds: ['g-9'],
      recurrence: 'once',
      eventAt: baseTime + 10_000,
      nextRunAt: baseTime + 10_000
    });

    const evPaused = await db.createScheduledEvent({
      title: 'Tạm dừng',
      content: 'Đã tắt',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'daily',
      eventAt: baseTime + 5_000,
      nextRunAt: baseTime + 5_000,
      enabled: false,
      status: 'paused'
    });

    const evCompleted = await db.createScheduledEvent({
      title: 'Đã xong',
      content: 'Hoàn tất',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'once',
      eventAt: baseTime - 5_000,
      nextRunAt: null,
      enabled: true,
      status: 'completed'
    });

    expect(await db.getScheduledEvent(evAll.id)).toEqual(evAll);
    expect(await db.getScheduledEvent(999_999)).toBeNull();

    const allListed = await db.listScheduledEvents();
    expect(allListed.map((e) => e.id)).toEqual([
      evOtherThread.id,
      evSpecificMatch.id,
      evAll.id,
      evCompleted.id,
      evPaused.id
    ]);

    const upcomingForG1 = await db.listActiveScheduledEventsForThread('g-1');
    expect(upcomingForG1.map((e) => e.id)).toEqual([evSpecificMatch.id, evAll.id]);
    expect((await db.listActiveUpcomingEventsForThread('g-1', 1)).map((e) => e.id)).toEqual([
      evSpecificMatch.id
    ]);

    const updated = await db.updateScheduledEvent(evAll.id, {
      title: 'Họp tổng kết Q4',
      nextRunAt: baseTime + 120_000,
      lastReminderForRunAt: baseTime + 60_000,
      status: 'running',
      attachments: [{ filePath: 'D:/tmp/q4.png', originalName: 'q4.png', fileSize: 512 }]
    });
    expect(updated).not.toBeNull();
    expect(updated?.title).toBe('Họp tổng kết Q4');
    expect(updated?.nextRunAt).toBe(baseTime + 120_000);
    expect(updated?.lastReminderForRunAt).toBe(baseTime + 60_000);
    expect(updated?.status).toBe('running');
    expect(updated?.attachments).toEqual([
      { filePath: 'D:/tmp/q4.png', originalName: 'q4.png', fileSize: 512 }
    ]);
    expect(await db.updateScheduledEvent(999_999, { title: 'Nope' })).toBeNull();

    const delivery = await db.recordEventDelivery({
      eventId: evAll.id,
      occurrenceKey: `main:${baseTime + 60_000}`,
      kind: 'main',
      threadId: 'g-1',
      groupName: 'Nhóm 1',
      status: 'SENT',
      errorMessage: null
    });
    expect(delivery).not.toBeNull();
    expect(await db.hasEventDelivery(evAll.id, `main:${baseTime + 60_000}`, 'g-1')).toBe(true);

    const deleted = await db.deleteScheduledEvent(evAll.id);
    expect(deleted?.id).toBe(evAll.id);
    expect(deleted?.title).toBe('Họp tổng kết Q4');
    expect(await db.getScheduledEvent(evAll.id)).toBeNull();
    expect(await db.deleteScheduledEvent(evAll.id)).toBeNull();
    expect(await db.hasEventDelivery(evAll.id, `main:${baseTime + 60_000}`, 'g-1')).toBe(false);
    expect(await db.listEventDeliveries()).toHaveLength(0);
  });

  it('tracks getNextEventWakeAtMs() across reminder windows, updates, and deletions, and lists due events', async () => {
    const baseTime = 1_900_000_000_000;
    expect(db.getNextEventWakeAtMs()).toBeNull();

    const ev1 = await db.createScheduledEvent({
      title: 'Sự kiện có nhắc trước',
      content: 'Nội dung',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'once',
      eventAt: baseTime + 60 * 60_000,
      nextRunAt: baseTime + 60 * 60_000,
      remindBeforeMinutes: 15
    });
    const remindAt1 = baseTime + 45 * 60_000;
    expect(db.getNextEventWakeAtMs()).toBe(remindAt1);

    // Not due before remindAt1
    expect(await db.listDueScheduledEvents(remindAt1 - 1)).toEqual([]);
    // Due at remindAt1
    expect((await db.listDueScheduledEvents(remindAt1)).map((e) => e.id)).toEqual([ev1.id]);

    // Marking reminder sent advances wake watermark to nextRunAt
    await db.updateScheduledEvent(ev1.id, { lastReminderForRunAt: baseTime + 60 * 60_000 });
    expect(db.getNextEventWakeAtMs()).toBe(baseTime + 60 * 60_000);
    expect(await db.listDueScheduledEvents(baseTime + 59 * 60_000)).toEqual([]);
    expect((await db.listDueScheduledEvents(baseTime + 60 * 60_000)).map((e) => e.id)).toEqual([
      ev1.id
    ]);

    // Earlier event shifts wake watermark earlier
    const ev2 = await db.createScheduledEvent({
      title: 'Sự kiện sớm hơn',
      content: 'Sớm',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'daily',
      eventAt: baseTime + 30 * 60_000,
      nextRunAt: baseTime + 30 * 60_000,
      remindBeforeMinutes: null
    });
    expect(db.getNextEventWakeAtMs()).toBe(baseTime + 30 * 60_000);

    // Pausing ev2 restores ev1's nextRunAt
    await db.updateScheduledEvent(ev2.id, { enabled: false, status: 'paused' });
    expect(db.getNextEventWakeAtMs()).toBe(baseTime + 60 * 60_000);

    // Deleting ev1 clears wake watermark back to null
    await db.deleteScheduledEvent(ev1.id);
    expect(db.getNextEventWakeAtMs()).toBeNull();
  });

  it('round-trips event_attachment_blobs as Buffers and deletes them on cascade', async () => {
    const ev = await db.createScheduledEvent({
      title: 'Sự kiện có file',
      content: 'Đính kèm ảnh',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'once',
      eventAt: 1_900_000_100_000
    });

    const buf1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const buf2 = Buffer.from('hello turso blob', 'utf8');
    await db.saveEventAttachmentBlobs(ev.id, [
      { fileName: 'b.txt', data: buf2 },
      { fileName: 'a.png', data: buf1 }
    ]);

    const loaded1 = await db.getEventAttachmentBlobs(ev.id);
    expect(loaded1).toHaveLength(2);
    expect(loaded1[0].fileName).toBe('a.png');
    expect(Buffer.isBuffer(loaded1[0].data)).toBe(true);
    expect(loaded1[0].data.equals(buf1)).toBe(true);
    expect(loaded1[1].fileName).toBe('b.txt');
    expect(loaded1[1].data.equals(buf2)).toBe(true);

    // Re-saving replaces existing blobs atomically
    const buf3 = Buffer.from('replacement', 'utf8');
    await db.saveEventAttachmentBlobs(ev.id, [{ fileName: 'c.bin', data: buf3 }]);
    const loaded2 = await db.getEventAttachmentBlobs(ev.id);
    expect(loaded2).toHaveLength(1);
    expect(loaded2[0].fileName).toBe('c.bin');
    expect(loaded2[0].data.equals(buf3)).toBe(true);

    // Deleting scheduled event cascades to event_attachment_blobs
    await db.deleteScheduledEvent(ev.id);
    expect(await db.getEventAttachmentBlobs(ev.id)).toEqual([]);
  });

  it('records event deliveries idempotently and lists them newest first', async () => {
    const ev = await db.createScheduledEvent({
      title: 'Thông báo',
      content: 'Nội dung',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'once',
      eventAt: 1_800_000_100_000
    });

    expect(await db.hasEventDelivery(ev.id, 'main:1800000100000', 'g-1')).toBe(false);

    const first = await db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'main:1800000100000',
      kind: 'main',
      threadId: 'g-1',
      groupName: 'Nhóm 1',
      status: 'SENT',
      errorMessage: null
    });
    expect(first).not.toBeNull();
    expect(first?.id).toBeGreaterThan(0);
    expect(await db.hasEventDelivery(ev.id, 'main:1800000100000', 'g-1')).toBe(true);

    const duplicate = await db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'main:1800000100000',
      kind: 'main',
      threadId: 'g-1',
      groupName: 'Nhóm 1',
      status: 'FAILED',
      errorMessage: 'Should be ignored'
    });
    expect(duplicate).toBeNull();

    const second = await db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'reminder:1800000100000',
      kind: 'reminder',
      threadId: 'g-1',
      groupName: 'Nhóm 1',
      status: 'SKIPPED_MISSED',
      errorMessage: 'Missed window'
    });
    expect(second).not.toBeNull();

    const list = await db.listEventDeliveries();
    expect(list).toHaveLength(2);
    expect(list.map((d) => d.id)).toEqual([second!.id, first!.id]);
    expect(await db.listEventDeliveries(1)).toHaveLength(1);
  });

  it('enforces row caps, prunes old logs/deliveries/once-blobs, chunks large deletes, and reports getTableRowCounts()', async () => {
    const baseTime = 1_850_000_000_000;

    // Insert 260 cached messages to test chunked deletes and pruneExcessCachedMessages
    for (let i = 0; i < 260; i++) {
      await db.saveCachedMessage(
        {
          localMsgId: `bulk-${i}`,
          threadId: 't1',
          senderName: 'User',
          senderKey: 'u1',
          isSelf: false,
          textContent: `msg ${i}`,
          hasOversizedMedia: false,
          unsendHandled: false,
          createdAt: baseTime + i
        },
        i < 5
          ? [{ localMsgId: `bulk-${i}`, mediaType: 'image', filePath: `D:/tmp/${i}.jpg`, fileSize: 100, originalName: `${i}.jpg` }]
          : []
      );
    }

    const prunedMsgs = await db.pruneExcessCachedMessages(5);
    expect(prunedMsgs.deletedCount).toBe(255);
    expect(prunedMsgs.filePaths).toHaveLength(5);
    expect(await db.getCacheAggregateStats()).toEqual({ messageCount: 5, totalBytes: 0 });
    expect((await db.listCachedMessagesOldestFirst()).map((m) => m.localMsgId)).toEqual([
      'bulk-255',
      'bulk-256',
      'bulk-257',
      'bulk-258',
      'bulk-259'
    ]);

    // Unsend logs TTL + maxRows cap
    const nowSpy = vi.spyOn(Date, 'now');
    for (let i = 0; i < 4; i++) {
      nowSpy.mockReturnValueOnce(baseTime + i * 1000);
      await db.recordUnsendLog({
        threadId: 't1',
        groupName: 'G1',
        senderName: `U${i}`,
        textContent: `log-${i}`,
        mediaCount: 0,
        actionTaken: 'RESENT',
        errorMessage: null
      });
    }
    nowSpy.mockRestore();

    expect(await db.pruneUnsendLogs(baseTime + 500, 2)).toBe(2);
    expect((await db.listUnsendLogs()).map((l) => l.textContent)).toEqual(['log-3', 'log-2']);

    // Event deliveries TTL + maxRows cap
    const evDoneOld = await db.createScheduledEvent({
      title: 'Once done old',
      content: 'Done',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'once',
      eventAt: baseTime - 10 * 24 * 3600_000,
      nextRunAt: null,
      attachments: [{ filePath: '/tmp/old.png', originalName: 'old.png', fileSize: 3 }],
      enabled: false,
      status: 'completed'
    });
    const evRecurringOld = await db.createScheduledEvent({
      title: 'Recurring old',
      content: 'Keep blob',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'daily',
      eventAt: baseTime,
      nextRunAt: baseTime + 24 * 3600_000,
      attachments: [{ filePath: '/tmp/keep.png', originalName: 'keep.png', fileSize: 4 }],
      enabled: true,
      status: 'scheduled'
    });

    await db.saveEventAttachmentBlobs(evDoneOld.id, [{ fileName: 'old.png', data: Buffer.from('old') }]);
    await db.saveEventAttachmentBlobs(evRecurringOld.id, [{ fileName: 'keep.png', data: Buffer.from('keep') }]);

    // Backdate evDoneOld.updated_at and evRecurringOld.updated_at > 7d ago? Wait: test pruneCompletedOnceEventBlobs with future cutoff
    const futureCutoff = Date.now() + 60_000;
    const prunedBlobs = await db.pruneCompletedOnceEventBlobs(futureCutoff);
    expect(prunedBlobs).toBe(1);
    expect(await db.getEventAttachmentBlobs(evDoneOld.id)).toEqual([]);
    expect((await db.getScheduledEvent(evDoneOld.id))?.attachments).toEqual([]);
    expect(await db.getEventAttachmentBlobs(evRecurringOld.id)).toHaveLength(1);
    expect((await db.getScheduledEvent(evRecurringOld.id))?.attachments).toHaveLength(1);

    const deliveryNowSpy = vi.spyOn(Date, 'now');
    for (let i = 0; i < 4; i++) {
      deliveryNowSpy.mockReturnValueOnce(baseTime + i * 1000);
      await db.recordEventDelivery({
        eventId: evRecurringOld.id,
        occurrenceKey: `k:${i}`,
        kind: 'main',
        threadId: 't1',
        groupName: 'G1',
        status: 'SENT',
        errorMessage: null
      });
    }
    deliveryNowSpy.mockRestore();

    expect(await db.pruneEventDeliveries(baseTime + 500, 2)).toBe(2);
    expect((await db.listEventDeliveries()).map((d) => d.occurrenceKey)).toEqual(['k:3', 'k:2']);

    expect(await db.getTableRowCounts()).toEqual({
      cachedMessages: 5,
      unsendLogs: 2,
      eventDeliveries: 2
    });
  });

  it('caches settings in RAM without leaking mutations, supports per-group feature flags, prunes old event deliveries, and checkpoints WAL safely', async () => {
    const s1 = db.getSettings();
    s1.resendTemplate = 'MUTATED_EXTERNALLY';
    const s2 = db.getSettings();
    expect(s2.resendTemplate).not.toBe('MUTATED_EXTERNALLY');
    await db.updateSettings({ cacheTtlHours: 48 });
    expect(db.getSettings().cacheTtlHours).toBe(48);

    await db.upsertGroups([
      { threadId: 'g-feat', threadUrl: 'https://www.messenger.com/t/g-feat', name: 'Nhóm Tính Năng', avatarUrl: null }
    ]);
    const initial = db.getGroup('g-feat');
    expect(initial).toMatchObject({
      threadId: 'g-feat',
      isMonitored: false,
      antiUnsendEnabled: true,
      botCommandsEnabled: true
    });

    const updated = await db.updateGroupSettings('g-feat', {
      isMonitored: true,
      antiUnsendEnabled: false,
      botCommandsEnabled: true
    });
    expect(updated).toMatchObject({
      isMonitored: true,
      antiUnsendEnabled: false,
      botCommandsEnabled: true
    });

    await db.upsertGroups([
      {
        threadId: 'g-feat',
        threadUrl: 'https://www.messenger.com/t/g-feat',
        name: 'Nhóm Tính Năng Đổi Tên',
        avatarUrl: null
      }
    ]);
    expect(db.getGroup('g-feat')).toMatchObject({
      name: 'Nhóm Tính Năng Đổi Tên',
      isMonitored: true,
      antiUnsendEnabled: false,
      botCommandsEnabled: true
    });

    const ev = await db.createScheduledEvent({
      title: 'Lịch hằng ngày',
      content: 'Điểm danh',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'daily',
      eventAt: 1_800_000_000_000
    });
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValueOnce(1_800_000_000_000 - 35 * 24 * 3600_000);
    await db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'main:old',
      kind: 'main',
      threadId: 'g-feat',
      groupName: 'Nhóm',
      status: 'SENT',
      errorMessage: null
    });
    nowSpy.mockReturnValueOnce(1_800_000_000_000 - 2 * 24 * 3600_000);
    await db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'main:new',
      kind: 'main',
      threadId: 'g-feat',
      groupName: 'Nhóm',
      status: 'SENT',
      errorMessage: null
    });
    nowSpy.mockRestore();

    const pruned = await db.pruneEventDeliveriesOlderThan(1_800_000_000_000 - 30 * 24 * 3600_000);
    expect(pruned).toBe(1);
    expect((await db.listEventDeliveries()).map((d) => d.occurrenceKey)).toEqual(['main:new']);
    await expect(db.checkpointWal()).resolves.toBeUndefined();
  });

  it('encrypts __fbAppStateJson in SQLite when encryptionKey is provided and round-trips setSessionBundle with browserProfile', async () => {
    const key = crypto.randomBytes(32);
    const fileDbPath = path.join(tempDir, 'encrypted-session.db');
    const cookies: FcaCookieEntry[] = [
      { key: 'c_user', value: '100012345', domain: '.facebook.com', path: '/' },
      { key: 'xs', value: 'super-secret-xs-token-value', domain: '.facebook.com', path: '/' }
    ];
    const browserProfile: BrowserProfile = {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
      secChUa: '"Not/A)Brand";v="24", "Chromium";v="131", "Google Chrome";v="131"',
      secChUaFullVersionList: '"Not/A)Brand";v="24.0.0.0", "Chromium";v="131.0.0.0", "Google Chrome";v="131.0.0.0"',
      secChUaPlatform: '"Windows"',
      secChUaPlatformVersion: '"15.0.0"',
      capturedAt: 1_750_000_000_000
    };

    const encryptedDb = await AppDatabase.open(fileDbPath, { encryptionKey: key });
    try {
      await encryptedDb.setSessionBundle({ cookies, browserProfile });
      expect(encryptedDb.getFbAppStateJson()).toBe(JSON.stringify(cookies));
      expect(encryptedDb.getBrowserProfile()).toEqual(browserProfile);
      expect(encryptedDb.getAppStateDecryptError()).toBeNull();

      // Mutating returned profile does not mutate RAM cache
      const profileCopy = encryptedDb.getBrowserProfile();
      if (profileCopy) profileCopy.userAgent = 'MUTATED';
      expect(encryptedDb.getBrowserProfile()?.userAgent).toBe(browserProfile.userAgent);
    } finally {
      encryptedDb.close();
    }

    const rawClient = createClient({ url: pathToFileURL(fileDbPath).href });
    try {
      const rs = await rawClient.execute({
        sql: 'SELECT value FROM settings WHERE key = ?',
        args: ['__fbAppStateJson']
      });
      const storedValue = String(rs.rows[0]?.value ?? '');
      expect(storedValue).not.toContain('super-secret-xs-token-value');
      expect(isEncryptedEnvelope(storedValue)).toBe(true);
    } finally {
      rawClient.close();
    }

    const reopened = await AppDatabase.open(fileDbPath, { encryptionKey: key });
    try {
      expect(reopened.getFbAppStateJson()).toBe(JSON.stringify(cookies));
      expect(reopened.getBrowserProfile()).toEqual(browserProfile);
      expect(reopened.getAppStateDecryptError()).toBeNull();

      await reopened.setSessionBundle(null);
      expect(reopened.getFbAppStateJson()).toBe('');
      expect(reopened.getBrowserProfile()).toBeNull();
    } finally {
      reopened.close();
    }
  });

  it('migrates legacy plaintext __fbAppStateJson and adminPassword on open()', async () => {
    const key = crypto.randomBytes(32);
    const fileDbPath = path.join(tempDir, 'legacy-migrate.db');
    const cookies: FcaCookieEntry[] = [
      { key: 'c_user', value: '1000555', domain: '.facebook.com', path: '/' },
      { key: 'xs', value: 'legacy-xs-secret', domain: '.facebook.com', path: '/' }
    ];

    // Seed schema via open without encryption key, then insert legacy plaintext rows directly
    const seedDb = await AppDatabase.open(fileDbPath);
    seedDb.close();

    const rawSeed = createClient({ url: pathToFileURL(fileDbPath).href });
    try {
      await rawSeed.batch(
        [
          {
            sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
            args: ['__fbAppStateJson', JSON.stringify(cookies)]
          },
          {
            sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
            args: ['adminPassword', JSON.stringify('legacy-pass-123')]
          }
        ],
        'write'
      );
    } finally {
      rawSeed.close();
    }

    const migratedDb = await AppDatabase.open(fileDbPath, { encryptionKey: key });
    try {
      expect(migratedDb.getFbAppStateJson()).toBe(JSON.stringify(cookies));
      expect(migratedDb.getAppStateDecryptError()).toBeNull();
      expect(migratedDb.verifyAdminPassword('legacy-pass-123')).toBe(true);
      expect(migratedDb.verifyAdminPassword('wrong-pass')).toBe(false);
      expect(isHashedAdminPassword(migratedDb.getSettings().adminPassword)).toBe(true);
    } finally {
      migratedDb.close();
    }

    const rawCheck = createClient({ url: pathToFileURL(fileDbPath).href });
    try {
      const rs = await rawCheck.execute({
        sql: 'SELECT key, value FROM settings WHERE key IN (?, ?)',
        args: ['__fbAppStateJson', 'adminPassword']
      });
      const map = new Map(rs.rows.map((r) => [String(r.key), String(r.value)]));
      const storedAppState = map.get('__fbAppStateJson') ?? '';
      const storedPassword = JSON.parse(map.get('adminPassword') ?? '""') as string;
      expect(isEncryptedEnvelope(storedAppState)).toBe(true);
      expect(storedAppState).not.toContain('legacy-xs-secret');
      expect(isHashedAdminPassword(storedPassword)).toBe(true);
      expect(storedPassword).not.toContain('legacy-pass-123');
    } finally {
      rawCheck.close();
    }
  });

  it('does not crash open() when encryptionKey is wrong; reports getAppStateDecryptError()', async () => {
    const rightKey = crypto.randomBytes(32);
    const wrongKey = crypto.randomBytes(32);
    const fileDbPath = path.join(tempDir, 'wrong-key.db');

    const writer = await AppDatabase.open(fileDbPath, { encryptionKey: rightKey });
    try {
      await writer.setSessionBundle({
        cookies: [
          { key: 'c_user', value: '1000888', domain: '.facebook.com', path: '/' },
          { key: 'xs', value: 'secret-xs', domain: '.facebook.com', path: '/' }
        ]
      });
    } finally {
      writer.close();
    }

    const reopenedWrong = await AppDatabase.open(fileDbPath, { encryptionKey: wrongKey });
    try {
      expect(reopenedWrong.getFbAppStateJson()).toBe('');
      expect(reopenedWrong.getBrowserProfile()).toBeNull();
      expect(reopenedWrong.getAppStateDecryptError()).toBeTruthy();
    } finally {
      reopenedWrong.close();
    }
  });

  it('hashes adminPassword on updateSettings() and verifies via verifyAdminPassword()', async () => {
    await db.updateSettings({ adminPassword: 'my-strong-password' });
    const storedHash = db.getSettings().adminPassword;
    expect(isHashedAdminPassword(storedHash)).toBe(true);
    expect(storedHash).not.toContain('my-strong-password');
    expect(db.verifyAdminPassword('my-strong-password')).toBe(true);
    expect(db.verifyAdminPassword('incorrect')).toBe(false);

    // Passing empty string clears adminPassword
    await db.updateSettings({ adminPassword: '' });
    expect(db.getSettings().adminPassword).toBe('');
    expect(db.verifyAdminPassword('')).toBe(false);
    expect(db.verifyAdminPassword('my-strong-password')).toBe(false);
  });

  it('preserves existing browserProfile when setFbAppStateJson updates cookies', async () => {
    const key = crypto.randomBytes(32);
    const fileDbPath = path.join(tempDir, 'preserve-profile.db');
    const browserProfile: BrowserProfile = {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
      secChUa: '"Not/A)Brand";v="24", "Chromium";v="131", "Google Chrome";v="131"',
      secChUaFullVersionList: '"Not/A)Brand";v="24.0.0.0", "Chromium";v="131.0.0.0", "Google Chrome";v="131.0.0.0"',
      secChUaPlatform: '"Windows"',
      secChUaPlatformVersion: '"15.0.0"',
      capturedAt: 1_750_000_000_123
    };
    const updatedCookies: FcaCookieEntry[] = [
      { key: 'c_user', value: '1000999', domain: '.facebook.com', path: '/' },
      { key: 'xs', value: 'refreshed-xs-token', domain: '.facebook.com', path: '/' }
    ];

    const writer = await AppDatabase.open(fileDbPath, { encryptionKey: key });
    try {
      await writer.setSessionBundle({
        cookies: [
          { key: 'c_user', value: '1000999', domain: '.facebook.com', path: '/' },
          { key: 'xs', value: 'initial-xs-token', domain: '.facebook.com', path: '/' }
        ],
        browserProfile
      });
      await writer.setFbAppStateJson(JSON.stringify(updatedCookies));
      expect(writer.getFbAppStateJson()).toBe(JSON.stringify(updatedCookies));
      expect(writer.getBrowserProfile()).toEqual(browserProfile);
    } finally {
      writer.close();
    }

    const reopened = await AppDatabase.open(fileDbPath, { encryptionKey: key });
    try {
      expect(reopened.getFbAppStateJson()).toBe(JSON.stringify(updatedCookies));
      expect(reopened.getBrowserProfile()).toEqual(browserProfile);
      expect(reopened.getAppStateDecryptError()).toBeNull();
    } finally {
      reopened.close();
    }
  });

  it('persists autoTranslateEnabled, encrypted Gemini API key, recent context messages, and distinct thread sender names', async () => {
    const key = crypto.randomBytes(32);
    const fileDbPath = path.join(tempDir, 'translate-settings.db');
    const encDb = await AppDatabase.open(fileDbPath, { encryptionKey: key });

    try {
      expect(encDb.getSettings()).toMatchObject({
        translateModel: 'gemini-3.5-flash-lite',
        translateContextCount: 10,
        translateTemplate: '{{translation}}'
      });

      await encDb.upsertGroups([
        { threadId: 't-cn', threadUrl: 'https://www.messenger.com/t/t-cn', name: 'Nhóm Trung', avatarUrl: null },
        { threadId: 't-other', threadUrl: 'https://www.messenger.com/t/t-other', name: 'Nhóm Khác', avatarUrl: null }
      ]);
      expect(encDb.getGroup('t-cn')?.autoTranslateEnabled).toBe(false);

      const updatedGroup = await encDb.updateGroupSettings('t-cn', { autoTranslateEnabled: true });
      expect(updatedGroup?.autoTranslateEnabled).toBe(true);
      expect(encDb.listGroups().find((g) => g.threadId === 't-cn')?.autoTranslateEnabled).toBe(true);

      expect(encDb.hasGeminiApiKey()).toBe(false);
      expect(encDb.getGeminiApiKey()).toBe('');
      await encDb.updateGeminiApiKey('AIzaTestSecret123');
      expect(encDb.hasGeminiApiKey()).toBe(true);
      expect(encDb.getGeminiApiKey()).toBe('AIzaTestSecret123');

      const seedMessages = [
        { id: 'm1', threadId: 't-cn', sender: 'Nguyễn Nam', text: 'Tối ăn gì?', ts: 100 },
        { id: 'm2', threadId: 't-cn', sender: '阮俊平', text: '', ts: 200 },
        { id: 'm3', threadId: 't-cn', sender: '阮俊平', text: '我们吃火锅吧', ts: 300 },
        { id: 'm4', threadId: 't-cn', sender: 'Hiệp', text: 'OK nhé', ts: 400 },
        { id: 'm5', threadId: 't-cn', sender: '阮俊平', text: '几点见？', ts: 500 },
        { id: 'm6', threadId: 't-other', sender: 'Người Lạ', text: 'Tin nhóm khác', ts: 450 }
      ];
      for (const m of seedMessages) {
        await encDb.saveCachedMessage(
          {
            localMsgId: m.id,
            threadId: m.threadId,
            senderName: m.sender,
            senderKey: null,
            isSelf: false,
            textContent: m.text,
            hasOversizedMedia: false,
            unsendHandled: false,
            createdAt: m.ts
          },
          []
        );
      }

      const ctx = await encDb.getRecentThreadMessages('t-cn', 3, 'm5');
      expect(ctx).toEqual([
        { senderName: 'Nguyễn Nam', textContent: 'Tối ăn gì?', createdAt: 100 },
        { senderName: '阮俊平', textContent: '我们吃火锅吧', createdAt: 300 },
        { senderName: 'Hiệp', textContent: 'OK nhé', createdAt: 400 }
      ]);
      expect(await encDb.getRecentThreadMessages('t-cn', 0, 'm5')).toEqual([]);

      const senders = await encDb.listDistinctSenderNamesForThread('t-cn');
      expect(senders.sort()).toEqual(['Hiệp', 'Nguyễn Nam', '阮俊平'].sort());
    } finally {
      encDb.close();
    }

    const rawClient = createClient({ url: pathToFileURL(fileDbPath).href });
    try {
      const rs = await rawClient.execute({
        sql: 'SELECT value FROM settings WHERE key = ?',
        args: ['__geminiApiKey']
      });
      const stored = String(rs.rows[0]?.value ?? '');
      expect(stored).not.toContain('AIzaTestSecret123');
      expect(isEncryptedEnvelope(stored)).toBe(true);
    } finally {
      rawClient.close();
    }

    const reopened = await AppDatabase.open(fileDbPath, { encryptionKey: key });
    try {
      expect(reopened.getGeminiApiKey()).toBe('AIzaTestSecret123');
      expect(reopened.hasGeminiApiKey()).toBe(true);
      await reopened.updateGeminiApiKey('');
      expect(reopened.hasGeminiApiKey()).toBe(false);
      expect(reopened.getGeminiApiKey()).toBe('');
    } finally {
      reopened.close();
    }
  });
});
