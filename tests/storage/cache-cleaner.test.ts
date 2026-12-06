import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AppDatabase } from '../../src/storage/database.js';
import { CacheCleaner } from '../../src/storage/cache-cleaner.js';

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

  beforeEach(() => {
    db = new AppDatabase(':memory:');
    mediaCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-unsend-cache-'));
    cleaner = new CacheCleaner(db, mediaCacheDir);
  });

  afterEach(() => {
    cleaner.stop();
    db.close();
    fs.rmSync(mediaCacheDir, { recursive: true, force: true });
  });

  it('deletes cached messages and media files older than cacheTtlHours and cleans empty message directories', async () => {
    const f1 = writeAttachmentFile('msg_expired', 'photo.jpg', 1024);
    const f2 = writeAttachmentFile('msg_expired', 'clip.mp4', 2048);
    const f3 = writeAttachmentFile('msg_fresh', 'keep.jpg', 512);

    db.saveCachedMessage(
      {
        localMsgId: 'msg_expired',
        threadId: 't1',
        senderName: 'Alice',
        senderKey: 'alice',
        isSelf: false,
        textContent: 'Tin cũ',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: BASE_NOW - 25 * 3600_000 // 25h old (> default 24h TTL)
      },
      [
        { localMsgId: 'msg_expired', mediaType: 'image', filePath: f1, fileSize: 1024, originalName: 'photo.jpg' },
        { localMsgId: 'msg_expired', mediaType: 'video', filePath: f2, fileSize: 2048, originalName: 'clip.mp4' }
      ]
    );

    db.saveCachedMessage(
      {
        localMsgId: 'msg_fresh',
        threadId: 't1',
        senderName: 'Bob',
        senderKey: 'bob',
        isSelf: false,
        textContent: 'Tin mới',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: BASE_NOW - 2 * 3600_000 // 2h old
      },
      [{ localMsgId: 'msg_fresh', mediaType: 'image', filePath: f3, fileSize: 512, originalName: 'keep.jpg' }]
    );

    const result = await cleaner.runCleanupNow(BASE_NOW);

    expect(result).toEqual({
      deletedMessages: 1,
      freedBytes: 3072,
      prunedLogs: 0,
      prunedEventDeliveries: 0
    });

    expect(db.getCachedMessage('msg_expired')).toBeNull();
    expect(fs.existsSync(f1)).toBe(false);
    expect(fs.existsSync(f2)).toBe(false);
    expect(fs.existsSync(path.join(mediaCacheDir, 'msg_expired'))).toBe(false);
    expect(fs.existsSync(mediaCacheDir)).toBe(true);

    expect(db.getCachedMessage('msg_fresh')).not.toBeNull();
    expect(fs.existsSync(f3)).toBe(true);
  });

  it('evicts oldest cached messages down to <= 80% watermark when total attachment bytes exceed maxCacheSizeMb', async () => {
    // 1 MB = 1,048,576 bytes; 80% watermark = Math.floor(1,048,576 * 0.8) = 838,860 bytes
    db.updateSettings({ maxCacheSizeMb: 1, cacheTtlHours: 24 });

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
      db.saveCachedMessage(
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

    // Total = 1,100,000 > 1,048,576.
    // Evicting m1 leaves 900,000 (> 838,860), so m2 must also be evicted -> 600,000 (<= 838,860).
    const result = await cleaner.runCleanupNow(BASE_NOW);
    expect(result.deletedMessages).toBe(2);
    expect(result.freedBytes).toBe(500_000);

    expect(db.getCachedMessage('m1')).toBeNull();
    expect(db.getCachedMessage('m2')).toBeNull();
    expect(fs.existsSync(path.join(mediaCacheDir, 'm1'))).toBe(false);
    expect(fs.existsSync(path.join(mediaCacheDir, 'm2'))).toBe(false);

    expect(db.getCachedMessage('m3')).not.toBeNull();
    expect(db.getCachedMessage('m4')).not.toBeNull();
    expect(fs.existsSync(paths.m3)).toBe(true);
    expect(fs.existsSync(paths.m4)).toBe(true);

    // Adding 250,000 bytes brings total to 850,000 (> 80% watermark, but <= 1 MB maxBytes) -> no eviction
    const f5 = writeAttachmentFile('m5', 'data.bin', 250_000);
    db.saveCachedMessage(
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

  it('prunes unsend_logs older than 7 days while keeping newer logs', async () => {
    const nowSpy = vi.spyOn(Date, 'now');

    nowSpy.mockReturnValueOnce(BASE_NOW - (7 * 24 * 3600_000 + 1_000));
    db.recordUnsendLog({
      threadId: 't1',
      groupName: 'Nhóm 1',
      senderName: 'Old User',
      textContent: 'Log cũ hơn 7 ngày',
      mediaCount: 0,
      actionTaken: 'RESENT',
      errorMessage: null
    });

    nowSpy.mockReturnValueOnce(BASE_NOW - 6 * 24 * 3600_000);
    const keptLog = db.recordUnsendLog({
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

    const remainingLogs = db.listUnsendLogs();
    expect(remainingLogs).toHaveLength(1);
    expect(remainingLogs[0].id).toBe(keptLog.id);
  });

  it('reports accurate totalBytes and messageCount from getCacheStats()', async () => {
    expect(await cleaner.getCacheStats()).toEqual({ totalBytes: 0, messageCount: 0 });

    const f1 = writeAttachmentFile('s1', 'a.jpg', 1500);
    const f2 = writeAttachmentFile('s1', 'b.jpg', 2500);
    const f3 = writeAttachmentFile('s3', 'c.jpg', 1000);

    db.saveCachedMessage(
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

    db.saveCachedMessage(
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

    db.saveCachedMessage(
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

  it('starts and stops periodic background cleanup cleanly', async () => {
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(cleaner, 'runCleanupNow');
      cleaner.start(1_000);

      await vi.advanceTimersByTimeAsync(2_500);
      expect(spy).toHaveBeenCalledTimes(2);

      cleaner.stop();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clearAllNow() deletes all cached messages, nested <threadId>/<msgId> files, and prunes empty parent directories', async () => {
    const nestedDir = path.join(mediaCacheDir, 'thread-999', 'msg-abc');
    fs.mkdirSync(nestedDir, { recursive: true });
    const nestedFile = path.join(nestedDir, 'pic.png');
    fs.writeFileSync(nestedFile, Buffer.alloc(1234, 0x42));

    db.saveCachedMessage(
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
    const ev = db.createScheduledEvent({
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
    db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'main:expired',
      kind: 'main',
      threadId: 't1',
      groupName: 'Nhóm 1',
      status: 'SENT',
      errorMessage: null
    });
    nowSpy.mockReturnValueOnce(BASE_NOW - 5 * 24 * 3600_000);
    db.recordEventDelivery({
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
    expect(db.listEventDeliveries().map((d) => d.occurrenceKey)).toEqual(['main:recent']);
  });
});
