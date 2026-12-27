import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { TabActionLock } from '../../src/core/tab-action-lock.js';
import { startApplication } from '../../src/index.js';
import { GroupDiscoveryService } from '../../src/messenger/group-discovery.js';
import { MediaDownloader } from '../../src/messenger/media-downloader.js';
import {
  DEFAULT_LIKE_STICKER_ID,
  MqttBotEngine
} from '../../src/messenger/mqtt-bot-engine.js';
import type {
  FcaCookieEntry,
  MessengerApiClient,
  MessengerTransport,
  MqttIncomingAttachment,
  MqttIncomingEvent,
  MqttThreadSummary
} from '../../src/messenger/mqtt-types.js';
import { SessionManager } from '../../src/messenger/session-manager.js';
import { createAppServer } from '../../src/server/app-server.js';
import type { WsServerEvent } from '../../src/shared/types.js';
import { CacheCleaner } from '../../src/storage/cache-cleaner.js';
import { AppDatabase } from '../../src/storage/database.js';

const MOCK_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const MOCK_MP4 = Buffer.concat([
  Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'),
  Buffer.alloc(2048, 0x42)
]);
const MOCK_OGG = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(1024, 0x24)]);
const MOCK_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');

function createCookieEditorJson(uid: string, xsValue: string): string {
  return JSON.stringify([
    { name: 'c_user', value: uid, domain: '.facebook.com', path: '/' },
    { name: 'xs', value: xsValue, domain: '.facebook.com', path: '/' }
  ]);
}

function createC3CAppStateJson(uid: string, xsValue: string): string {
  return JSON.stringify([
    { key: 'c_user', value: uid, domain: '.facebook.com', path: '/' },
    { key: 'xs', value: xsValue, domain: '.facebook.com', path: '/' },
    { key: 'datr', value: 'datr_qa_test', domain: '.facebook.com', path: '/' }
  ]);
}

function createLocalMediaServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

    if (pathname.startsWith('/assets/photo')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
      res.end(MOCK_PNG);
      return;
    }

    if (pathname === '/assets/short-clip.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(MOCK_MP4.length) });
      res.end(MOCK_MP4);
      return;
    }

    if (pathname === '/assets/voice-note.ogg') {
      res.writeHead(200, { 'Content-Type': 'audio/ogg', 'Content-Length': String(MOCK_OGG.length) });
      res.end(MOCK_OGG);
      return;
    }

    if (pathname === '/files/report.pdf') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': String(MOCK_PDF.length)
      });
      res.end(MOCK_PDF);
      return;
    }

    if (pathname === '/assets/oversized-11mb.mp4') {
      const totalSize = 11 * 1024 * 1024;
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(totalSize)
      });
      res.end(Buffer.alloc(64, 0x41));
      return;
    }

    res.writeHead(404).end();
  });

  return server;
}

interface SentRecord {
  threadId: string;
  body?: string;
  sticker?: string;
  attachmentPaths?: string[];
  attachmentNames: string[];
  timestamp: number;
}

interface AccountConfig {
  botName: string;
  threads: MqttThreadSummary[];
}

function createMqttQaHarness() {
  const sent: SentRecord[] = [];
  let onEventCb: ((ev: MqttIncomingEvent) => void) | null = null;
  let onErrorCb: ((err: Error) => void) | null = null;
  let failNextConnectError: Error | null = null;
  let connectCount = 0;
  let disconnectCount = 0;

  const accounts: Record<string, AccountConfig> = {
    '100099001122': {
      botName: 'Nick Phụ Bot',
      threads: [
        { threadId: '5001', name: 'Nhóm Test 1', isGroup: true, avatarUrl: null },
        { threadId: '5002', name: 'Nhóm Test 2', isGroup: true, avatarUrl: null }
      ]
    },
    '100099009999': {
      botName: 'Nick Phụ Thứ Hai',
      threads: [
        { threadId: '8001', name: 'Nhóm Tài Khoản Mới', isGroup: true, avatarUrl: null }
      ]
    }
  };

  const userNames: Record<string, string> = {
    '100099001122': 'Nick Phụ Bot',
    '100099009999': 'Nick Phụ Thứ Hai',
    '20001': 'Phạm Minh',
    '20002': 'Lan Anh',
    '20003': 'Tuấn Trần',
    '20004': 'Khoa Lê',
    '20005': 'Hà Nguyễn',
    '20006': 'Đức Phạm',
    '20007': 'Mai Vũ',
    '20008': 'Hùng Hoàng'
  };

  let dynamicExtraGroupVisible = false;

  const makeClientForUid = (uid: string, cookies: FcaCookieEntry[]): MessengerApiClient => {
    const account = accounts[uid] ?? {
      botName: `Bot ${uid}`,
      threads: []
    };

    return {
      getCurrentUserId: () => uid,
      getUserInfo: async (ids) => {
        const map: Record<string, { name: string }> = {};
        for (const id of ids) {
          map[id] = { name: userNames[id] ?? `User ${id}` };
        }
        return map;
      },
      getThreadList: async () => {
        const base = [...account.threads];
        if (uid === '100099001122' && dynamicExtraGroupVisible) {
          base.push({
            threadId: '5003',
            name: 'Nhóm Mới Phát Hiện',
            isGroup: true,
            avatarUrl: null
          });
        }
        return base;
      },
      sendMessage: async (threadId, payload) => {
        const paths = payload.attachmentPaths ?? [];
        for (const filePath of paths) {
          if (!fs.existsSync(filePath)) {
            throw new Error(`Missing attachment file: ${filePath}`);
          }
        }
        sent.push({
          threadId,
          body: payload.body,
          sticker: payload.sticker,
          attachmentPaths: paths.length > 0 ? [...paths] : undefined,
          attachmentNames: paths.map((p) => path.basename(p)),
          timestamp: Date.now()
        });
        return { messageId: `mid.$bot_${sent.length}` };
      },
      getAppState: () => [...cookies],
      listen: (onEvent, onError) => {
        onEventCb = onEvent;
        onErrorCb = onError;
        return () => {
          if (onEventCb === onEvent) onEventCb = null;
          if (onErrorCb === onError) onErrorCb = null;
        };
      },
      disconnect: async () => {
        disconnectCount += 1;
        onEventCb = null;
        onErrorCb = null;
      }
    };
  };

  const transport: MessengerTransport = {
    connect: async (cookies) => {
      connectCount += 1;
      if (failNextConnectError) {
        const err = failNextConnectError;
        failNextConnectError = null;
        throw err;
      }
      const uid = cookies.find((c) => c.key === 'c_user')?.value.trim() ?? '100099001122';
      return makeClientForUid(uid, cookies);
    }
  };

  return {
    transport,
    setDynamicExtraGroupVisible: (v: boolean) => {
      dynamicExtraGroupVisible = v;
    },
    setFailNextConnectError: (err: Error | null) => {
      failNextConnectError = err;
    },
    getConnectCount: () => connectCount,
    getDisconnectCount: () => disconnectCount,
    emitMessage: (msg: {
      threadId: string;
      messageId: string;
      senderId: string;
      body: string;
      attachments?: MqttIncomingAttachment[];
      timestampMs?: number;
    }) => {
      onEventCb?.({
        type: 'message',
        threadId: msg.threadId,
        messageId: msg.messageId,
        senderId: msg.senderId,
        body: msg.body,
        attachments: msg.attachments ?? [],
        timestampMs: msg.timestampMs ?? Date.now()
      });
    },
    emitUnsend: (ev: {
      threadId: string;
      messageId: string;
      senderId: string;
      deletionTimestampMs?: number;
    }) => {
      onEventCb?.({
        type: 'message_unsend',
        threadId: ev.threadId,
        messageId: ev.messageId,
        senderId: ev.senderId,
        deletionTimestampMs: ev.deletionTimestampMs ?? Date.now()
      });
    },
    emitStreamError: (err: Error) => {
      onErrorCb?.(err);
    },
    getSent: (threadId?: string) =>
      threadId ? sent.filter((s) => s.threadId === threadId) : [...sent]
  };
}

describe('Full QA Test Plan Simulation (MQTT + libSQL Stack on Isolated Temp Data)', () => {
  let mediaServer: http.Server;
  let mediaBaseUrl: string;
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'au-qa-mqtt-'));
    mediaServer = createLocalMediaServer();
    await new Promise<void>((resolve) => mediaServer.listen(0, '127.0.0.1', () => resolve()));
    mediaBaseUrl = `http://127.0.0.1:${(mediaServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    mediaServer.closeAllConnections?.();
    await new Promise<void>((resolve) => mediaServer.close(() => resolve()));
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      v8.setFlagsFromString('--expose_gc');
      const gc = vm.runInNewContext('gc') as () => void;
      gc();
      await new Promise((r) => setTimeout(r, 40));
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('executes full MQTT + libSQL QA matrix end-to-end via startApplication', async () => {
    const suiteDataDir = path.join(tmpRoot, 'main-suite-data');
    const mqtt = createMqttQaHarness();
    const secretAdminPassword = 'qa-vps-password-2026';
    const secretXs1 = 'xs_secret_account_1_abcdef';
    const secretXs2 = 'xs_secret_account_2_ghijkl';

    const app = await startApplication({
      dataDir: suiteDataDir,
      port: 0,
      headlessOnly: true,
      autoResumeSession: false,
      adminPassword: secretAdminPassword,
      transport: mqtt.transport,
      minSendDelayMs: 0
    });

    const apiPort = new URL(app.dashboardUrl).port;
    const wsClient = new WebSocket(`ws://127.0.0.1:${apiPort}/ws`);
    const wsEvents: WsServerEvent[] = [];
    wsClient.on('message', (data) => {
      wsEvents.push(JSON.parse(data.toString()) as WsServerEvent);
    });

    try {
      await vi.waitFor(() => {
        expect(wsEvents.some((e) => e.type === 'state_updated')).toBe(true);
      });

      // --- Public /health works unauthenticated even with adminPassword set ---
      const healthInitial = await fetch(`${app.dashboardUrl}/health`);
      expect(healthInitial.status).toBe(200);
      expect(await healthInitial.json()).toMatchObject({
        ok: true,
        status: 'STOPPED',
        storageMode: 'local'
      });

      // --- Login with Cookie-Editor ({ name, value }), C3C FbState ({ key, value }), and Base64 ---
      // 1. C3C FbState for Account 2 first -> scan groups -> then switch to Account 1 via Cookie-Editor & Base64
      const c3cRes = await fetch(`${app.dashboardUrl}/api/session/appstate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appStateJson: createC3CAppStateJson('100099009999', secretXs2) })
      });
      expect(c3cRes.status).toBe(200);
      expect(await c3cRes.json()).toMatchObject({
        ok: true,
        status: 'MONITORING',
        botName: 'Nick Phụ Thứ Hai',
        botSenderKey: '100099009999',
        hasAppState: true
      });

      const scanAcc2 = await (await fetch(`${app.dashboardUrl}/api/groups/scan`, { method: 'POST' })).json();
      expect(scanAcc2.groups.map((g: { threadId: string }) => g.threadId)).toEqual(['8001']);

      // Account switch to Account 1 via Base64-encoded Cookie-Editor AppState -> clears Account 2 groups!
      const b64CookieEditor = Buffer.from(
        createCookieEditorJson('100099001122', secretXs1),
        'utf8'
      ).toString('base64');
      const switchRes = await fetch(`${app.dashboardUrl}/api/session/appstate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appStateJson: b64CookieEditor })
      });
      expect(switchRes.status).toBe(200);
      expect(await switchRes.json()).toMatchObject({
        ok: true,
        status: 'MONITORING',
        botName: 'Nick Phụ Bot',
        botSenderKey: '100099001122',
        hasAppState: true
      });

      const groupsAfterSwitch = await (await fetch(`${app.dashboardUrl}/api/groups`)).json();
      expect(groupsAfterSwitch.groups).toEqual([]);

      // --- Secret isolation check across /api/overview, /api/settings, and WebSocket events ---
      const overviewAfterLogin = await (await fetch(`${app.dashboardUrl}/api/overview`)).json();
      const settingsAfterLogin = await (await fetch(`${app.dashboardUrl}/api/settings`)).json();
      expect(overviewAfterLogin).toMatchObject({
        hasAppState: true,
        hasAdminPassword: true,
        storageMode: 'local'
      });
      expect(settingsAfterLogin.settings.adminPassword).toBe('');
      for (const blob of [
        JSON.stringify(overviewAfterLogin),
        JSON.stringify(settingsAfterLogin),
        JSON.stringify(wsEvents)
      ]) {
        expect(blob).not.toContain(secretXs1);
        expect(blob).not.toContain(secretXs2);
        expect(blob).not.toContain(secretAdminPassword);
        expect(blob).not.toContain('fbAppStateJson');
      }

      // --- MQTT Group scan, preservation on re-scan, manual group URL, and per-group flags ---
      const scan1 = await (await fetch(`${app.dashboardUrl}/api/groups/scan`, { method: 'POST' })).json();
      expect(scan1.groups.map((g: { threadId: string }) => g.threadId)).toEqual(
        expect.arrayContaining(['5001', '5002'])
      );

      const tick5001 = await fetch(`${app.dashboardUrl}/api/groups/5001`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ isMonitored: true })
      });
      expect(tick5001.status).toBe(200);
      expect((await tick5001.json()).tabStatuses['5001']).toBe('listening');

      mqtt.setDynamicExtraGroupVisible(true);
      const scan2 = await (await fetch(`${app.dashboardUrl}/api/groups/scan`, { method: 'POST' })).json();
      expect(scan2.groups.some((g: { threadId: string }) => g.threadId === '5003')).toBe(true);
      expect(scan2.groups.find((g: { threadId: string }) => g.threadId === '5001').isMonitored).toBe(true);

      const manualValid = await fetch(`${app.dashboardUrl}/api/groups/manual`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.messenger.com/t/777888/?notif=1', name: 'Nhóm Thủ Công' })
      });
      expect(manualValid.status).toBe(201);
      expect((await manualValid.json()).group.threadUrl).toBe('https://www.messenger.com/t/777888');

      const manualInvalid = await fetch(`${app.dashboardUrl}/api/groups/manual`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://google.com/not-messenger' })
      });
      expect(manualInvalid.status).toBe(400);

      // --- Anti-Unsend: Text & Multiline ---
      mqtt.emitMessage({ threadId: '5001', messageId: 'mid.$tc09', senderId: '20001', body: 'Alo 123' });
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$tc10',
        senderId: '20002',
        body: 'Dòng 1\nDòng 2 😂🔥\nChào @mọi người :)'
      });
      await vi.waitFor(async () => {
        const ov = await (await fetch(`${app.dashboardUrl}/api/overview`)).json();
        expect(ov.dbCounts.cachedMessages).toBeGreaterThanOrEqual(2);
      });

      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$tc09', senderId: '20001' });
      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$tc10', senderId: '20002' });

      await vi.waitFor(() => {
        const bodies = mqtt.getSent('5001').map((s) => s.body);
        expect(bodies).toContain('[Phạm Minh] vừa thu hồi: Alo 123');
        expect(bodies).toContain('[Lan Anh] vừa thu hồi: Dòng 1\nDòng 2 😂🔥\nChào @mọi người :)');
      });

      // --- Atomic duplicate unsend prevention ---
      mqtt.emitMessage({ threadId: '5001', messageId: 'mid.$dedupe', senderId: '20003', body: 'Tin không lặp' });
      await vi.waitFor(async () => {
        const senders = (await (await fetch(`${app.dashboardUrl}/api/recent-senders`)).json()).senders;
        expect(senders.some((s: { senderName: string }) => s.senderName === 'Tuấn Trần')).toBe(true);
      });
      const beforeDedupe = mqtt.getSent('5001').length;
      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$dedupe', senderId: '20003' });
      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$dedupe', senderId: '20003' });
      await vi.waitFor(() => expect(mqtt.getSent('5001')).toHaveLength(beforeDedupe + 1));
      await new Promise((r) => setTimeout(r, 80));
      expect(mqtt.getSent('5001')).toHaveLength(beforeDedupe + 1);

      // --- Multi-photo album & Caption + Photo (ONE single sendMessage call!) ---
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$album',
        senderId: '20005',
        body: '',
        attachments: [
          { type: 'photo', id: 'p1', url: `${mediaBaseUrl}/assets/photo-a.png`, filename: 'a.png', fileSize: MOCK_PNG.length },
          { type: 'photo', id: 'p2', url: `${mediaBaseUrl}/assets/photo-b.png`, filename: 'b.png', fileSize: MOCK_PNG.length }
        ]
      });
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$cap_photo',
        senderId: '20005',
        body: 'Ảnh hóa đơn hôm nay',
        attachments: [
          { type: 'photo', id: 'p3', url: `${mediaBaseUrl}/assets/photo-c.png`, filename: 'hoa-don.png', fileSize: MOCK_PNG.length }
        ]
      });
      await vi.waitFor(async () => {
        const ov = await (await fetch(`${app.dashboardUrl}/api/overview`)).json();
        expect(ov.cache.totalBytes).toBeGreaterThanOrEqual(MOCK_PNG.length * 3);
      });

      const beforePhotos = mqtt.getSent('5001').length;
      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$album', senderId: '20005' });
      await vi.waitFor(() => expect(mqtt.getSent('5001')).toHaveLength(beforePhotos + 1));
      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$cap_photo', senderId: '20005' });
      await vi.waitFor(() => expect(mqtt.getSent('5001')).toHaveLength(beforePhotos + 2));

      const albumSent = mqtt.getSent('5001')[beforePhotos];
      const captionPhotoSent = mqtt.getSent('5001')[beforePhotos + 1];
      expect(albumSent.body).toBe('[Hà Nguyễn] vừa thu hồi:');
      expect(albumSent.attachmentNames).toEqual(['a.png', 'b.png']);
      expect(captionPhotoSent.body).toBe('[Hà Nguyễn] vừa thu hồi: Ảnh hóa đơn hôm nay');
      expect(captionPhotoSent.attachmentNames).toEqual(['hoa-don.png']);

      // --- Video, Audio, PDF ---
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$media_bundle',
        senderId: '20006',
        body: '',
        attachments: [
          { type: 'video', id: 'v1', url: `${mediaBaseUrl}/assets/short-clip.mp4`, filename: 'clip.mp4', fileSize: MOCK_MP4.length },
          { type: 'audio', id: 'a1', url: `${mediaBaseUrl}/assets/voice-note.ogg`, filename: 'voice.ogg', fileSize: MOCK_OGG.length },
          { type: 'file', id: 'f1', url: `${mediaBaseUrl}/files/report.pdf`, filename: 'bao-cao-thang.pdf', fileSize: MOCK_PDF.length }
        ]
      });
      await vi.waitFor(async () => {
        const ov = await (await fetch(`${app.dashboardUrl}/api/overview`)).json();
        expect(ov.cache.totalBytes).toBeGreaterThanOrEqual(
          MOCK_PNG.length * 3 + MOCK_MP4.length + MOCK_OGG.length + MOCK_PDF.length
        );
      });
      const beforeBundle = mqtt.getSent('5001').length;
      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$media_bundle', senderId: '20006' });
      await vi.waitFor(() => expect(mqtt.getSent('5001')).toHaveLength(beforeBundle + 1));
      expect(mqtt.getSent('5001')[beforeBundle].attachmentNames).toEqual([
        'clip.mp4',
        'voice.ogg',
        'bao-cao-thang.pdf'
      ]);

      // --- Native stickerId & 👍 Like (369239263222822) ---
      const beforeStickers = mqtt.getSent('5001').length;
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$sticker_custom',
        senderId: '20007',
        body: '',
        attachments: [{ type: 'sticker', id: '99887766', url: null, filename: null, fileSize: null }]
      });
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$sticker_like',
        senderId: '20007',
        body: '',
        attachments: [{ type: 'sticker', id: DEFAULT_LIKE_STICKER_ID, url: null, filename: null, fileSize: null }]
      });
      await vi.waitFor(async () => {
        const senders = (await (await fetch(`${app.dashboardUrl}/api/recent-senders`)).json()).senders;
        expect(senders.some((s: { senderName: string }) => s.senderName === 'Mai Vũ')).toBe(true);
      });

      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$sticker_custom', senderId: '20007' });
      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$sticker_like', senderId: '20007' });
      await vi.waitFor(() => expect(mqtt.getSent('5001')).toHaveLength(beforeStickers + 4));
      const stickerCalls = mqtt.getSent('5001').slice(beforeStickers);
      expect(stickerCalls[0].body).toBe('[Mai Vũ] vừa thu hồi:');
      expect(stickerCalls[1].sticker).toBe('99887766');
      expect(stickerCalls[2].body).toBe('[Mai Vũ] vừa thu hồi:');
      expect(stickerCalls[3].sticker).toBe(DEFAULT_LIKE_STICKER_ID);

      const getCachedCount = async (): Promise<number> => {
        const ov = await (await fetch(`${app.dashboardUrl}/api/overview`)).json();
        return Number(ov.dbCounts.cachedMessages);
      };
      const waitForCachedIncrease = async (prevCount: number, delta = 1): Promise<number> => {
        let current = prevCount;
        await vi.waitFor(async () => {
          current = await getCachedCount();
          expect(current).toBeGreaterThanOrEqual(prevCount + delta);
        });
        return current;
      };

      // --- Oversized (> 10 MB) abort + notice ---
      const cachedBeforeOversized = await getCachedCount();
      const beforeOversized = mqtt.getSent('5001').length;
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$oversized',
        senderId: '20007',
        body: '',
        attachments: [
          {
            type: 'video',
            id: 'big1',
            url: `${mediaBaseUrl}/assets/oversized-11mb.mp4`,
            filename: 'video-4k.mp4',
            fileSize: 11 * 1024 * 1024
          }
        ]
      });
      await waitForCachedIncrease(cachedBeforeOversized);
      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$oversized', senderId: '20007' });
      await vi.waitFor(() => expect(mqtt.getSent('5001')).toHaveLength(beforeOversized + 1));
      expect(mqtt.getSent('5001')[beforeOversized].body).toBe(
        '[Mai Vũ] vừa thu hồi: (Có tệp đính kèm vượt quá giới hạn gửi lại 25MB của Messenger)'
      );
      expect(mqtt.getSent('5001')[beforeOversized].attachmentNames).toEqual([]);

      // --- Self-message ignore ---
      const beforeSelf = mqtt.getSent('5001').length;
      mqtt.emitMessage({
        threadId: '5001',
        messageId: 'mid.$bot_self',
        senderId: '100099001122',
        body: 'Tin của bot'
      });
      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$bot_self', senderId: '100099001122' });
      await new Promise((r) => setTimeout(r, 80));
      expect(mqtt.getSent('5001')).toHaveLength(beforeSelf);

      // --- Per-group vs Global Ignore List (sender_key & display_name) ---
      await fetch(`${app.dashboardUrl}/api/groups/5002`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ isMonitored: true })
      });

      const rule5001 = (
        await (
          await fetch(`${app.dashboardUrl}/api/ignore-list`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              scopeThreadId: '5001',
              matchType: 'sender_key',
              matchValue: '20001',
              note: 'Ignore UID 20001 in 5001 only'
            })
          })
        ).json()
      ).rule as { id: number };

      const cachedBeforeIg = await getCachedCount();
      mqtt.emitMessage({ threadId: '5001', messageId: 'mid.$ig1', senderId: '20001', body: 'Bỏ qua nhóm 1' });
      mqtt.emitMessage({ threadId: '5002', messageId: 'mid.$ig2', senderId: '20001', body: 'Vẫn bắt nhóm 2' });
      await waitForCachedIncrease(cachedBeforeIg, 2);

      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$ig1', senderId: '20001' });
      mqtt.emitUnsend({ threadId: '5002', messageId: 'mid.$ig2', senderId: '20001' });

      await vi.waitFor(async () => {
        const logs = (await (await fetch(`${app.dashboardUrl}/api/logs`)).json()).logs;
        expect(logs.some((l: { textContent: string; actionTaken: string }) => l.textContent === 'Bỏ qua nhóm 1' && l.actionTaken === 'IGNORED')).toBe(true);
        expect(logs.some((l: { textContent: string; actionTaken: string }) => l.textContent === 'Vẫn bắt nhóm 2' && l.actionTaken === 'RESENT')).toBe(true);
      });

      // Global display_name rule (NFD normalized) -> ignored in 5002 -> delete rule -> resent
      await fetch(`${app.dashboardUrl}/api/ignore-list/${rule5001.id}`, { method: 'DELETE' });
      const globalRule = (
        await (
          await fetch(`${app.dashboardUrl}/api/ignore-list`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              scopeThreadId: null,
              matchType: 'display_name',
              matchValue: 'Phạm Minh'.normalize('NFD'),
              note: 'Global display name'
            })
          })
        ).json()
      ).rule as { id: number };

      const cachedBeforeGlobal = await getCachedCount();
      mqtt.emitMessage({ threadId: '5002', messageId: 'mid.$ig_global', senderId: '20001', body: 'Bỏ qua toàn cục' });
      await waitForCachedIncrease(cachedBeforeGlobal);
      mqtt.emitUnsend({ threadId: '5002', messageId: 'mid.$ig_global', senderId: '20001' });
      await vi.waitFor(async () => {
        const logs = (await (await fetch(`${app.dashboardUrl}/api/logs`)).json()).logs;
        expect(logs.some((l: { textContent: string; actionTaken: string }) => l.textContent === 'Bỏ qua toàn cục' && l.actionTaken === 'IGNORED')).toBe(true);
      });

      await fetch(`${app.dashboardUrl}/api/ignore-list/${globalRule.id}`, { method: 'DELETE' });
      const cachedBeforeRemoved = await getCachedCount();
      mqtt.emitMessage({ threadId: '5002', messageId: 'mid.$ig_removed', senderId: '20001', body: 'Gỡ bỏ qua thành công' });
      await waitForCachedIncrease(cachedBeforeRemoved);
      mqtt.emitUnsend({ threadId: '5002', messageId: 'mid.$ig_removed', senderId: '20001' });
      await vi.waitFor(async () => {
        const logs = (await (await fetch(`${app.dashboardUrl}/api/logs`)).json()).logs;
        expect(logs.some((l: { textContent: string; actionTaken: string }) => l.textContent === 'Gỡ bỏ qua thành công' && l.actionTaken === 'RESENT')).toBe(true);
      });

      // --- Pause / Resume & antiUnsendEnabled toggle ---
      const pauseRes = await (await fetch(`${app.dashboardUrl}/api/session/toggle-pause`, { method: 'POST' })).json();
      expect(pauseRes.status).toBe('PAUSED');

      const cachedBeforePaused = await getCachedCount();
      const countPausedBefore = mqtt.getSent('5002').length;
      mqtt.emitMessage({ threadId: '5002', messageId: 'mid.$paused', senderId: '20008', body: 'Đang tạm dừng' });
      await waitForCachedIncrease(cachedBeforePaused);
      mqtt.emitUnsend({ threadId: '5002', messageId: 'mid.$paused', senderId: '20008' });
      await new Promise((r) => setTimeout(r, 80));
      expect(mqtt.getSent('5002')).toHaveLength(countPausedBefore);

      const resumeRes = await (await fetch(`${app.dashboardUrl}/api/session/toggle-pause`, { method: 'POST' })).json();
      expect(resumeRes.status).toBe('MONITORING');

      // Per-group antiUnsendEnabled = false skips resend on 5002 while enabled again resends
      await fetch(`${app.dashboardUrl}/api/groups/5002`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ antiUnsendEnabled: false })
      });
      const cachedBeforeAntiOff = await getCachedCount();
      const countAntiOff = mqtt.getSent('5002').length;
      mqtt.emitMessage({ threadId: '5002', messageId: 'mid.$anti_off', senderId: '20008', body: 'Tắt chống thu hồi' });
      await waitForCachedIncrease(cachedBeforeAntiOff);
      mqtt.emitUnsend({ threadId: '5002', messageId: 'mid.$anti_off', senderId: '20008' });
      await new Promise((r) => setTimeout(r, 80));
      expect(mqtt.getSent('5002')).toHaveLength(countAntiOff);

      await fetch(`${app.dashboardUrl}/api/groups/5002`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ antiUnsendEnabled: true })
      });

      // --- Custom resendTemplate & manual Clear Cache ---
      await fetch(`${app.dashboardUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resendTemplate: '🕵️ {{sender}} vừa xóa tin: {{content}}' })
      });
      const cachedBeforeTpl = await getCachedCount();
      mqtt.emitMessage({ threadId: '5002', messageId: 'mid.$tpl', senderId: '20008', body: 'Mẫu câu mới' });
      await waitForCachedIncrease(cachedBeforeTpl);
      mqtt.emitUnsend({ threadId: '5002', messageId: 'mid.$tpl', senderId: '20008' });
      await vi.waitFor(() => {
        expect(mqtt.getSent('5002').at(-1)?.body).toBe('🕵️ Hùng Hoàng vừa xóa tin: Mẫu câu mới');
      });

      const clearRes = await (await fetch(`${app.dashboardUrl}/api/cache/clear`, { method: 'POST' })).json();
      expect(clearRes.ok).toBe(true);
      expect(clearRes.cache.totalBytes).toBe(0);
      expect(clearRes.cache.messageCount).toBe(0);

      // --- Fatal auth error halts cleanly in AUTH_REQUIRED & DELETE /api/session/appstate logs out ---
      mqtt.emitStreamError(new Error('Checkpoint required (1357004)'));
      await vi.waitFor(async () => {
        const health = await (await fetch(`${app.dashboardUrl}/health`)).json();
        expect(health.status).toBe('AUTH_REQUIRED');
      });
      const connectsAfterFatal = mqtt.getConnectCount();
      await new Promise((r) => setTimeout(r, 150));
      expect(mqtt.getConnectCount()).toBe(connectsAfterFatal);

      const logoutRes = await (await fetch(`${app.dashboardUrl}/api/session/appstate`, { method: 'DELETE' })).json();
      expect(logoutRes).toEqual({ ok: true, status: 'STOPPED', hasAppState: false });
      expect((await (await fetch(`${app.dashboardUrl}/api/overview`)).json()).hasAppState).toBe(false);
    } finally {
      wsClient.terminate();
      await app.shutdown();
    }
  }, 30_000);

  it('persists AppState, monitored groups, and per-group toggles across restart via startApplication', async () => {
    const bootDir = path.join(tmpRoot, 'restart-suite');
    const mqtt1 = createMqttQaHarness();
    let trayCbs: { onOpenDashboard(): void; onTogglePause(): void; onQuit(): void } | null = null;
    const openedWindows: string[] = [];

    const mockShell = {
      openDashboardWindow: (url: string) => openedWindows.push(url),
      startSystemTray: (cbs: { onOpenDashboard(): void; onTogglePause(): void; onQuit(): void }) => {
        trayCbs = cbs;
        return { stop: () => {} };
      },
      setRunOnWindowsStartup: vi.fn().mockResolvedValue(undefined)
    };

    const app1 = await startApplication({
      dataDir: bootDir,
      port: 0,
      headlessOnly: false,
      autoResumeSession: false,
      transport: mqtt1.transport,
      minSendDelayMs: 0,
      shell: mockShell
    });

    try {
      expect(openedWindows).toHaveLength(1);
      expect(trayCbs).not.toBeNull();

      trayCbs!.onTogglePause();
      await vi.waitFor(async () => {
        const ov = await (await fetch(`${app1.dashboardUrl}/api/overview`)).json();
        expect(ov.listeningEnabled).toBe(false);
      });

      trayCbs!.onTogglePause();
      await vi.waitFor(async () => {
        const ov = await (await fetch(`${app1.dashboardUrl}/api/overview`)).json();
        expect(ov.listeningEnabled).toBe(true);
      });

      await fetch(`${app1.dashboardUrl}/api/session/appstate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appStateJson: createCookieEditorJson('100099001122', 'xs_persist_1') })
      });
      await fetch(`${app1.dashboardUrl}/api/groups/manual`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.messenger.com/t/5001', name: 'Nhóm Bền Vững' })
      });
      await fetch(`${app1.dashboardUrl}/api/groups/5001`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ isMonitored: true, antiUnsendEnabled: true, botCommandsEnabled: false })
      });
    } finally {
      await app1.shutdown();
    }

    // Second boot automatically resumes MQTT from persisted AppState and restores monitored group settings
    const mqtt2 = createMqttQaHarness();
    const app2 = await startApplication({
      dataDir: bootDir,
      port: 0,
      headlessOnly: true,
      transport: mqtt2.transport,
      minSendDelayMs: 0
    });

    try {
      await vi.waitFor(async () => {
        const health = await (await fetch(`${app2.dashboardUrl}/health`)).json();
        expect(health.status).toBe('MONITORING');
      });

      const groupsAfterRestart = (await (await fetch(`${app2.dashboardUrl}/api/groups`)).json()).groups;
      expect(groupsAfterRestart).toEqual([
        expect.objectContaining({
          threadId: '5001',
          name: 'Nhóm Bền Vững',
          isMonitored: true,
          antiUnsendEnabled: true,
          botCommandsEnabled: false
        })
      ]);

      mqtt2.emitMessage({ threadId: '5001', messageId: 'mid.$after_boot', senderId: '20001', body: 'Sau khởi động lại' });
      await vi.waitFor(async () => {
        const ov = await (await fetch(`${app2.dashboardUrl}/api/overview`)).json();
        expect(ov.dbCounts.cachedMessages).toBeGreaterThanOrEqual(1);
      });
      mqtt2.emitUnsend({ threadId: '5001', messageId: 'mid.$after_boot', senderId: '20001' });
      await vi.waitFor(() => {
        expect(mqtt2.getSent('5001').map((s) => s.body)).toContain(
          '[Phạm Minh] vừa thu hồi: Sau khởi động lại'
        );
      });
    } finally {
      await app2.shutdown();
    }
  });

  it('auto-reconnects on transient MQTT stream error, enforces remote adminPassword vs public /health, and runs anti-overflow CacheCleaner pruning', async () => {
    const suiteDir = path.join(tmpRoot, 'reconnect-prune-auth');
    const mediaCacheDir = path.join(suiteDir, 'media-cache');
    fs.mkdirSync(mediaCacheDir, { recursive: true });

    const db = await AppDatabase.open(':memory:');
    await db.updateSettings({ adminPassword: 'remote-qa-password' });

    const mqtt = createMqttQaHarness();
    const cacheCleaner = new CacheCleaner(db, mediaCacheDir, {
      maxCachedMessagesRows: 3,
      maxUnsendLogsRows: 2,
      maxEventDeliveriesRows: 2
    });
    const actionLock = new TabActionLock();
    const downloader = new MediaDownloader({ mediaCacheDir });
    const groupDiscovery = new GroupDiscoveryService(db);

    let appServer: Awaited<ReturnType<typeof createAppServer>> | null = null;
    const sessionManager = new SessionManager({
      db,
      transport: mqtt.transport,
      reconnectDelaysMs: [40, 80],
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

    appServer = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool: botEngine
    });

    try {
      await sessionManager.connectWithAppState(createCookieEditorJson('100099001122', 'xs_reconnect'));
      await db.upsertGroups([
        { threadId: '5001', threadUrl: 'https://www.messenger.com/t/5001', name: 'Nhóm Reconnect', avatarUrl: null, isGroup: true }
      ]);
      await db.setGroupMonitored('5001', true);

      // 1. Remote HTTP/WS auth vs public /health
      const remoteHealth = await appServer.fastify.inject({
        method: 'GET',
        url: '/health',
        remoteAddress: '198.51.100.77'
      });
      expect(remoteHealth.statusCode).toBe(200);

      const remoteUnauth = await appServer.fastify.inject({
        method: 'GET',
        url: '/api/overview',
        remoteAddress: '198.51.100.77'
      });
      expect(remoteUnauth.statusCode).toBe(401);

      const remoteAuth = await appServer.fastify.inject({
        method: 'GET',
        url: '/api/overview',
        remoteAddress: '198.51.100.77',
        headers: { authorization: 'Bearer remote-qa-password' }
      });
      expect(remoteAuth.statusCode).toBe(200);

      await appServer.fastify.ready();
      await expect(
        appServer.fastify.injectWS('/ws', {
          socket: { remoteAddress: '198.51.100.77' } as never
        })
      ).rejects.toThrow(/401/);

      // Raw ?token=<adminPassword> is now rejected (401)
      await expect(
        appServer.fastify.injectWS('/ws?token=remote-qa-password', {
          socket: { remoteAddress: '198.51.100.77' } as never
        })
      ).rejects.toThrow(/401/);

      // Authenticate via /api/auth/verify -> HttpOnly session cookie opens /ws cleanly
      const verifyRemote = await appServer.fastify.inject({
        method: 'POST',
        url: '/api/auth/verify',
        remoteAddress: '198.51.100.77',
        payload: { password: 'remote-qa-password' }
      });
      expect(verifyRemote.statusCode).toBe(200);
      const remoteCookie = String(verifyRemote.headers['set-cookie'] ?? '').split(';')[0]!;
      const ws = await appServer.fastify.injectWS('/ws', {
        headers: { cookie: remoteCookie },
        socket: { remoteAddress: '198.51.100.77' } as never
      });
      ws.terminate();

      // 2. Transient stream error -> backoff reconnect -> continues anti-unsend seamlessly
      const connectsBeforeDrop = mqtt.getConnectCount();
      mqtt.emitStreamError(new Error('ECONNRESET socket hang up'));
      expect(sessionManager.getStatus()).toBe('STOPPED');

      await vi.waitFor(() => {
        expect(mqtt.getConnectCount()).toBeGreaterThan(connectsBeforeDrop);
        expect(sessionManager.getStatus()).toBe('MONITORING');
      });

      mqtt.emitMessage({ threadId: '5001', messageId: 'mid.$after_reconn', senderId: '20001', body: 'Tin sau reconnect' });
      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.$after_reconn')).not.toBeNull());
      mqtt.emitUnsend({ threadId: '5001', messageId: 'mid.$after_reconn', senderId: '20001' });
      await vi.waitFor(() => {
        expect(mqtt.getSent('5001').map((s) => s.body)).toContain('[Phạm Minh] vừa thu hồi: Tin sau reconnect');
      });

      // 3. Anti-overflow CacheCleaner hard row ceilings
      const now = Date.now();
      for (let i = 1; i <= 5; i++) {
        await db.saveCachedMessage(
          {
            localMsgId: `mid.$cap_${i}`,
            threadId: '5001',
            senderName: 'Phạm Minh',
            senderKey: '20001',
            isSelf: false,
            textContent: `Msg ${i}`,
            hasOversizedMedia: false,
            unsendHandled: false,
            createdAt: now - (10 - i) * 1000
          },
          []
        );
        await db.recordUnsendLog({
          threadId: '5001',
          groupName: 'Nhóm Reconnect',
          senderName: 'Phạm Minh',
          textContent: `Log ${i}`,
          mediaCount: 0,
          actionTaken: 'RESENT',
          errorMessage: null
        });
      }

      await cacheCleaner.runCleanupNow(now);
      const counts = await db.getTableRowCounts();
      expect(counts.cachedMessages).toBeLessThanOrEqual(3);
      expect(counts.unsendLogs).toBeLessThanOrEqual(2);
    } finally {
      cacheCleaner.stop();
      await botEngine.stop();
      await sessionManager.stop();
      await appServer.close();
      db.close();
    }
  });
});
