import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AppDatabase } from '../../src/storage/database.js';

describe('AppDatabase', () => {
  let db: AppDatabase;
  beforeEach(() => {
    db = new AppDatabase(':memory:');
  });
  afterEach(() => {
    db.close();
  });

  it('provides spec default settings and persists partial updates', () => {
    const defaults = db.getSettings();
    expect(defaults.listeningEnabled).toBe(true);
    expect(defaults.resendTemplate).toBe('[{{sender}}] vừa thu hồi: {{content}}');
    expect(defaults.cacheTtlHours).toBe(24);
    expect(defaults.maxCacheSizeMb).toBe(2048);
    expect(defaults.adminPassword).toBe('');
    expect(defaults.runOnStartup).toBe(false);

    const updated = db.updateSettings({ cacheTtlHours: 12, botName: 'Bot Phụ', botSenderKey: 'bot.1' });
    expect(updated.cacheTtlHours).toBe(12);
    expect(updated.botName).toBe('Bot Phụ');
    expect(updated.botSenderKey).toBe('bot.1');
    expect(updated.maxCacheSizeMb).toBe(2048);
  });

  it('preserves isMonitored when upserting refreshed group metadata', () => {
    db.upsertGroups([
      { threadId: '1001', threadUrl: 'https://www.messenger.com/t/1001', name: 'Nhóm A', avatarUrl: null }
    ]);
    expect(db.listGroups()[0].isMonitored).toBe(false);

    db.setGroupMonitored('1001', true);
    db.upsertGroups([
      { threadId: '1001', threadUrl: 'https://www.messenger.com/t/1001', name: 'Nhóm A Đổi Tên', avatarUrl: 'https://img/1.png' }
    ]);
    const [group] = db.listGroups();
    expect(group.name).toBe('Nhóm A Đổi Tên');
    expect(group.avatarUrl).toBe('https://img/1.png');
    expect(group.isMonitored).toBe(true);
  });

  it('manages global and per-group ignored_users rules', () => {
    const rule = db.addIgnoredUser({
      scopeThreadId: '1001',
      matchType: 'display_name',
      matchValue: 'Nguyễn Văn B',
      note: 'Quản trị viên'
    });
    expect(rule.id).toBeGreaterThan(0);
    expect(db.listIgnoredUsers()).toHaveLength(1);
    expect(db.removeIgnoredUser(rule.id)).toBe(true);
    expect(db.listIgnoredUsers()).toHaveLength(0);
  });

  it('stores cached messages with attachments, updates edited text, exposes recent non-self senders, and atomically marks unsendHandled once', () => {
    db.upsertGroups([
      { threadId: '1001', threadUrl: 'https://www.messenger.com/t/1001', name: 'Nhóm A', avatarUrl: null }
    ]);
    db.saveCachedMessage(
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
    db.saveCachedMessage(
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

    expect(db.getCachedMessage('m1')?.attachments).toHaveLength(1);
    db.updateCachedMessageText('m1', 'Xin chào đã sửa');
    expect(db.getCachedMessage('m1')?.textContent).toBe('Xin chào đã sửa');

    const senders = db.listRecentSenders();
    expect(senders).toHaveLength(1);
    expect(senders[0]).toEqual(expect.objectContaining({ senderName: 'Nguyễn Văn A', groupName: 'Nhóm A' }));

    expect(db.markUnsendHandled('m1')).toBe(true);
    expect(db.markUnsendHandled('m1')).toBe(false);

    const log = db.recordUnsendLog({
      threadId: '1001',
      groupName: 'Nhóm A',
      senderName: 'Nguyễn Văn A',
      textContent: 'Xin chào đã sửa',
      mediaCount: 1,
      actionTaken: 'RESENT',
      errorMessage: null
    });
    expect(db.listUnsendLogs()[0].id).toBe(log.id);
  });

  it('persists specialIcon, supports decoupled addCachedAttachments, tracks isGroup on groups, and computes fast aggregate cache stats', () => {
    db.upsertGroups([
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

    db.saveCachedMessage(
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
    expect(db.getCachedMessage('m-like')?.specialIcon).toBe('like');

    db.saveCachedMessage(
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

    db.addCachedAttachments(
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

    const updated = db.getCachedMessage('m-decoupled');
    expect(updated?.hasOversizedMedia).toBe(true);
    expect(updated?.attachments).toHaveLength(1);
    expect(updated?.attachments[0].fileSize).toBe(4096);

    expect(db.getCacheAggregateStats()).toEqual({
      messageCount: 2,
      totalBytes: 4096
    });
  });

  it('includes event bot default settings and persists partial updates', () => {
    const defaults = db.getSettings();
    expect(defaults.eventCommandsEnabled).toBe(true);
    expect(defaults.eventTemplate).toContain('{{creator}}');
    expect(defaults.eventTemplate).toContain('{{content}}');
    expect(defaults.eventInterGroupDelayMs).toBe(2500);

    const updated = db.updateSettings({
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

  it('supports full scheduled_events CRUD, active thread upcoming query, and cascade delete', () => {
    const baseTime = 1_800_000_000_000;

    const evAll = db.createScheduledEvent({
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

    const evSpecificMatch = db.createScheduledEvent({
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

    const evOtherThread = db.createScheduledEvent({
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

    const evPaused = db.createScheduledEvent({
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

    const evCompleted = db.createScheduledEvent({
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

    expect(db.getScheduledEvent(evAll.id)).toEqual(evAll);
    expect(db.getScheduledEvent(999_999)).toBeNull();

    const allListed = db.listScheduledEvents();
    expect(allListed.map((e) => e.id)).toEqual([
      evOtherThread.id,
      evSpecificMatch.id,
      evAll.id,
      evCompleted.id,
      evPaused.id
    ]);

    const upcomingForG1 = db.listActiveUpcomingEventsForThread('g-1');
    expect(upcomingForG1.map((e) => e.id)).toEqual([evSpecificMatch.id, evAll.id]);
    expect(db.listActiveUpcomingEventsForThread('g-1', 1).map((e) => e.id)).toEqual([evSpecificMatch.id]);

    const updated = db.updateScheduledEvent(evAll.id, {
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
    expect(db.updateScheduledEvent(999_999, { title: 'Nope' })).toBeNull();

    // Verify deleteScheduledEvent returns deleted record and cascade-deletes event_deliveries
    const delivery = db.recordEventDelivery({
      eventId: evAll.id,
      occurrenceKey: `main:${baseTime + 60_000}`,
      kind: 'main',
      threadId: 'g-1',
      groupName: 'Nhóm 1',
      status: 'SENT',
      errorMessage: null
    });
    expect(delivery).not.toBeNull();
    expect(db.hasEventDelivery(evAll.id, `main:${baseTime + 60_000}`, 'g-1')).toBe(true);

    const deleted = db.deleteScheduledEvent(evAll.id);
    expect(deleted?.id).toBe(evAll.id);
    expect(deleted?.title).toBe('Họp tổng kết Q4');
    expect(db.getScheduledEvent(evAll.id)).toBeNull();
    expect(db.deleteScheduledEvent(evAll.id)).toBeNull();
    expect(db.hasEventDelivery(evAll.id, `main:${baseTime + 60_000}`, 'g-1')).toBe(false);
    expect(db.listEventDeliveries()).toHaveLength(0);
  });

  it('records event deliveries idempotently and lists them newest first', () => {
    const ev = db.createScheduledEvent({
      title: 'Thông báo',
      content: 'Nội dung',
      creatorName: 'Admin',
      createdSource: 'dashboard',
      targetScope: 'all_monitored',
      recurrence: 'once',
      eventAt: 1_800_000_100_000
    });

    expect(db.hasEventDelivery(ev.id, 'main:1800000100000', 'g-1')).toBe(false);

    const first = db.recordEventDelivery({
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
    expect(db.hasEventDelivery(ev.id, 'main:1800000100000', 'g-1')).toBe(true);

    // Duplicate (eventId, occurrenceKey, threadId) returns null without throwing
    const duplicate = db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'main:1800000100000',
      kind: 'main',
      threadId: 'g-1',
      groupName: 'Nhóm 1',
      status: 'FAILED',
      errorMessage: 'Should be ignored'
    });
    expect(duplicate).toBeNull();

    const second = db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'reminder:1800000100000',
      kind: 'reminder',
      threadId: 'g-1',
      groupName: 'Nhóm 1',
      status: 'SKIPPED_MISSED',
      errorMessage: 'Missed window'
    });
    expect(second).not.toBeNull();

    const list = db.listEventDeliveries();
    expect(list).toHaveLength(2);
    expect(list.map((d) => d.id)).toEqual([second!.id, first!.id]);
    expect(db.listEventDeliveries(1)).toHaveLength(1);
  });

  it('caches settings in RAM without leaking mutations, supports per-group feature flags, prunes old event deliveries, and checkpoints WAL safely', () => {
    // 1. Settings RAM cache returns fresh clones and refreshes on updateSettings
    const s1 = db.getSettings();
    s1.resendTemplate = 'MUTATED_EXTERNALLY';
    const s2 = db.getSettings();
    expect(s2.resendTemplate).not.toBe('MUTATED_EXTERNALLY');
    db.updateSettings({ cacheTtlHours: 48 });
    expect(db.getSettings().cacheTtlHours).toBe(48);

    // 2. Per-group feature toggles default to true and persist independently of upsertGroups
    db.upsertGroups([
      { threadId: 'g-feat', threadUrl: 'https://www.messenger.com/t/g-feat', name: 'Nhóm Tính Năng', avatarUrl: null }
    ]);
    const initial = db.getGroup('g-feat');
    expect(initial).toMatchObject({
      threadId: 'g-feat',
      isMonitored: false,
      antiUnsendEnabled: true,
      botCommandsEnabled: true
    });

    const updated = db.updateGroupSettings('g-feat', {
      isMonitored: true,
      antiUnsendEnabled: false,
      botCommandsEnabled: true
    });
    expect(updated).toMatchObject({
      isMonitored: true,
      antiUnsendEnabled: false,
      botCommandsEnabled: true
    });

    // Re-upserting from a group scan must preserve custom per-group feature flags
    db.upsertGroups([
      { threadId: 'g-feat', threadUrl: 'https://www.messenger.com/t/g-feat', name: 'Nhóm Tính Năng Đổi Tên', avatarUrl: null }
    ]);
    expect(db.getGroup('g-feat')).toMatchObject({
      name: 'Nhóm Tính Năng Đổi Tên',
      isMonitored: true,
      antiUnsendEnabled: false,
      botCommandsEnabled: true
    });

    // 3. pruneEventDeliveriesOlderThan removes only old deliveries and checkpointWal does not throw on :memory:
    const ev = db.createScheduledEvent({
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
    db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'main:old',
      kind: 'main',
      threadId: 'g-feat',
      groupName: 'Nhóm',
      status: 'SENT',
      errorMessage: null
    });
    nowSpy.mockReturnValueOnce(1_800_000_000_000 - 2 * 24 * 3600_000);
    db.recordEventDelivery({
      eventId: ev.id,
      occurrenceKey: 'main:new',
      kind: 'main',
      threadId: 'g-feat',
      groupName: 'Nhóm',
      status: 'SENT',
      errorMessage: null
    });
    nowSpy.mockRestore();

    const pruned = db.pruneEventDeliveriesOlderThan(1_800_000_000_000 - 30 * 24 * 3600_000);
    expect(pruned).toBe(1);
    expect(db.listEventDeliveries().map((d) => d.occurrenceKey)).toEqual(['main:new']);
    expect(() => db.checkpointWal()).not.toThrow();
  });
});
