import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { EventSchedulerService } from '../../src/core/event-scheduler.js';
import { TabActionLock } from '../../src/core/tab-action-lock.js';
import { startApplication } from '../../src/index.js';
import { MediaDownloader } from '../../src/messenger/media-downloader.js';
import { MqttBotEngine } from '../../src/messenger/mqtt-bot-engine.js';
import type {
  FcaCookieEntry,
  MessengerApiClient,
  MessengerTransport,
  MqttIncomingEvent,
  MqttThreadSummary
} from '../../src/messenger/mqtt-types.js';
import { SessionManager } from '../../src/messenger/session-manager.js';
import { createAppServer } from '../../src/server/app-server.js';
import type {
  AppSettings,
  EventDeliveryLog,
  GroupRecord,
  ScheduledEvent,
  WsServerEvent
} from '../../src/shared/types.js';
import { CacheCleaner } from '../../src/storage/cache-cleaner.js';
import { AppDatabase } from '../../src/storage/database.js';
import {
  datetimeLocalUtc7ToEpochMs,
  epochMsToDatetimeLocalUtc7,
  EventsView
} from '../../src/ui/views/EventsView.js';
import { LogsSettingsView } from '../../src/ui/views/LogsSettingsView.js';

const MOCK_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

const BOT_UID = '100099001122';

function createValidAppStateJson(uid = BOT_UID): string {
  return JSON.stringify([
    { key: 'c_user', value: uid, domain: '.facebook.com', path: '/' },
    { key: 'xs', value: 'xs_event_e2e_token', domain: '.facebook.com', path: '/' }
  ]);
}

interface CapturedSentMessage {
  threadId: string;
  body?: string;
  sticker?: string;
  attachmentPaths?: string[];
  attachmentFiles: Array<{ name: string; bytes: Buffer }>;
  timestamp: number;
}

function createFakeMqttHarness() {
  const sentMessages: CapturedSentMessage[] = [];
  let onEventCb: ((ev: MqttIncomingEvent) => void) | null = null;
  let onErrorCb: ((err: Error) => void) | null = null;

  const userNames: Record<string, string> = {
    [BOT_UID]: 'Nick Phụ Bot',
    '1000111222': 'Nguyễn Hoàng Hiệp',
    '1000222333': 'Trần Minh Quân',
    '1000333444': 'Lê Văn Hùng'
  };

  const threads: MqttThreadSummary[] = [
    { threadId: '5001', name: 'Nhóm Test 1', isGroup: true, avatarUrl: null },
    { threadId: '5002', name: 'Nhóm Test 2', isGroup: true, avatarUrl: null },
    { threadId: '5003', name: 'Nhóm Ngoài 3', isGroup: true, avatarUrl: null }
  ];

  const client: MessengerApiClient = {
    getCurrentUserId: () => BOT_UID,
    getUserInfo: async (ids) => {
      const out: Record<string, { name: string }> = {};
      for (const id of ids) {
        out[id] = { name: userNames[id] ?? `User ${id}` };
      }
      return out;
    },
    getThreadList: async () => [...threads],
    sendMessage: async (threadId, payload) => {
      const attachmentFiles = (payload.attachmentPaths ?? []).map((filePath) => ({
        name: path.basename(filePath),
        bytes: fs.readFileSync(filePath)
      }));
      sentMessages.push({
        threadId,
        body: payload.body,
        sticker: payload.sticker,
        attachmentPaths: payload.attachmentPaths ? [...payload.attachmentPaths] : undefined,
        attachmentFiles,
        timestamp: Date.now()
      });
      return { messageId: `mid.$bot_${sentMessages.length}` };
    },
    getAppState: () => JSON.parse(createValidAppStateJson()) as FcaCookieEntry[],
    listen: (onEvent, onError) => {
      onEventCb = onEvent;
      onErrorCb = onError;
      return () => {
        if (onEventCb === onEvent) onEventCb = null;
        if (onErrorCb === onError) onErrorCb = null;
      };
    },
    disconnect: async () => {
      onEventCb = null;
      onErrorCb = null;
    }
  };

  const transport: MessengerTransport = {
    connect: vi.fn(async () => client)
  };

  return {
    transport,
    client,
    emitMessage: (msg: Omit<Extract<MqttIncomingEvent, { type: 'message' }>, 'type' | 'timestampMs'> & { timestampMs?: number }) => {
      onEventCb?.({
        type: 'message',
        timestampMs: msg.timestampMs ?? Date.now(),
        ...msg
      });
    },
    emitUnsend: (ev: Omit<Extract<MqttIncomingEvent, { type: 'message_unsend' }>, 'type' | 'deletionTimestampMs'> & { deletionTimestampMs?: number }) => {
      onEventCb?.({
        type: 'message_unsend',
        deletionTimestampMs: ev.deletionTimestampMs ?? Date.now(),
        ...ev
      });
    },
    emitError: (err: Error) => onErrorCb?.(err),
    getSentMessages: (threadId?: string) =>
      threadId ? sentMessages.filter((m) => m.threadId === threadId) : [...sentMessages]
  };
}

describe('Event Bot E2E Integration (MQTT + libSQL)', () => {
  const tempRoots: string[] = [];

  function createTempRoot(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        v8.setFlagsFromString('--expose_gc');
        const gc = vm.runInNewContext('gc') as () => void;
        gc();
        await new Promise((r) => setTimeout(r, 40));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });

  it('boots via startApplication, persists Turso event blobs, recovers after simulated Render /tmp wipe on send-now, and cleans up on DELETE', async () => {
    const tempRoot = createTempRoot('au-event-boot-');
    const dataDir = path.join(tempRoot, 'app-data');
    const mqtt = createFakeMqttHarness();

    const app = await startApplication({
      dataDir,
      port: 0,
      headlessOnly: true,
      autoResumeSession: false,
      transport: mqtt.transport,
      minSendDelayMs: 0
    });

    const wsClient = new WebSocket(`${app.dashboardUrl.replace(/^http/, 'ws')}/ws`);
    const wsEvents: WsServerEvent[] = [];
    wsClient.on('message', (data) => {
      wsEvents.push(JSON.parse(data.toString()) as WsServerEvent);
    });

    try {
      const eventAttachmentsDir = path.join(dataDir, 'event-attachments');
      expect(fs.existsSync(eventAttachmentsDir)).toBe(true);

      // 1. Before session login, send-now reports session not ready (scheduler is wired, not 503)
      const preCreateRes = await fetch(`${app.dashboardUrl}/api/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Kiểm tra wiring',
          content: 'Kiểm tra đường dẫn file đính kèm và EventSchedulerService',
          creatorName: 'Nguyễn Hoàng Hiệp',
          targetScope: 'all_monitored',
          recurrence: 'once',
          eventAt: Date.now() + 3_600_000,
          uploads: [
            {
              fileName: 'boot-check.png',
              base64Data: MOCK_PNG.toString('base64')
            }
          ]
        })
      });
      expect(preCreateRes.status).toBe(201);
      const preCreated = (await preCreateRes.json()) as {
        event: { id: number; attachments: Array<{ filePath: string }> };
      };
      const savedPath = path.resolve(preCreated.event.attachments[0].filePath);
      expect(savedPath.startsWith(path.resolve(eventAttachmentsDir) + path.sep)).toBe(true);
      expect(fs.existsSync(savedPath)).toBe(true);

      const preSendNowRes = await fetch(
        `${app.dashboardUrl}/api/events/${preCreated.event.id}/send-now`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}'
        }
      );
      expect(preSendNowRes.status).toBe(200);
      const preSendNowJson = (await preSendNowRes.json()) as {
        ok: boolean;
        result: { ok: boolean; error?: string };
      };
      expect(preSendNowJson.ok).toBe(false);
      expect(preSendNowJson.result.error).toContain('Phiên Messenger chưa sẵn sàng');

      const delPreRes = await fetch(`${app.dashboardUrl}/api/events/${preCreated.event.id}`, {
        method: 'DELETE'
      });
      expect(delPreRes.status).toBe(200);
      expect(fs.existsSync(path.join(eventAttachmentsDir, String(preCreated.event.id)))).toBe(false);

      // 2. Connect MQTT via AppState, scan groups, create event for unmonitored 5003 with PNG
      const loginRes = await fetch(`${app.dashboardUrl}/api/session/appstate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appStateJson: createValidAppStateJson() })
      });
      expect(loginRes.status).toBe(200);
      expect((await loginRes.json()).status).toBe('MONITORING');

      const scanRes = await fetch(`${app.dashboardUrl}/api/groups/scan`, { method: 'POST' });
      expect(scanRes.status).toBe(200);
      expect((await scanRes.json()).groups).toHaveLength(3);

      const createRes = await fetch(`${app.dashboardUrl}/api/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Thông báo nhóm ngoài',
          content: 'Mời tham gia buổi họp riêng nhóm 5003',
          creatorName: 'Trần Quản Lý',
          targetScope: 'specific',
          targetThreadIds: ['5003'],
          recurrence: 'once',
          eventAt: Date.now() + 86_400_000,
          uploads: [
            {
              fileName: 'poster-5003.png',
              base64Data: `data:image/png;base64,${MOCK_PNG.toString('base64')}`
            }
          ]
        })
      });
      expect(createRes.status).toBe(201);
      const createdEvent = (await createRes.json()).event as {
        id: number;
        attachments: Array<{ filePath: string }>;
      };
      expect(fs.existsSync(createdEvent.attachments[0].filePath)).toBe(true);

      // 3. Simulate Render /tmp wipe -> disk attachment is completely gone
      fs.rmSync(eventAttachmentsDir, { recursive: true, force: true });
      expect(fs.existsSync(createdEvent.attachments[0].filePath)).toBe(false);

      // 4. send-now re-materializes blob from SQLite/Turso and delivers via MQTT cleanly
      const sendNowRes = await fetch(
        `${app.dashboardUrl}/api/events/${createdEvent.id}/send-now`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}'
        }
      );
      expect(sendNowRes.status).toBe(200);
      const sendNowJson = (await sendNowRes.json()) as {
        ok: boolean;
        result: { ok: boolean; sentCount: number; failedCount: number };
      };
      expect(sendNowJson.ok).toBe(true);
      expect(sendNowJson.result).toMatchObject({ ok: true, sentCount: 1, failedCount: 0 });

      const sent5003 = mqtt.getSentMessages('5003');
      expect(sent5003).toHaveLength(1);
      expect(sent5003[0].body).toContain('Trần Quản Lý');
      expect(sent5003[0].body).toContain('Mời tham gia buổi họp riêng nhóm 5003');
      expect(sent5003[0].attachmentFiles).toHaveLength(1);
      expect(sent5003[0].attachmentFiles[0].name).toBe('poster-5003.png');
      expect(sent5003[0].attachmentFiles[0].bytes.equals(MOCK_PNG)).toBe(true);
      expect(fs.existsSync(createdEvent.attachments[0].filePath)).toBe(true);

      await vi.waitFor(() => {
        expect(wsEvents.some((ev) => ev.type === 'events_updated')).toBe(true);
        expect(
          wsEvents.some(
            (ev) =>
              ev.type === 'event_delivery_logged' &&
              ev.entry.eventId === createdEvent.id &&
              ev.entry.threadId === '5003' &&
              ev.entry.status === 'SENT'
          )
        ).toBe(true);
      });

      const delRes = await fetch(`${app.dashboardUrl}/api/events/${createdEvent.id}`, {
        method: 'DELETE'
      });
      expect(delRes.status).toBe(200);
      expect(fs.existsSync(path.join(eventAttachmentsDir, String(createdEvent.id)))).toBe(false);
    } finally {
      wsClient.terminate();
      await app.shutdown();
    }
  });

  it('executes @bot /event chat commands, botCommandsEnabled toggle, self-loop guard, and concurrent anti-unsend + event dispatch end-to-end via startApplication', async () => {
    const tempRoot = createTempRoot('au-event-mqtt-e2e-');
    const dataDir = path.join(tempRoot, 'app-data');
    const mqtt = createFakeMqttHarness();

    const app = await startApplication({
      dataDir,
      port: 0,
      headlessOnly: true,
      transport: mqtt.transport,
      fbAppStateJson: createValidAppStateJson(),
      minSendDelayMs: 0
    });

    const wsClient = new WebSocket(`${app.dashboardUrl.replace(/^http/, 'ws')}/ws`);
    const wsEvents: WsServerEvent[] = [];
    wsClient.on('message', (data) => {
      wsEvents.push(JSON.parse(data.toString()) as WsServerEvent);
    });

    try {
      await vi.waitFor(async () => {
        const health = await (await fetch(`${app.dashboardUrl}/health`)).json();
        expect(health.status).toBe('MONITORING');
      });

      await fetch(`${app.dashboardUrl}/api/groups/scan`, { method: 'POST' });
      await fetch(`${app.dashboardUrl}/api/groups/5001`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ isMonitored: true })
      });
      await fetch(`${app.dashboardUrl}/api/groups/5002`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ isMonitored: true })
      });
      await fetch(`${app.dashboardUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ eventInterGroupDelayMs: 1000 })
      });

      // --- Scenario 1: @Nick Phụ Bot /event --all now | Họp gấp 18h -> BOTH 5001 & 5002, NOT 5003 ---
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$ev_s1',
        senderId: '1000111222',
        body: '@Nick Phụ Bot /event --all now | Họp gấp 18h',
        attachments: []
      });

      await vi.waitFor(
        () => {
          const sent5001 = mqtt.getSentMessages('5001');
          const sent5002 = mqtt.getSentMessages('5002');
          expect(sent5001.length).toBeGreaterThanOrEqual(1);
          expect(sent5002.length).toBeGreaterThanOrEqual(1);
          expect(sent5001[0].body).toContain('Nguyễn Hoàng Hiệp');
          expect(sent5001[0].body).toContain('Họp gấp 18h');
          expect(sent5002[0].body).toContain('Nguyễn Hoàng Hiệp');
          expect(sent5002[0].body).toContain('Họp gấp 18h');
        },
        { timeout: 10_000 }
      );
      expect(mqtt.getSentMessages('5003')).toHaveLength(0);

      // Confirm zero self-trigger loop when bot's own UID emits /event syntax
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$ev_self_loop_guard',
        senderId: BOT_UID,
        body: '@Nick Phụ Bot /event --all now | Tin tự gửi không được kích hoạt lại',
        attachments: []
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(mqtt.getSentMessages('5001')).toHaveLength(1);
      expect(mqtt.getSentMessages('5002')).toHaveLength(1);
      const eventsAfterS1 = await (await fetch(`${app.dashboardUrl}/api/events`)).json();
      expect(eventsAfterS1.events).toHaveLength(1);

      // --- Per-group botCommandsEnabled toggle ---
      await fetch(`${app.dashboardUrl}/api/groups/5002`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ botCommandsEnabled: false })
      });
      mqtt.emitMessage({
        threadId: '5002',
        messageId: 'mid.$ev_disabled_cmd',
        senderId: '1000111222',
        body: '@Nick Phụ Bot /event list',
        attachments: []
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(mqtt.getSentMessages('5002')).toHaveLength(1);

      await fetch(`${app.dashboardUrl}/api/groups/5002`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ botCommandsEnabled: true })
      });

      // --- Scenario 2: @Nick Phụ Bot /event 20:00 10/12/2027 | Tổng kết dự án -> reply #ID, list, cancel ---
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$ev_s2_create',
        senderId: '1000222333',
        body: '@Nick Phụ Bot /event 20:00 10/12/2027 | Tổng kết dự án',
        attachments: []
      });

      await vi.waitFor(() => {
        const sent5001 = mqtt.getSentMessages('5001');
        expect(sent5001).toHaveLength(2);
        expect(sent5001[1].body).toMatch(/#\d+/);
        expect(sent5001[1].body).toContain('Trần Minh Quân');
        expect(sent5001[1].body).toContain('Tổng kết dự án');
      });

      const listAfterCreate = await (await fetch(`${app.dashboardUrl}/api/events`)).json();
      const scheduledEvent = listAfterCreate.events.find(
        (e: { content: string }) => e.content === 'Tổng kết dự án'
      );
      expect(scheduledEvent).toBeDefined();
      expect(scheduledEvent.status).toBe('scheduled');

      // Wait briefly beyond command cooldown (3s default -> or send from different sender / wait; wait: cooldown is per sender+thread 3000ms!)
      // Use a second sender UID in 5001 for immediate list, then another sender or wait 3.1s for cancel, OR test cooldown with second user '1000333444'
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$ev_s2_list',
        senderId: '1000333444',
        body: '@Nick Phụ Bot /event list',
        attachments: []
      });

      await vi.waitFor(() => {
        const sent5001 = mqtt.getSentMessages('5001');
        expect(sent5001).toHaveLength(3);
        expect(sent5001[2].body).toContain(`#${scheduledEvent.id}`);
        expect(sent5001[2].body).toContain('Tổng kết dự án');
      });

      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$ev_s2_cancel',
        senderId: '1000555666',
        body: `@Nick Phụ Bot /event cancel ${scheduledEvent.id}`,
        attachments: []
      });

      await vi.waitFor(() => {
        const sent5001 = mqtt.getSentMessages('5001');
        expect(sent5001).toHaveLength(4);
        expect(sent5001[3].body).toContain(`#${scheduledEvent.id}`);
        expect(sent5001[3].body).toContain('Đã hủy sự kiện');
      });

      const listAfterCancel = await (await fetch(`${app.dashboardUrl}/api/events`)).json();
      expect(
        listAfterCancel.events.some((e: { id: number }) => e.id === scheduledEvent.id)
      ).toBe(false);

      // --- Scenario 4: Concurrent Anti-Unsend + Event Broadcast on 5001 ---
      const concurrentEventRes = await fetch(`${app.dashboardUrl}/api/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Lịch đồng thời',
          content: 'Phát thông báo giữa lúc thu hồi',
          creatorName: 'Nguyễn Hoàng Hiệp',
          targetScope: 'specific',
          targetThreadIds: ['5001'],
          recurrence: 'once',
          eventAt: Date.now() + 86_400_000
        })
      });
      expect(concurrentEventRes.status).toBe(201);
      const concurrentEventId = (await concurrentEventRes.json()).event.id as number;

      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$concurrent_unsend',
        senderId: '1000333444',
        body: 'Tin nhắn quan trọng cần giữ',
        attachments: []
      });

      await vi.waitFor(async () => {
        const sendersRes = await (await fetch(`${app.dashboardUrl}/api/recent-senders`)).json();
        expect(
          sendersRes.senders.some((s: { senderName: string }) => s.senderName === 'Lê Văn Hùng')
        ).toBe(true);
      });

      const countBefore = mqtt.getSentMessages('5001').length;

      const [concurrentSendRes] = await Promise.all([
        fetch(`${app.dashboardUrl}/api/events/${concurrentEventId}/send-now`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}'
        }),
        Promise.resolve().then(() => {
          mqtt.emitUnsend({
            threadId: '5001',
            messageId: 'mid.$concurrent_unsend',
            senderId: '1000333444'
          });
        })
      ]);
      expect(concurrentSendRes.status).toBe(200);
      expect((await concurrentSendRes.json()).ok).toBe(true);

      await vi.waitFor(() => {
        expect(mqtt.getSentMessages('5001')).toHaveLength(countBefore + 2);
      });

      const twoNewTexts = mqtt
        .getSentMessages('5001')
        .slice(countBefore)
        .map((m) => m.body ?? '');

      const announcementMsg = twoNewTexts.find((t) => t.includes('Phát thông báo giữa lúc thu hồi'));
      const unsendMsg = twoNewTexts.find((t) =>
        t.includes('[Lê Văn Hùng] vừa thu hồi: Tin nhắn quan trọng cần giữ')
      );

      expect(announcementMsg).toBeDefined();
      expect(announcementMsg).toContain('Nguyễn Hoàng Hiệp');
      expect(announcementMsg).not.toContain('vừa thu hồi');
      expect(unsendMsg).toBe('[Lê Văn Hùng] vừa thu hồi: Tin nhắn quan trọng cần giữ');

      await vi.waitFor(() => {
        expect(
          wsEvents.some((ev) => ev.type === 'events_updated') &&
            wsEvents.some((ev) => ev.type === 'event_delivery_logged')
        ).toBe(true);
      });
    } finally {
      wsClient.terminate();
      await app.shutdown();
    }
  }, 30_000);

  it('delivers advance reminders and recurring daily events with Turso blob restoration after /tmp wipe', async () => {
    const tempRoot = createTempRoot('au-event-recurring-');
    const mediaCacheDir = path.join(tempRoot, 'media-cache');
    const eventAttachmentsDir = path.join(tempRoot, 'event-attachments');
    fs.mkdirSync(mediaCacheDir, { recursive: true });
    fs.mkdirSync(eventAttachmentsDir, { recursive: true });

    const db = await AppDatabase.open(':memory:');
    const mqtt = createFakeMqttHarness();
    const cacheCleaner = new CacheCleaner(db, mediaCacheDir);
    const actionLock = new TabActionLock();
    const downloader = new MediaDownloader({ mediaCacheDir });

    let nowMs = Date.UTC(2027, 11, 10, 12, 40, 0, 0); // 19:40 UTC+7
    const eventAt = Date.UTC(2027, 11, 10, 13, 0, 0, 0); // 20:00 UTC+7 (20m ahead)

    let appServer: Awaited<ReturnType<typeof createAppServer>> | null = null;
    const sessionManager = new SessionManager({
      db,
      transport: mqtt.transport,
      onStatusChange: () => void appServer?.broadcastState()
    });
    const botEngine = new MqttBotEngine({
      db,
      sessionManager,
      downloader,
      actionLock,
      cacheCleaner,
      minSendDelayMs: 0,
      onEvent: (ev) => appServer?.broadcast(ev)
    });
    botEngine.start();

    const eventScheduler = new EventSchedulerService({
      db,
      getSessionStatus: () => sessionManager.getStatus(),
      sender: botEngine,
      eventAttachmentsDir,
      nowFn: () => nowMs,
      sleepFn: async () => undefined,
      onEvent: (ev) => appServer?.broadcast(ev)
    });

    appServer = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery: {
        scanGroups: async () => [],
        addManualGroupUrl: async () => {
          throw new Error('unused');
        }
      },
      watcherPool: botEngine,
      eventScheduler,
      eventAttachmentsDir
    });

    try {
      await sessionManager.connectWithAppState(createValidAppStateJson());
      await db.upsertGroups([
        {
          threadId: '5001',
          threadUrl: 'https://www.messenger.com/t/5001',
          name: 'Nhóm Test 1',
          avatarUrl: null,
          isGroup: true
        }
      ]);
      await db.setGroupMonitored('5001', true);

      const createRes = await appServer.fastify.inject({
        method: 'POST',
        url: '/api/events',
        payload: {
          title: 'Báo cáo hằng ngày',
          content: 'Gửi KPI cuối ngày',
          creatorName: 'Nguyễn Hoàng Hiệp',
          targetScope: 'all_monitored',
          recurrence: 'daily',
          eventAt,
          remindBeforeMinutes: 15,
          uploads: [
            {
              fileName: 'agenda.png',
              base64Data: MOCK_PNG.toString('base64')
            }
          ]
        }
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json().event as ScheduledEvent;
      expect(await db.getEventAttachmentBlobs(created.id)).toHaveLength(1);

      // Wipe ephemeral attachment directory before scheduled tick runs
      fs.rmSync(eventAttachmentsDir, { recursive: true, force: true });
      expect(fs.existsSync(created.attachments[0].filePath)).toBe(false);

      // 1. Advance reminder at T - 15m (19:45 UTC+7)
      nowMs = eventAt - 15 * 60_000;
      await eventScheduler.runTickNow();

      expect(mqtt.getSentMessages('5001')).toHaveLength(1);
      expect(mqtt.getSentMessages('5001')[0].body).toContain('NHẮC SỰ KIỆN TRƯỚC 15 PHÚT');
      expect(mqtt.getSentMessages('5001')[0].body).toContain('Gửi KPI cuối ngày');

      // 2. Main occurrence at T (20:00 UTC+7): restores blob to disk, sends with image, advances +1 day
      nowMs = eventAt;
      await eventScheduler.runTickNow();

      const sent5001 = mqtt.getSentMessages('5001');
      expect(sent5001).toHaveLength(2);
      expect(sent5001[1].body).toContain('Gửi KPI cuối ngày');
      expect(sent5001[1].attachmentFiles).toHaveLength(1);
      expect(sent5001[1].attachmentFiles[0].name).toBe('agenda.png');
      expect(sent5001[1].attachmentFiles[0].bytes.equals(MOCK_PNG)).toBe(true);
      expect(fs.existsSync(created.attachments[0].filePath)).toBe(true);

      const updated = (await db.getScheduledEvent(created.id))!;
      expect(updated.enabled).toBe(true);
      expect(updated.status).toBe('scheduled');
      expect(updated.nextRunAt).toBe(eventAt + 24 * 60 * 60_000);
      expect(updated.lastReminderForRunAt).toBeNull();

      const deliveries = await db.listEventDeliveries();
      expect(deliveries.some((d) => d.eventId === created.id && d.kind === 'reminder' && d.status === 'SENT')).toBe(true);
      expect(deliveries.some((d) => d.eventId === created.id && d.kind === 'main' && d.status === 'SENT')).toBe(true);
    } finally {
      eventScheduler.stop();
      cacheCleaner.stop();
      await botEngine.stop();
      await sessionManager.stop();
      await appServer.close();
      db.close();
    }
  });

  it('converts UTC+7 datetime-local strings cleanly and renders EventsView & LogsSettingsView controls', () => {
    const targetUtcMs = Date.UTC(2027, 11, 10, 13, 0, 0, 0); // 20:00 10/12/2027 UTC+7
    const localStr = epochMsToDatetimeLocalUtc7(targetUtcMs);
    expect(localStr).toBe('2027-12-10T20:00');
    expect(datetimeLocalUtc7ToEpochMs(localStr)).toBe(targetUtcMs);
    expect(datetimeLocalUtc7ToEpochMs('2027-02-31T10:00')).toBeNull();

    const groups: GroupRecord[] = [
      {
        threadId: '5001',
        threadUrl: 'https://www.messenger.com/t/5001',
        name: 'Nhóm Test 1',
        avatarUrl: null,
        isMonitored: true,
        updatedAt: Date.now()
      },
      {
        threadId: '5003',
        threadUrl: 'https://www.messenger.com/t/5003',
        name: 'Nhóm Ngoài 3',
        avatarUrl: null,
        isMonitored: false,
        updatedAt: Date.now()
      }
    ];

    const sampleEvents: ScheduledEvent[] = [
      {
        id: 12,
        title: 'Tổng kết tuần',
        content: 'Báo cáo KPI thứ 6',
        creatorName: 'Nguyễn Hoàng Hiệp',
        creatorKey: '1000123',
        createdSource: 'dashboard',
        originThreadId: null,
        targetScope: 'all_monitored',
        targetThreadIds: [],
        recurrence: 'weekly',
        eventAt: targetUtcMs,
        nextRunAt: targetUtcMs,
        remindBeforeMinutes: 15,
        lastReminderForRunAt: null,
        attachments: [{ filePath: 'C:\\tmp\\agenda.pdf', originalName: 'agenda.pdf', fileSize: 2048 }],
        enabled: true,
        status: 'scheduled',
        lastRunAt: null,
        lastError: null,
        createdAt: Date.now(),
        updatedAt: Date.now()
      }
    ];

    const sampleDeliveries: EventDeliveryLog[] = [
      {
        id: 5,
        eventId: 12,
        occurrenceKey: 'main:123',
        kind: 'main',
        threadId: '5001',
        groupName: 'Nhóm Test 1',
        status: 'SENT',
        errorMessage: null,
        deliveredAt: Date.now()
      }
    ];

    const eventsMarkup = renderToStaticMarkup(
      React.createElement(EventsView, {
        events: sampleEvents,
        deliveries: sampleDeliveries,
        groups,
        botName: 'Nick Phụ Bot',
        onRefresh: async () => undefined,
        onCreateEvent: async () => ({ event: sampleEvents[0] }),
        onUpdateEvent: async () => ({ event: sampleEvents[0] }),
        onToggleEvent: async () => ({ event: sampleEvents[0] }),
        onSendEventNow: async () => ({
          ok: true,
          result: { ok: true, sentCount: 1, failedCount: 0 },
          event: sampleEvents[0]
        }),
        onDeleteEvent: async () => undefined
      })
    );

    expect(eventsMarkup).toContain('Người tạo sự kiện');
    expect(eventsMarkup).toContain('Hẹn giờ 1 lần');
    expect(eventsMarkup).toContain('Lặp định kỳ');
    expect(eventsMarkup).toContain('Gửi thông báo ngay lập tức');
    expect(eventsMarkup).toContain('@Nick Phụ Bot /event 20:00 10/12 | Nội dung');
    expect(eventsMarkup).toContain('Tối đa 3 tệp');
    expect(eventsMarkup).toContain('SQLite Cloud');
    expect(eventsMarkup).toContain('Tổng kết tuần');
    expect(eventsMarkup).toContain('Nguyễn Hoàng Hiệp');
    expect(eventsMarkup).toContain('Chờ gửi');
    expect(eventsMarkup).toContain('Đính kèm 1 tệp');
    expect(eventsMarkup).toContain('Thông báo chính');
    expect(eventsMarkup).toContain('SENT');

    const settings: AppSettings = {
      listeningEnabled: true,
      resendTemplate: '[{{sender}}] vừa thu hồi: {{content}}',
      cacheTtlHours: 24,
      maxCacheSizeMb: 80,
      botName: 'Nick Phụ Bot',
      botSenderKey: '100099001122',
      adminPassword: '',
      runOnStartup: false,
      port: 3789,
      eventCommandsEnabled: true,
      eventTemplate:
        '📢 [THÔNG BÁO SỰ KIỆN]\n👤 Người tạo: {{creator}}\n🕒 Thời gian: {{time}}\n📌 {{content}}',
      eventInterGroupDelayMs: 2500
    };

    const settingsMarkup = renderToStaticMarkup(
      React.createElement(LogsSettingsView, {
        logs: [],
        settings,
        hasAdminPassword: false,
        onRefreshLogs: async () => undefined,
        onSaveSettings: async () => ({ settings, hasAdminPassword: false })
      })
    );

    expect(settingsMarkup).toContain(
      'Cho phép thành viên tạo sự kiện qua lệnh @TênBot /event trong nhóm'
    );
    expect(settingsMarkup).toContain('Mẫu tin nhắn thông báo sự kiện');
    expect(settingsMarkup).toContain('Độ trễ giữa các nhóm khi phát thông báo (ms)');
    expect(settingsMarkup).toContain('Người tạo: Nguyễn Hoàng Hiệp');
  });
});
