import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UTC7_OFFSET_MS } from '../../src/core/event-formatter.js';
import {
  EventSchedulerService,
  type EventMessageSender
} from '../../src/core/event-scheduler.js';
import type { RuntimeStatus, WsServerEvent } from '../../src/shared/types.js';
import { AppDatabase } from '../../src/storage/database.js';

function utc7(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  return Date.UTC(year, month - 1, day, hour, minute, second, 0) - UTC7_OFFSET_MS;
}

interface SentCall {
  threadId: string;
  text: string;
  attachmentPaths?: string[];
  allowWhenPaused?: boolean;
}

describe('EventSchedulerService', () => {
  let db: AppDatabase;
  let tmpDir: string;
  let attachmentsDir: string;
  let nowMs: number;
  let status: RuntimeStatus;
  let sentCalls: SentCall[];
  let sleepCalls: number[];
  let emittedEvents: WsServerEvent[];
  let senderImpl: EventMessageSender['sendMessageToGroup'];
  let sender: EventMessageSender;
  let scheduler: EventSchedulerService;

  beforeEach(() => {
    db = new AppDatabase(':memory:');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'au-event-sched-'));
    attachmentsDir = path.join(tmpDir, 'event-attachments');
    fs.mkdirSync(attachmentsDir, { recursive: true });

    nowMs = utc7(2026, 6, 1, 10, 0, 0);
    status = 'MONITORING';
    sentCalls = [];
    sleepCalls = [];
    emittedEvents = [];

    senderImpl = async (threadId, payload) => {
      sentCalls.push({
        threadId,
        text: payload.text,
        attachmentPaths: payload.attachmentPaths,
        allowWhenPaused: payload.allowWhenPaused
      });
      return { sent: true };
    };

    sender = {
      sendMessageToGroup: (threadId, payload) => senderImpl(threadId, payload)
    };

    scheduler = new EventSchedulerService({
      db,
      getSessionStatus: () => status,
      sender,
      eventAttachmentsDir: attachmentsDir,
      onEvent: (ev) => emittedEvents.push(ev),
      nowFn: () => nowMs,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      }
    });
  });

  afterEach(() => {
    scheduler.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedGroups(): void {
    db.upsertGroups([
      { threadId: 'g1', threadUrl: 'https://www.messenger.com/t/g1', name: 'Nhóm Một', avatarUrl: null },
      { threadId: 'g2', threadUrl: 'https://www.messenger.com/t/g2', name: 'Nhóm Hai', avatarUrl: null },
      { threadId: 'g3', threadUrl: 'https://www.messenger.com/t/g3', name: 'Nhóm Tắt', avatarUrl: null }
    ]);
    db.setGroupMonitored('g1', true);
    db.setGroupMonitored('g2', true);
    db.setGroupMonitored('g3', false);
  }

  describe('lifecycle and status gating', () => {
    it('start() is a no-op when already started and stop() clears timer cleanly', () => {
      vi.useFakeTimers();
      try {
        const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
        const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

        scheduler.start();
        scheduler.start();
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);

        scheduler.stop();
        scheduler.stop();
        expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not dispatch scheduled ticks when session status is not MONITORING', async () => {
      seedGroups();
      const ev = db.createScheduledEvent({
        title: 'Họp',
        content: 'Họp đầu tuần',
        creatorName: 'Nguyễn Hoàng Hiệp',
        createdSource: 'dashboard',
        targetScope: 'all_monitored',
        recurrence: 'once',
        eventAt: nowMs - 1000,
        nextRunAt: nowMs - 1000
      });

      for (const blockedStatus of ['PAUSED', 'AUTH_REQUIRED', 'LOGIN_OPEN', 'STOPPED'] as RuntimeStatus[]) {
        status = blockedStatus;
        await scheduler.runTickNow();
      }

      expect(sentCalls).toHaveLength(0);
      const unchanged = db.getScheduledEvent(ev.id)!;
      expect(unchanged.enabled).toBe(true);
      expect(unchanged.status).toBe('scheduled');
      expect(db.listEventDeliveries()).toHaveLength(0);
    });

    it('guards runTickNow with tickRunning mutex against overlapping calls', async () => {
      seedGroups();
      db.createScheduledEvent({
        title: '',
        content: 'Thông báo song song',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g1'],
        recurrence: 'once',
        eventAt: nowMs,
        nextRunAt: nowMs
      });

      let resolveSend!: () => void;
      const sendGate = new Promise<void>((resolve) => {
        resolveSend = resolve;
      });

      senderImpl = async (threadId, payload) => {
        sentCalls.push({ threadId, text: payload.text });
        await sendGate;
        return { sent: true };
      };

      const first = scheduler.runTickNow();
      const second = scheduler.runTickNow();
      await second;

      expect(sentCalls).toHaveLength(1);
      resolveSend();
      await first;
      expect(sentCalls).toHaveLength(1);
    });
  });

  describe('scheduled main occurrence and multi-group delay', () => {
    it('dispatches once event to all monitored groups sequentially with inter-group delay and marks completed', async () => {
      seedGroups();
      db.updateSettings({ eventInterGroupDelayMs: 2500 });

      const attPath = path.join(attachmentsDir, '1', 'agenda.txt');
      fs.mkdirSync(path.dirname(attPath), { recursive: true });
      fs.writeFileSync(attPath, 'agenda');

      const ev = db.createScheduledEvent({
        title: 'Họp tuần',
        content: 'Review sprint',
        creatorName: 'Nguyễn Hoàng Hiệp',
        createdSource: 'dashboard',
        targetScope: 'all_monitored',
        recurrence: 'once',
        eventAt: nowMs,
        nextRunAt: nowMs,
        attachments: [{ filePath: attPath, originalName: 'agenda.txt', fileSize: 6 }]
      });

      await scheduler.runTickNow();

      expect(sentCalls).toHaveLength(2);
      expect(sentCalls.map((c) => c.threadId).sort()).toEqual(['g1', 'g2']);
      for (const call of sentCalls) {
        expect(call.text).toContain('Người tạo: Nguyễn Hoàng Hiệp');
        expect(call.text).toContain('Họp tuần');
        expect(call.text).toContain('Review sprint');
        expect(call.attachmentPaths).toEqual([attPath]);
      }
      expect(sleepCalls).toEqual([2500]);

      const updated = db.getScheduledEvent(ev.id)!;
      expect(updated.enabled).toBe(false);
      expect(updated.nextRunAt).toBeNull();
      expect(updated.status).toBe('completed');
      expect(updated.lastRunAt).toBe(nowMs);
      expect(updated.lastError).toBeNull();

      const deliveries = db.listEventDeliveries();
      expect(deliveries).toHaveLength(2);
      expect(deliveries.every((d) => d.status === 'SENT' && d.kind === 'main')).toBe(true);
      expect(emittedEvents.some((e) => e.type === 'event_delivery_logged')).toBe(true);
      expect(emittedEvents.some((e) => e.type === 'events_updated')).toBe(true);
    });

    it('skips already-delivered (eventId, occurrenceKey, threadId) cleanly without duplicate send or unneeded delay', async () => {
      seedGroups();
      db.updateSettings({ eventInterGroupDelayMs: 2500 });
      const ev = db.createScheduledEvent({
        title: '',
        content: 'Nhắc lịch',
        creatorName: 'Lan',
        createdSource: 'dashboard',
        targetScope: 'all_monitored',
        recurrence: 'once',
        eventAt: nowMs,
        nextRunAt: nowMs
      });

      db.recordEventDelivery({
        eventId: ev.id,
        occurrenceKey: `main:${nowMs}`,
        kind: 'main',
        threadId: 'g1',
        groupName: 'Nhóm Một',
        status: 'SENT',
        errorMessage: null
      });

      await scheduler.runTickNow();

      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0].threadId).toBe('g2');
      expect(sleepCalls).toHaveLength(0);
      expect(db.getScheduledEvent(ev.id)!.status).toBe('completed');
    });

    it('marks once event failed when all target group sends fail and stores first error', async () => {
      seedGroups();
      const ev = db.createScheduledEvent({
        title: '',
        content: 'Test lỗi',
        creatorName: 'Lan',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g1', 'g2'],
        recurrence: 'once',
        eventAt: nowMs,
        nextRunAt: nowMs
      });

      senderImpl = async (threadId) => ({
        sent: false,
        error: `Lỗi ở ${threadId}`
      });

      await scheduler.runTickNow();

      const updated = db.getScheduledEvent(ev.id)!;
      expect(updated.enabled).toBe(false);
      expect(updated.nextRunAt).toBeNull();
      expect(updated.status).toBe('failed');
      expect(updated.lastError).toBe('Lỗi ở g1');

      const deliveries = db.listEventDeliveries();
      expect(deliveries).toHaveLength(2);
      expect(deliveries.every((d) => d.status === 'FAILED')).toBe(true);
    });
  });

  describe('advance reminders', () => {
    it('sends advance reminder once before eventAt, then sends main occurrence and resets lastReminderForRunAt for recurring events', async () => {
      seedGroups();
      const eventTime = utc7(2026, 6, 1, 11, 0, 0);
      const ev = db.createScheduledEvent({
        title: 'Standup',
        content: 'Báo cáo tiến độ',
        creatorName: 'Minh Anh',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g1'],
        recurrence: 'daily',
        eventAt: eventTime,
        nextRunAt: eventTime,
        remindBeforeMinutes: 15
      });

      // Before reminder window (10:44)
      nowMs = utc7(2026, 6, 1, 10, 44, 0);
      await scheduler.runTickNow();
      expect(sentCalls).toHaveLength(0);

      // Inside reminder window (10:46)
      nowMs = utc7(2026, 6, 1, 10, 46, 0);
      await scheduler.runTickNow();
      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0].text).toContain('NHẮC SỰ KIỆN TRƯỚC 15 PHÚT');
      expect(sentCalls[0].text).toContain('Người tạo: Minh Anh');
      expect(sentCalls[0].text).toContain('Báo cáo tiến độ');
      expect(db.getScheduledEvent(ev.id)!.lastReminderForRunAt).toBe(eventTime);

      // Tick again at 10:50 -> must NOT send reminder twice
      nowMs = utc7(2026, 6, 1, 10, 50, 0);
      await scheduler.runTickNow();
      expect(sentCalls).toHaveLength(1);

      // At main event time (11:00) -> sends announcement, advances nextRunAt to next day, resets lastReminderForRunAt
      nowMs = eventTime;
      await scheduler.runTickNow();
      expect(sentCalls).toHaveLength(2);
      expect(sentCalls[1].text).toContain('Người tạo: Minh Anh');
      expect(sentCalls[1].text).toContain('Báo cáo tiến độ');

      const afterMain = db.getScheduledEvent(ev.id)!;
      expect(afterMain.nextRunAt).toBe(utc7(2026, 6, 2, 11, 0, 0));
      expect(afterMain.lastReminderForRunAt).toBeNull();
      expect(afterMain.status).toBe('scheduled');
      expect(afterMain.enabled).toBe(true);

      const deliveries = db.listEventDeliveries();
      expect(deliveries.map((d) => d.kind).sort()).toEqual(['main', 'reminder']);
    });

    it('marks stale reminder as handled without sending when reminderAt is older than graceWindowMs', async () => {
      seedGroups();
      const eventTime = utc7(2026, 6, 1, 11, 0, 0);
      const ev = db.createScheduledEvent({
        title: '',
        content: 'Nhắc nhở',
        creatorName: 'Minh Anh',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g1'],
        recurrence: 'once',
        eventAt: eventTime,
        nextRunAt: eventTime,
        remindBeforeMinutes: 30
      });

      // reminderAt is 10:30, graceWindow is 15m -> at 10:50 reminder is stale (>15m) but main is not due yet
      nowMs = utc7(2026, 6, 1, 10, 50, 0);
      await scheduler.runTickNow();

      expect(sentCalls).toHaveLength(0);
      expect(db.getScheduledEvent(ev.id)!.lastReminderForRunAt).toBe(eventTime);
      expect(db.listEventDeliveries()).toHaveLength(0);
    });
  });

  describe('stale grace window policy', () => {
    it('records SKIPPED_MISSED and completes once event missed past graceWindowMs without spamming', async () => {
      seedGroups();
      const missedAt = utc7(2026, 6, 1, 9, 0, 0);
      const ev = db.createScheduledEvent({
        title: '',
        content: 'Quá hạn 1 lần',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'all_monitored',
        recurrence: 'once',
        eventAt: missedAt,
        nextRunAt: missedAt
      });

      // 20 minutes late (> 15m default grace window)
      nowMs = utc7(2026, 6, 1, 9, 20, 0);
      await scheduler.runTickNow();

      expect(sentCalls).toHaveLength(0);
      const updated = db.getScheduledEvent(ev.id)!;
      expect(updated.enabled).toBe(false);
      expect(updated.status).toBe('completed');
      expect(updated.nextRunAt).toBeNull();

      const deliveries = db.listEventDeliveries();
      expect(deliveries).toHaveLength(2);
      expect(deliveries.every((d) => d.status === 'SKIPPED_MISSED' && d.occurrenceKey === `main:${missedAt}`)).toBe(true);
    });

    it('records SKIPPED_MISSED and catches recurring nextRunAt up past now without spamming intermediate occurrences', async () => {
      seedGroups();
      const startAt = utc7(2026, 6, 1, 9, 0, 0);
      const ev = db.createScheduledEvent({
        title: '',
        content: 'Daily catch-up',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g1'],
        recurrence: 'daily',
        eventAt: startAt,
        nextRunAt: startAt,
        remindBeforeMinutes: 15,
        lastReminderForRunAt: startAt
      });

      // Jump 3 days and 30 minutes ahead
      nowMs = utc7(2026, 6, 4, 9, 30, 0);
      await scheduler.runTickNow();

      expect(sentCalls).toHaveLength(0);
      const updated = db.getScheduledEvent(ev.id)!;
      expect(updated.enabled).toBe(true);
      expect(updated.status).toBe('scheduled');
      expect(updated.nextRunAt).toBe(utc7(2026, 6, 5, 9, 0, 0));
      expect(updated.lastReminderForRunAt).toBeNull();

      const deliveries = db.listEventDeliveries();
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0].status).toBe('SKIPPED_MISSED');
      expect(deliveries[0].occurrenceKey).toBe(`main:${startAt}`);
    });
  });

  describe('sendEventNow and deleteEventWithFiles', () => {
    it('sendEventNow works in PAUSED status and preserves future nextRunAt', async () => {
      seedGroups();
      status = 'PAUSED';
      const futureAt = utc7(2026, 6, 10, 20, 0, 0);
      const ev = db.createScheduledEvent({
        title: 'Sự kiện tương lai',
        content: 'Gửi thử nghiệm',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'all_monitored',
        recurrence: 'weekly',
        eventAt: futureAt,
        nextRunAt: futureAt
      });

      const res = await scheduler.sendEventNow(ev.id);

      expect(res).toEqual({ ok: true, sentCount: 2, failedCount: 0 });
      expect(sentCalls).toHaveLength(2);
      expect(sentCalls.every((c) => c.allowWhenPaused === true)).toBe(true);
      expect(sleepCalls).toEqual([2500]);

      const after = db.getScheduledEvent(ev.id)!;
      expect(after.nextRunAt).toBe(futureAt);
      expect(after.enabled).toBe(true);
      expect(after.status).toBe('scheduled');
      expect(after.lastRunAt).toBe(nowMs);

      const deliveries = db.listEventDeliveries();
      expect(deliveries).toHaveLength(2);
      expect(deliveries.every((d) => d.kind === 'manual' && d.occurrenceKey === `manual:${nowMs}`)).toBe(true);
    });

    it('sendEventNow rejects when session status is STOPPED, LOGIN_OPEN, or AUTH_REQUIRED', async () => {
      seedGroups();
      const ev = db.createScheduledEvent({
        title: '',
        content: 'Blocked',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g1'],
        recurrence: 'once',
        eventAt: nowMs + 60_000
      });

      for (const blocked of ['STOPPED', 'LOGIN_OPEN', 'AUTH_REQUIRED'] as RuntimeStatus[]) {
        status = blocked;
        const res = await scheduler.sendEventNow(ev.id);
        expect(res.ok).toBe(false);
        expect(res.sentCount).toBe(0);
        expect(res.error).toBeTruthy();
      }
      expect(sentCalls).toHaveLength(0);
    });

    it('deleteEventWithFiles removes DB record and attachment directory on disk', async () => {
      const ev = db.createScheduledEvent({
        title: 'Xóa',
        content: 'Kèm file',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'all_monitored',
        recurrence: 'once',
        eventAt: nowMs + 60_000
      });

      const eventDir = path.join(attachmentsDir, String(ev.id));
      fs.mkdirSync(eventDir, { recursive: true });
      fs.writeFileSync(path.join(eventDir, 'photo.png'), 'pngdata');
      expect(fs.existsSync(eventDir)).toBe(true);

      const deleted = await scheduler.deleteEventWithFiles(ev.id);
      expect(deleted).toBe(true);
      expect(db.getScheduledEvent(ev.id)).toBeNull();
      expect(fs.existsSync(eventDir)).toBe(false);
      expect(emittedEvents.some((e) => e.type === 'events_updated')).toBe(true);

      expect(await scheduler.deleteEventWithFiles(ev.id)).toBe(false);
    });
  });

  describe('handleIncomingChatMessage', () => {
    beforeEach(() => {
      seedGroups();
      db.updateSettings({ botName: 'Nick Phụ Bot', eventCommandsEnabled: true });
    });

    it('ignores self messages and ignores all commands when eventCommandsEnabled is false', async () => {
      const selfHandled = await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Nick Phụ Bot',
        senderKey: 'bot.1',
        isSelf: true,
        textContent: '@Nick Phụ Bot /event help'
      });
      expect(selfHandled).toBe(false);
      expect(sentCalls).toHaveLength(0);

      db.updateSettings({ eventCommandsEnabled: false });
      const disabledHandled = await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Nguyễn Hoàng Hiệp',
        senderKey: 'u.1',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event 20:00 | Họp nhóm'
      });
      expect(disabledHandled).toBe(false);
      expect(sentCalls).toHaveLength(0);
      expect(db.listScheduledEvents()).toHaveLength(0);
    });

    it('enforces 3-second per-sender per-thread cooldown', async () => {
      const first = await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Lan',
        senderKey: 'u.lan',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event help'
      });
      expect(first).toBe(true);
      expect(sentCalls).toHaveLength(1);

      // +1s -> within 3000ms cooldown -> returns true without executing
      nowMs += 1000;
      const second = await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Lan',
        senderKey: 'u.lan',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event 21:00 | Spam'
      });
      expect(second).toBe(true);
      expect(sentCalls).toHaveLength(1);
      expect(db.listScheduledEvents()).toHaveLength(0);

      // Same user in different thread g2 IS allowed immediately
      const otherThread = await scheduler.handleIncomingChatMessage({
        threadId: 'g2',
        senderName: 'Lan',
        senderKey: 'u.lan',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event help'
      });
      expect(otherThread).toBe(true);
      expect(sentCalls).toHaveLength(2);

      // After 3000ms in g1 -> allowed again
      nowMs += 2000;
      const afterCooldown = await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Lan',
        senderKey: 'u.lan',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event help'
      });
      expect(afterCooldown).toBe(true);
      expect(sentCalls).toHaveLength(3);
    });

    it('creates scheduled event from chat with upgraded full creator name and replies confirmation', async () => {
      db.saveCachedMessage(
        {
          localMsgId: 'msg-full-name',
          threadId: 'g1',
          senderName: 'Nguyễn Hoàng Hiệp',
          senderKey: 'u.hiep',
          isSelf: false,
          textContent: 'hi',
          hasOversizedMedia: false,
          unsendHandled: false,
          createdAt: nowMs - 10_000
        },
        []
      );

      const handled = await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Hiệp',
        senderKey: 'u.hiep',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event 20:00 10/12/2026 --remind=15m | Tổng kết dự án'
      });

      expect(handled).toBe(true);
      const events = db.listScheduledEvents();
      expect(events).toHaveLength(1);
      const created = events[0];
      expect(created.creatorName).toBe('Nguyễn Hoàng Hiệp');
      expect(created.creatorKey).toBe('u.hiep');
      expect(created.createdSource).toBe('chat');
      expect(created.originThreadId).toBe('g1');
      expect(created.targetScope).toBe('specific');
      expect(created.targetThreadIds).toEqual(['g1']);
      expect(created.remindBeforeMinutes).toBe(15);
      expect(created.eventAt).toBe(utc7(2026, 12, 10, 20, 0, 0));
      expect(created.nextRunAt).toBe(utc7(2026, 12, 10, 20, 0, 0));

      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0].threadId).toBe('g1');
      expect(sentCalls[0].text).toContain(`#${created.id}`);
      expect(sentCalls[0].text).toContain('Người tạo: Nguyễn Hoàng Hiệp');
      expect(sentCalls[0].text).toContain('20:00 10/12/2026');
      expect(sentCalls[0].text).toContain('Tổng kết dự án');
    });

    it('executes --all now immediately across all monitored groups without double-posting in origin group', async () => {
      const handled = await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Nguyễn Hoàng Hiệp',
        senderKey: 'u.hiep',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event --all now | Họp gấp 18h'
      });

      expect(handled).toBe(true);

      // Should send announcement ONCE to g1 and ONCE to g2 (no extra confirmation message in g1)
      expect(sentCalls).toHaveLength(2);
      expect(sentCalls.map((c) => c.threadId).sort()).toEqual(['g1', 'g2']);
      expect(sentCalls[0].text).toContain('Người tạo: Nguyễn Hoàng Hiệp');
      expect(sentCalls[0].text).toContain('Họp gấp 18h');

      const [ev] = db.listScheduledEvents();
      expect(ev.targetScope).toBe('all_monitored');
      expect(ev.enabled).toBe(false);
      expect(ev.nextRunAt).toBeNull();
      expect(ev.status).toBe('completed');
    });

    it('handles list, cancel (with scope authorization), help, and error commands', async () => {
      const evForG1 = db.createScheduledEvent({
        title: '',
        content: 'Họp riêng G1',
        creatorName: 'Nguyễn Hoàng Hiệp',
        createdSource: 'chat',
        originThreadId: 'g1',
        targetScope: 'specific',
        targetThreadIds: ['g1'],
        recurrence: 'once',
        eventAt: utc7(2026, 6, 2, 19, 0, 0)
      });
      const evForG2Only = db.createScheduledEvent({
        title: '',
        content: 'Họp riêng G2',
        creatorName: 'Lan',
        createdSource: 'chat',
        originThreadId: 'g2',
        targetScope: 'specific',
        targetThreadIds: ['g2'],
        recurrence: 'once',
        eventAt: utc7(2026, 6, 2, 20, 0, 0)
      });

      // list in g1
      await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Hiệp',
        senderKey: 'u.1',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event list'
      });
      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0].text).toContain(`#${evForG1.id}`);
      expect(sentCalls[0].text).toContain('19:00 02/06/2026');
      expect(sentCalls[0].text).toContain('Nguyễn Hoàng Hiệp');
      expect(sentCalls[0].text).not.toContain(`#${evForG2Only.id}`);

      // help in g1 (advance past cooldown)
      nowMs += 4000;
      await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Hiệp',
        senderKey: 'u.1',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event help'
      });
      expect(sentCalls).toHaveLength(2);
      expect(sentCalls[1].text).toContain('--all');
      expect(sentCalls[1].text).toContain('now');

      // cancel g2-only event from g1 -> rejected
      nowMs += 4000;
      await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Hiệp',
        senderKey: 'u.1',
        isSelf: false,
        textContent: `@Nick Phụ Bot /event cancel #${evForG2Only.id}`
      });
      expect(sentCalls).toHaveLength(3);
      expect(db.getScheduledEvent(evForG2Only.id)).not.toBeNull();

      // cancel g1 event from g1 -> deleted
      nowMs += 4000;
      await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Hiệp',
        senderKey: 'u.1',
        isSelf: false,
        textContent: `@Nick Phụ Bot /event cancel #${evForG1.id}`
      });
      expect(sentCalls).toHaveLength(4);
      expect(sentCalls[3].text).toContain(`#${evForG1.id}`);
      expect(sentCalls[3].text).toContain('Hiệp');
      expect(db.getScheduledEvent(evForG1.id)).toBeNull();

      // invalid syntax -> friendly error reply
      nowMs += 4000;
      await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Hiệp',
        senderKey: 'u.1',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event không có dấu gạch dọc'
      });
      expect(sentCalls).toHaveLength(5);
    });

    it('creates scheduled --all event with monitored count in reply and supports --daily now recurring immediate broadcast', async () => {
      await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Nguyễn Hoàng Hiệp',
        senderKey: 'u.hiep',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event --all 20:00 10/12/2026 | Thông báo chung'
      });

      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0].text).toContain('2 nhóm');
      expect(sentCalls[0].text).toContain('Người tạo: Nguyễn Hoàng Hiệp');

      nowMs += 4000;
      await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Nguyễn Hoàng Hiệp',
        senderKey: 'u.hiep',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event --all --daily now | Điểm danh sáng'
      });

      // Sent to g1 and g2 immediately (no extra confirmation reply)
      expect(sentCalls).toHaveLength(3);
      const events = db.listScheduledEvents();
      const dailyEv = events.find((e) => e.content === 'Điểm danh sáng')!;
      expect(dailyEv.targetScope).toBe('all_monitored');
      expect(dailyEv.enabled).toBe(true);
      expect(dailyEv.status).toBe('scheduled');
      expect(dailyEv.nextRunAt).toBe(nowMs + 24 * 60 * 60 * 1000);
    });
  });

  describe('resilience and edge cases', () => {
    it('handles thrown sender errors gracefully without stopping subsequent groups', async () => {
      seedGroups();
      const ev = db.createScheduledEvent({
        title: '',
        content: 'Gửi đa nhóm có lỗi',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g1', 'g2'],
        recurrence: 'once',
        eventAt: nowMs,
        nextRunAt: nowMs
      });

      senderImpl = async (threadId, payload) => {
        if (threadId === 'g1') {
          throw new Error('Playwright target closed');
        }
        sentCalls.push({ threadId, text: payload.text });
        return { sent: true };
      };

      await scheduler.runTickNow();

      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0].threadId).toBe('g2');
      const updated = db.getScheduledEvent(ev.id)!;
      expect(updated.status).toBe('completed');
      expect(updated.lastError).toBe('Playwright target closed');
      const deliveries = db.listEventDeliveries();
      expect(deliveries.find((d) => d.threadId === 'g1')?.status).toBe('FAILED');
      expect(deliveries.find((d) => d.threadId === 'g2')?.status).toBe('SENT');
    });

    it('stops safely if event is deleted mid-sleep during multi-group dispatch', async () => {
      seedGroups();
      db.updateSettings({ eventInterGroupDelayMs: 1000 });
      const ev = db.createScheduledEvent({
        title: '',
        content: 'Bị xóa giữa chừng',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g1', 'g2'],
        recurrence: 'once',
        eventAt: nowMs,
        nextRunAt: nowMs
      });

      const localScheduler = new EventSchedulerService({
        db,
        getSessionStatus: () => status,
        sender,
        eventAttachmentsDir: attachmentsDir,
        onEvent: (e) => emittedEvents.push(e),
        nowFn: () => nowMs,
        sleepFn: async () => {
          await localScheduler.deleteEventWithFiles(ev.id);
        }
      });

      await expect(localScheduler.runTickNow()).resolves.toBeUndefined();
      expect(sentCalls).toHaveLength(1);
      expect(db.getScheduledEvent(ev.id)).toBeNull();
    });

    it('pauses mid-dispatch cleanly when session leaves MONITORING and resumes remaining group without duplicate send', async () => {
      seedGroups();
      db.updateSettings({ eventInterGroupDelayMs: 1000 });
      const ev = db.createScheduledEvent({
        title: '',
        content: 'Tạm dừng giữa chừng',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g1', 'g2'],
        recurrence: 'once',
        eventAt: nowMs,
        nextRunAt: nowMs
      });

      const localScheduler = new EventSchedulerService({
        db,
        getSessionStatus: () => status,
        sender,
        eventAttachmentsDir: attachmentsDir,
        onEvent: (e) => emittedEvents.push(e),
        nowFn: () => nowMs,
        sleepFn: async () => {
          status = 'PAUSED';
        }
      });

      await localScheduler.runTickNow();
      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0].threadId).toBe('g1');

      const midEvent = db.getScheduledEvent(ev.id)!;
      expect(midEvent.enabled).toBe(true);
      expect(midEvent.nextRunAt).toBe(nowMs);
      expect(midEvent.status).toBe('scheduled');

      // Resume MONITORING within grace window -> only g2 is sent
      status = 'MONITORING';
      nowMs += 30_000;
      await localScheduler.runTickNow();
      expect(sentCalls).toHaveLength(2);
      expect(sentCalls[1].threadId).toBe('g2');
      expect(db.getScheduledEvent(ev.id)!.status).toBe('completed');
    });

    it('records SKIPPED_MISSED placeholder when missed once event has zero resolved target groups', async () => {
      const missedAt = utc7(2026, 6, 1, 8, 0, 0);
      const ev = db.createScheduledEvent({
        title: '',
        content: 'Không có nhóm',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        originThreadId: 'g-origin',
        targetScope: 'all_monitored',
        recurrence: 'once',
        eventAt: missedAt,
        nextRunAt: missedAt
      });

      nowMs = utc7(2026, 6, 1, 9, 0, 0);
      await scheduler.runTickNow();

      const deliveries = db.listEventDeliveries();
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0].status).toBe('SKIPPED_MISSED');
      expect(deliveries[0].threadId).toBe('g-origin');
      expect(db.getScheduledEvent(ev.id)!.status).toBe('completed');
    });

    it('preserves monthly anchor day-of-month (31st) after February 28 on both run and missed catch-up', async () => {
      seedGroups();
      const jan31 = utc7(2026, 1, 31, 9, 0, 0);
      const feb28 = utc7(2026, 2, 28, 9, 0, 0);
      const mar31 = utc7(2026, 3, 31, 9, 0, 0);

      const evNormal = db.createScheduledEvent({
        title: '',
        content: 'Báo cáo cuối tháng',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g1'],
        recurrence: 'monthly',
        eventAt: jan31,
        nextRunAt: feb28
      });

      const evMissed = db.createScheduledEvent({
        title: '',
        content: 'Báo cáo cuối tháng bị trễ',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g2'],
        recurrence: 'monthly',
        eventAt: jan31,
        nextRunAt: feb28
      });

      // Normal execution on Feb 28 -> advances to Mar 31 (not Mar 28)
      nowMs = feb28;
      await scheduler.runTickNow();
      expect(db.getScheduledEvent(evNormal.id)!.nextRunAt).toBe(mar31);

      // Missed catch-up on Feb 28 (1h late) -> advances to Mar 31 (not Mar 28)
      nowMs = feb28 + 60 * 60 * 1000;
      await scheduler.runTickNow();
      expect(db.getScheduledEvent(evMissed.id)!.nextRunAt).toBe(mar31);
    });

    it('marks immediate once event failed and emits events_updated when session is not ready (direct & chat now)', async () => {
      seedGroups();
      db.updateSettings({ botName: 'Nick Phụ Bot', eventCommandsEnabled: true });
      status = 'STOPPED';

      const directOnce = db.createScheduledEvent({
        title: '',
        content: 'Gửi ngay khi dừng',
        creatorName: 'Admin',
        createdSource: 'dashboard',
        targetScope: 'specific',
        targetThreadIds: ['g1'],
        recurrence: 'once',
        eventAt: nowMs,
        nextRunAt: null,
        enabled: false,
        status: 'running'
      });

      emittedEvents.length = 0;
      const res = await scheduler.sendEventNow(directOnce.id, { markCompletedIfOnce: true });
      expect(res).toEqual({
        ok: false,
        sentCount: 0,
        failedCount: 0,
        error: 'Phiên Messenger chưa sẵn sàng để gửi thông báo.'
      });

      const afterDirect = db.getScheduledEvent(directOnce.id)!;
      expect(afterDirect.enabled).toBe(false);
      expect(afterDirect.status).toBe('failed');
      expect(afterDirect.nextRunAt).toBeNull();
      expect(afterDirect.lastError).toBe('Phiên Messenger chưa sẵn sàng để gửi thông báo.');
      expect(emittedEvents.some((e) => e.type === 'events_updated')).toBe(true);

      // Chat `now` command while session is AUTH_REQUIRED must not leave orphan 'running' row
      status = 'AUTH_REQUIRED';
      const handled = await scheduler.handleIncomingChatMessage({
        threadId: 'g1',
        senderName: 'Lan',
        senderKey: 'u.lan',
        isSelf: false,
        textContent: '@Nick Phụ Bot /event now | Thông báo khẩn'
      });
      expect(handled).toBe(true);
      const chatCreated = db.listScheduledEvents().find((e) => e.content === 'Thông báo khẩn')!;
      expect(chatCreated.enabled).toBe(false);
      expect(chatCreated.status).toBe('failed');
      expect(chatCreated.nextRunAt).toBeNull();
      expect(chatCreated.lastError).toBe('Phiên Messenger chưa sẵn sàng để gửi thông báo.');
    });
  });
});
