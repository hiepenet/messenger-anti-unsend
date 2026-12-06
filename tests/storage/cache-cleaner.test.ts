import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AppDatabase } from '../../src/storage/database.js';
import {
  CacheCleaner,
  DEFAULT_CLEANUP_INTERVAL_MS,
  MAX_CACHED_MESSAGES_ROWS,
  MAX_EVENT_DELIVERIES_ROWS,
  MAX_UNSEND_LOGS_ROWS,
  OPPORTUNISTIC_INSERT_THRESHOLD
} from '../../src/storage/cache-cleaner.js';

describe('CacheCleaner', () => {
  let db: AppDatabase;
  let mediaCacheDir: string;
  let cleaner: CacheCleaner;

  const BASE_NOW = 1_700_100_000_000;

  function writeAttachmentFile(msgId: string, fileName: string, byteSize: number): string {
    const msgDir = path.join(mediaCacheDir, msgId);
    fs.mkdirSync(msgDir, { recursive: true });
    const filePath = path.join(msgDir, fileName);
    fs.writeFileSync(filePath, Buffer.alloc(byteSize, 0x61));
    return filePath;
  }

  beforeEach(async () => {
    db = await AppDatabase.open(':memory:');
    mediaCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-unsend-cache-'));
    cleaner = new CacheCleaner(db, mediaCacheDir);
  });

  afterEach(() => {
    cleaner.stop();
    db.close();
    fs.rmSync(mediaCacheDir, { recursive: true, force: true });
  });

  it('exports the spec anti-overflow constants', () => {
    expect(DEFAULT_CLEANUP_INTERVAL_MS).toBe(15 * 60 * 1000);
    expect(MAX_CACHED_MESSAGES_ROWS).toBe(3000);
    expect(MAX_UNSEND_LOGS_ROWS).toBe(1000);
    expect(MAX_EVENT_DELIVERIES_ROWS).toBe(2000);
    expect(OPPORTUNISTIC_INSERT_THRESHOLD).toBe(200);
  });

  it('deletes cached messages and media files older than cacheTtlHours and cleans empty message directories', async () => {
    const f1 = writeAttachmentFile('msg_expired', 'photo.jpg', 1024);
    const f2 = writeAttachmentFile('msg_expired', 'clip.mp4', 2048);
    const f3 = writeAttachmentFile('msg_fresh', 'keep.jpg', 512);

    await db.saveCachedMessage(
      {
        localMsgId: 'msg_expired',
        threadId: 't1',
        senderName: 'Alice',
        senderKey: 'alice',
        isSelf: false,
        textContent: 'Tin cũ',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: BASE_NOW - 25 * 3600_000
      },
      [
        { localMsgId: 'msg_expired', mediaType: 'image', filePath: f1, fileSize: 1024, originalName: 'photo.jpg' },
        { localMsgId: 'msg_expired', mediaType: 'video', filePath: f2, fileSize: 2048, originalName: 'clip.mp4' }
      ]
    );

    await db.saveCachedMessage(
      {
        localMsgId: 'msg_fresh',
        threadId: 't1',
        senderName: 'Bob',
        senderKey: 'bob',
        isSelf: false,
        textContent: 'Tin mới',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: BASE_NOW - 2 * 3600_000
      },
      [{ localMsgId: 'msg_fresh', mediaType: 'image', filePath: f3, fileSize: 512, originalName: 'keep.jpg' }]
    );

    const result = await cleaner.runCleanupNow(BASE_NOW);

    expect(result).toEqual({
      deletedMessages: 1,
      freedBytes: 3072,
      prunedLogs: 0,
      prunedEventDeliveries: 0,
      prunedEventBlobs: 0
    });

    expect(await db.getCachedMessage('msg_expired')).toBeNull();
    expect(fs.existsSync(f1)).toBe(false);
    expect(fs.existsSync(f2)).toBe(false);
    expect(fs.existsSync(path.join(mediaCacheDir, 'msg_expired'))).toBe(false);
    expect(fs.existsSync(mediaCacheDir)).toBe(true);

    expect(await db.getCachedMessage('msg_fresh')).not.toBeNull();
    expect(fs.existsSync(f3)).toBe(true);
  });

  it('evicts oldest cached messages down to <= 80% watermark when total attachment bytes exceed maxCacheSizeMb', async () => {
    await db.updateSettings({ maxCacheSizeMb: 1, cacheTtlHours: 24 });

    const items = [
      { id: 'm1', size: 200_000, ageMs: 40_000 },
      { id: 'm2', size: 300_000, ageMs: 30_000 },
      { id: 'm3', size: 300_000, ageMs: 20_000 },
      { id: 'm4', size: 300_000, ageMs: 10_000 }
    ];

    const paths: Record<string, string> = {};
    for (const item of items) {
      const fp = writeAttachmentFile(item.id, 'data.bin', item.size);
      paths[item.id] = fp;
      await db.saveCachedMessage(
        {
          localMsgId: item.id,
          threadId: 't1',
          senderName: 'User',
          senderKey: 'u1',
          isSelf: false,
          textContent: item.id,
          hasOversizedMedia: false,
          unsendHandled: false,
          createdAt: BASE_NOW - item.ageMs
        },
        [{ localMsgId: item.id, mediaType: 'file', filePath: fp, fileSize: item.size, originalName: 'data.bin' }]
      );
    }

    const result = await cleaner.runCleanupNow(BASE_NOW);
    expect(result.deletedMessages).toBe(2);
    expect(result.freedBytes).toBe(500_000);

    expect(await db.getCachedMessage('m1')).toBeNull();
    expect(await db.getCachedMessage('m2')).toBeNull();
    expect(fs.existsSync(path.join(mediaCacheDir, 'm1'))).toBe(false);
    expect(fs.existsSync(path.join(mediaCacheDir, 'm2'))).toBe(false);

    expect(await db.getCachedMessage('m3')).not.toBeNull();
    expect(await db.getCachedMessage('m4')).not.toBeNull();
    expect(fs.existsSync(paths.m3)).toBe(true);
    expect(fs.existsSync(paths.m4)).toBe(true);

    const f5 = writeAttachmentFile('m5', 'data.bin', 250_000);
    await db.saveCachedMessage(
      {
        localMsgId: 'm5',
        threadId: 't1',
        senderName: 'User',
        senderKey: 'u1',
        isSelf: false,
        textContent: 'm5',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: BASE_NOW - 5_000
      },
      [{ localMsgId: 'm5', mediaType: 'file', filePath: f5, fileSize: 250_000, originalName: 'data.bin' }]
    );

    const secondRun = await cleaner.runCleanupNow(BASE_NOW);
    expect(secondRun.deletedMessages).toBe(0);
    expect(secondRun.freedBytes).toBe(0);
  });

  it('enforces hard row ceilings on cached_messages, unsend_logs, and event_deliveries', async () => {
    const cappedCleaner = new CacheCleaner(db, mediaCacheDir, {
      maxCachedMessagesRows: 3,
      maxUnsendLogsRows: 2,
      maxEventDeliveriesRows: 2
    });

    for (let i = 0; i < 5; i++) {
      const fp = writeAttachmentFile(`cap-${i}`, 'f.bin', 100);
      await db.saveCachedMessage(
        {
          localMsgId: `cap-${i}`,
          threadId: 't1',
          senderName: 'User',
          senderKey: 'u1',
          isSelf: false,
          textContent: `msg-${i}`,
          hasOversizedMedia: false,
          unsendHandled: false,
          createdAt: BASE_NOW - (5 - i) * 1000
        },
        [{ localMsgId: `cap-${i}`, mediaType: 'file', filePath: fp, fileSize: 100, originalName: 'f.bin' }]
      );
    }

    const nowSpy = vi.spyOn(Date, 'now');
    for (let i = 0; i < 4; i++) {
      nowSpy.mockReturnValueOnce(BASE_NOW - (4 - i) * 1000);
      await db.recordUnsendLog({
        threadId: 't1',
        groupName: 'G1',
        senderName: 'User',
        textContent: `log-${i}`,
        mediaCount: 0,
        actionTaken: 'RESENT',
        errorMessage: null
      });
    }

    const ev = await db.createScheduledEvent({
      title: 'Lịch',
      content: 'Test',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'daily',
      eventAt: BASE_NOW
    });
    for (let i = 0; i < 4; i++) {
      nowSpy.mockReturnValueOnce(BASE_NOW - (4 - i) * 1000);
      await db.recordEventDelivery({
        eventId: ev.id,
        occurrenceKey: `occ:${i}`,
        kind: 'main',
        threadId: 't1',
        groupName: 'G1',
        status: 'SENT',
        errorMessage: null
      });
    }
    nowSpy.mockRestore();

    const res = await cappedCleaner.runCleanupNow(BASE_NOW);
    expect(res).toEqual({
      deletedMessages: 2,
      freedBytes: 200,
      prunedLogs: 2,
      prunedEventDeliveries: 2,
      prunedEventBlobs: 0
    });

    expect(await db.getCachedMessage('cap-0')).toBeNull();
    expect(await db.getCachedMessage('cap-1')).toBeNull();
    expect(await db.getCachedMessage('cap-2')).not.toBeNull();
    expect(fs.existsSync(path.join(mediaCacheDir, 'cap-0'))).toBe(false);
    expect(fs.existsSync(path.join(mediaCacheDir, 'cap-2', 'f.bin'))).toBe(true);

    expect((await db.listUnsendLogs()).map((l) => l.textContent)).toEqual(['log-3', 'log-2']);
    expect((await db.listEventDeliveries()).map((d) => d.occurrenceKey)).toEqual(['occ:3', 'occ:2']);
  });

  it('prunes blobs of completed/failed once events older than 7 days while preserving recurring and recent event blobs', async () => {
    const nowSpy = vi.spyOn(Date, 'now');
    const oldTime = BASE_NOW - 8 * 24 * 3600_000;
    const recentTime = BASE_NOW - 2 * 24 * 3600_000;

    nowSpy.mockReturnValue(oldTime);
    const oldDoneOnce = await db.createScheduledEvent({
      title: 'Once completed',
      content: 'Xong',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'once',
      eventAt: oldTime,
      nextRunAt: null,
      attachments: [{ filePath: '/tmp/1.png', originalName: '1.png', fileSize: 1 }],
      enabled: false,
      status: 'completed'
    });
    const oldFailedOnce = await db.createScheduledEvent({
      title: 'Once failed',
      content: 'Lỗi',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'once',
      eventAt: oldTime,
      nextRunAt: null,
      attachments: [{ filePath: '/tmp/2.png', originalName: '2.png', fileSize: 1 }],
      enabled: false,
      status: 'failed'
    });
    const oldRecurring = await db.createScheduledEvent({
      title: 'Weekly recurring',
      content: 'Giữ lại',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'weekly',
      eventAt: oldTime,
      nextRunAt: BASE_NOW + 3600_000,
      attachments: [{ filePath: '/tmp/3.png', originalName: '3.png', fileSize: 1 }],
      enabled: true,
      status: 'scheduled'
    });

    nowSpy.mockReturnValue(recentTime);
    const recentDoneOnce = await db.createScheduledEvent({
      title: 'Recent once',
      content: 'Mới xong',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'once',
      eventAt: recentTime,
      nextRunAt: null,
      attachments: [{ filePath: '/tmp/4.png', originalName: '4.png', fileSize: 1 }],
      enabled: false,
      status: 'completed'
    });
    nowSpy.mockRestore();

    await db.saveEventAttachmentBlobs(oldDoneOnce.id, [{ fileName: '1.png', data: Buffer.from('1') }]);
    await db.saveEventAttachmentBlobs(oldFailedOnce.id, [{ fileName: '2.png', data: Buffer.from('2') }]);
    await db.saveEventAttachmentBlobs(oldRecurring.id, [{ fileName: '3.png', data: Buffer.from('3') }]);
    await db.saveEventAttachmentBlobs(recentDoneOnce.id, [{ fileName: '4.png', data: Buffer.from('4') }]);

    const res = await cleaner.runCleanupNow(BASE_NOW);
    expect(res.prunedEventBlobs).toBe(2);
    expect(await db.getEventAttachmentBlobs(oldDoneOnce.id)).toEqual([]);
    expect(await db.getEventAttachmentBlobs(oldFailedOnce.id)).toEqual([]);
    expect((await db.getScheduledEvent(oldDoneOnce.id))?.attachments).toEqual([]);
    expect((await db.getScheduledEvent(oldFailedOnce.id))?.attachments).toEqual([]);
    expect(await db.getEventAttachmentBlobs(oldRecurring.id)).toHaveLength(1);
    expect((await db.getScheduledEvent(oldRecurring.id))?.attachments).toHaveLength(1);
    expect(await db.getEventAttachmentBlobs(recentDoneOnce.id)).toHaveLength(1);
    expect((await db.getScheduledEvent(recentDoneOnce.id))?.attachments).toHaveLength(1);
  });

  it('prunes unsend_logs older than 7 days while keeping newer logs', async () => {
    const nowSpy = vi.spyOn(Date, 'now');

    nowSpy.mockReturnValueOnce(BASE_NOW - (7 * 24 * 3600_000 + 1_000));
    await db.recordUnsendLog({
      threadId: 't1',
      groupName: 'Nhóm 1',
      senderName: 'Old User',
      textContent: 'Log cũ hơn 7 ngày',
      mediaCount: 0,
      actionTaken: 'RESENT',
      errorMessage: null
    });

    nowSpy.mockReturnValueOnce(BASE_NOW - 6 * 24 * 3600_000);
    const keptLog = await db.recordUnsendLog({
      threadId: 't1',
      groupName: 'Nhóm 1',
      senderName: 'Recent User',
      textContent: 'Log 6 ngày',
      mediaCount: 1,
      actionTaken: 'RESENT',
      errorMessage: null
    });

    nowSpy.mockRestore();

    const result = await cleaner.runCleanupNow(BASE_NOW);
    expect(result.prunedLogs).toBe(1);

    const remainingLogs = await db.listUnsendLogs();
    expect(remainingLogs).toHaveLength(1);
    expect(remainingLogs[0].id).toBe(keptLog.id);
  });

  it('reports accurate totalBytes and messageCount from getCacheStats()', async () => {
    expect(await cleaner.getCacheStats()).toEqual({ totalBytes: 0, messageCount: 0 });

    const f1 = writeAttachmentFile('s1', 'a.jpg', 1500);
    const f2 = writeAttachmentFile('s1', 'b.jpg', 2500);
    const f3 = writeAttachmentFile('s3', 'c.jpg', 1000);

    await db.saveCachedMessage(
      {
        localMsgId: 's1',
        threadId: 't1',
        senderName: 'A',
        senderKey: 'a',
        isSelf: false,
        textContent: 'with 2 files',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: BASE_NOW - 30 * 3600_000
      },
      [
        { localMsgId: 's1', mediaType: 'image', filePath: f1, fileSize: 1500, originalName: 'a.jpg' },
        { localMsgId: 's1', mediaType: 'image', filePath: f2, fileSize: 2500, originalName: 'b.jpg' }
      ]
    );

    await db.saveCachedMessage(
      {
        localMsgId: 's2',
        threadId: 't1',
        senderName: 'B',
        senderKey: 'b',
        isSelf: false,
        textContent: 'text only',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: BASE_NOW - 1 * 3600_000
      },
      []
    );

    await db.saveCachedMessage(
      {
        localMsgId: 's3',
        threadId: 't1',
        senderName: 'C',
        senderKey: 'c',
        isSelf: false,
        textContent: 'with 1 file',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: BASE_NOW - 1 * 3600_000
      },
      [{ localMsgId: 's3', mediaType: 'image', filePath: f3, fileSize: 1000, originalName: 'c.jpg' }]
    );

    expect(await cleaner.getCacheStats()).toEqual({
      totalBytes: 5000,
      messageCount: 3
    });

    await cleaner.runCleanupNow(BASE_NOW);

    expect(await cleaner.getCacheStats()).toEqual({
      totalBytes: 1000,
      messageCount: 2
    });
  });

  it('starts and stops periodic background cleanup cleanly (including 10s startup delay on default interval)', async () => {
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(cleaner, 'runCleanupNow');
      cleaner.start(1_000);

      await vi.advanceTimersByTimeAsync(2_500);
      expect(spy).toHaveBeenCalledTimes(2);

      cleaner.stop();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(spy).toHaveBeenCalledTimes(2);

      spy.mockClear();
      cleaner.start(); // Default 15m interval schedules 10s startup run
      await vi.advanceTimersByTimeAsync(9_500);
      expect(spy).toHaveBeenCalledTimes(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      cleaner.stop();
      vi.useRealTimers();
    }
  });

  it('triggers debounced opportunistic cleanup when notifyMessageCached reaches threshold', async () => {
    vi.useFakeTimers();
    try {
      const opportunisticCleaner = new CacheCleaner(db, mediaCacheDir, {
        opportunisticThreshold: 3,
        opportunisticDebounceMs: 1_000
      });
      const spy = vi.spyOn(opportunisticCleaner, 'runCleanupNow');

      opportunisticCleaner.notifyMessageCached();
      opportunisticCleaner.notifyMessageCached();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(spy).toHaveBeenCalledTimes(0);

      // Reaching threshold triggers initial cleanup
      opportunisticCleaner.notifyMessageCached();
      await vi.advanceTimersByTimeAsync(50);
      expect(spy).toHaveBeenCalledTimes(1);

      // Second burst within debounce window is deferred until debounce interval completes
      opportunisticCleaner.notifyMessageCached();
      opportunisticCleaner.notifyMessageCached();
      opportunisticCleaner.notifyMessageCached();
      opportunisticCleaner.notifyMessageCached();
      await vi.advanceTimersByTimeAsync(200);
      expect(spy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(900);
      expect(spy).toHaveBeenCalledTimes(2);

      opportunisticCleaner.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clearAllNow() deletes all cached messages, nested <threadId>/<msgId> files, and prunes empty parent directories', async () => {
    const nestedDir = path.join(mediaCacheDir, 'thread-999', 'msg-abc');
    fs.mkdirSync(nestedDir, { recursive: true });
    const nestedFile = path.join(nestedDir, 'pic.png');
    fs.writeFileSync(nestedFile, Buffer.alloc(1234, 0x42));

    await db.saveCachedMessage(
      {
        localMsgId: 'msg-abc',
        threadId: 'thread-999',
        senderName: 'A',
        senderKey: '10001',
        isSelf: false,
        textContent: 'Ảnh mới',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: BASE_NOW
      },
      [
        {
          localMsgId: 'msg-abc',
          mediaType: 'image',
          filePath: nestedFile,
          fileSize: 1234,
          originalName: 'pic.png'
        }
      ]
    );

    const res = await cleaner.clearAllNow(BASE_NOW);
    expect(res.deletedMessages).toBe(1);
    expect(res.freedBytes).toBe(1234);
    expect(await cleaner.getCacheStats()).toEqual({ totalBytes: 0, messageCount: 0 });
    expect(fs.existsSync(nestedFile)).toBe(false);
    expect(fs.existsSync(nestedDir)).toBe(false);
    expect(fs.existsSync(path.join(mediaCacheDir, 'thread-999'))).toBe(false);
    expect(fs.existsSync(mediaCacheDir)).toBe(true);
  });

  it('prunes event_deliveries older than 30 days and checkpoints WAL during runCleanupNow()', async () => {
    const ev = await db.createScheduledEvent({
      title: 'Nhắc lịch',
      content: 'Họp tuần',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'weekly',
      eventAt: BASE_NOW
    });
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValueOnce(BASE_NOW - 31 * 24 * 3600_000);
    await db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'main:expired',
      kind: 'main',
      threadId: 't1',
      groupName: 'Nhóm 1',
      status: 'SENT',
      errorMessage: null
    });
    nowSpy.mockReturnValueOnce(BASE_NOW - 5 * 24 * 3600_000);
    await db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'main:recent',
      kind: 'main',
      threadId: 't1',
      groupName: 'Nhóm 1',
      status: 'SENT',
      errorMessage: null
    });
    nowSpy.mockRestore();

    const walSpy = vi.spyOn(db, 'checkpointWal');
    const result = await cleaner.runCleanupNow(BASE_NOW);
    expect(result.prunedEventDeliveries).toBe(1);
    expect(walSpy).toHaveBeenCalledTimes(1);
    expect((await db.listEventDeliveries()).map((d) => d.occurrenceKey)).toEqual(['main:recent']);
  });

  it('skips listCachedMessagesOldestFirst() when totalBytes <= maxBytes and checks aggregate stats first', async () => {
    await db.updateSettings({ maxCacheSizeMb: 1, cacheTtlHours: 24 });
    const fp = writeAttachmentFile('under-cap', 'small.bin', 1024);
    await db.saveCachedMessage(
      {
        localMsgId: 'under-cap',
        threadId: 't1',
        senderName: 'User',
        senderKey: 'u1',
        isSelf: false,
        textContent: 'small',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: BASE_NOW - 1000
      },
      [{ localMsgId: 'under-cap', mediaType: 'file', filePath: fp, fileSize: 1024, originalName: 'small.bin' }]
    );

    const statsSpy = vi.spyOn(db, 'getCacheAggregateStats');
    const listOldestSpy = vi.spyOn(db, 'listCachedMessagesOldestFirst');

    const res = await cleaner.runCleanupNow(BASE_NOW);
    expect(res.deletedMessages).toBe(0);
    expect(statsSpy).toHaveBeenCalledTimes(1);
    expect(listOldestSpy).not.toHaveBeenCalled();

    // When totalBytes exceeds maxBytes, listCachedMessagesOldestFirst IS called to evict
    const fpBig = writeAttachmentFile('over-cap', 'big.bin', 2 * 1024 * 1024);
    await db.saveCachedMessage(
      {
        localMsgId: 'over-cap',
        threadId: 't1',
        senderName: 'User',
        senderKey: 'u1',
        isSelf: false,
        textContent: 'big',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: BASE_NOW - 500
      },
      [{ localMsgId: 'over-cap', mediaType: 'file', filePath: fpBig, fileSize: 2 * 1024 * 1024, originalName: 'big.bin' }]
    );

    await cleaner.runCleanupNow(BASE_NOW);
    expect(listOldestSpy).toHaveBeenCalledTimes(1);
  });

  it('waitForIdle() resolves only after an in-flight cleanup run finishes', async () => {
    let releaseExpired!: (ids: string[]) => void;
    const origListExpired = db.listExpiredMessageIds.bind(db);
    vi.spyOn(db, 'listExpiredMessageIds').mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          releaseExpired = (ids) => {
            resolve(ids);
          };
        })
    );

    const runPromise = cleaner.runCleanupNow(BASE_NOW);
    cleaner.stop();

    let idleResolved = false;
    const idlePromise = cleaner.waitForIdle().then(() => {
      idleResolved = true;
    });

    await new Promise((r) => setTimeout(r, 25));
    expect(idleResolved).toBe(false);

    releaseExpired(await origListExpired(BASE_NOW));
    await Promise.all([runPromise, idlePromise]);
    expect(idleResolved).toBe(true);
  });
});
