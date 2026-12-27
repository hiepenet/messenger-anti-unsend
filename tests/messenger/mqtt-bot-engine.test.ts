import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TabActionLock } from '../../src/core/tab-action-lock.js';
import type { GeminiTranslator } from '../../src/messenger/gemini-translator.js';
import {
  DEFAULT_MAX_CONCURRENT_DOWNLOADS,
  MAX_ATTACHMENT_BYTES,
  MediaDownloader
} from '../../src/messenger/media-downloader.js';
import {
  DEFAULT_LIKE_STICKER_ID,
  LIKE_STICKER_IDS,
  MqttBotEngine
} from '../../src/messenger/mqtt-bot-engine.js';
import type {
  FcaCookieEntry,
  MessengerApiClient,
  MessengerTransport,
  MqttIncomingEvent,
  MqttThreadSummary
} from '../../src/messenger/mqtt-types.js';
import { SessionManager } from '../../src/messenger/session-manager.js';
import type { IncomingBotMessage } from '../../src/bot/types.js';
import type { AppLogger, WsServerEvent } from '../../src/shared/types.js';
import { CacheCleaner } from '../../src/storage/cache-cleaner.js';
import { AppDatabase } from '../../src/storage/database.js';

const MOCK_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const MOCK_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const MOCK_GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
const MOCK_WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.alloc(12, 0x01)
]);
const MOCK_MP4 = Buffer.concat([
  Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'),
  Buffer.alloc(64, 0x42)
]);
const MOCK_MOV = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x14]),
  Buffer.from('ftypqt  ', 'ascii'),
  Buffer.alloc(32, 0x11)
]);
const MOCK_M4A = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x14]),
  Buffer.from('ftypM4A ', 'ascii'),
  Buffer.alloc(32, 0x22)
]);
const MOCK_WEBM = Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]),
  Buffer.from('webm', 'ascii'),
  Buffer.alloc(16, 0x00)
]);
const MOCK_MP3 = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.alloc(32, 0x33)]);
const MOCK_OGG = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(32, 0x24)]);
const MOCK_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
const MOCK_ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

function createValidAppStateJson(cUser = '10000111222333'): string {
  const cookies: FcaCookieEntry[] = [
    { key: 'c_user', value: cUser, domain: '.facebook.com', path: '/' },
    { key: 'xs', value: 'xs_valid_token', domain: '.facebook.com', path: '/' }
  ];
  return JSON.stringify(cookies);
}

function createMemoryLogger(): AppLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  };
}

interface ControlledClient {
  client: MessengerApiClient;
  emitEvent: (ev: MqttIncomingEvent) => void;
  emitError: (err: Error) => void;
  sendMessageMock: ReturnType<typeof vi.fn>;
  getUserInfoMock: ReturnType<typeof vi.fn>;
  disconnectMock: ReturnType<typeof vi.fn>;
}

function createControlledClient(overrides?: {
  uid?: string;
  userNames?: Record<string, string>;
  onGetUserInfo?: (ids: string[]) => Promise<Record<string, { name: string }>>;
  onSendMessage?: (
    threadId: string,
    payload: { body?: string; sticker?: string; attachmentPaths?: string[] }
  ) => Promise<{ messageId?: string }>;
}): ControlledClient {
  const uid = overrides?.uid ?? '10000111222333';
  let onEventCb: ((ev: MqttIncomingEvent) => void) | null = null;
  let onErrorCb: ((err: Error) => void) | null = null;

  const getUserInfoMock = vi.fn(async (ids: string[]) => {
    if (overrides?.onGetUserInfo) {
      return overrides.onGetUserInfo(ids);
    }
    const map: Record<string, { name: string }> = {};
    for (const id of ids) {
      map[id] = { name: overrides?.userNames?.[id] ?? `User ${id}` };
    }
    return map;
  });

  const sendMessageMock = vi.fn(
    async (
      threadId: string,
      payload: { body?: string; sticker?: string; attachmentPaths?: string[] }
    ) => {
      if (overrides?.onSendMessage) {
        return overrides.onSendMessage(threadId, payload);
      }
      return { messageId: `mid.bot.${Date.now()}` };
    }
  );

  const disconnectMock = vi.fn(async () => {
    onEventCb = null;
    onErrorCb = null;
  });

  const client: MessengerApiClient = {
    getCurrentUserId: vi.fn(() => uid),
    getUserInfo: getUserInfoMock,
    getThreadList: vi.fn(async (): Promise<MqttThreadSummary[]> => []),
    sendMessage: sendMessageMock,
    getAppState: vi.fn(() => JSON.parse(createValidAppStateJson(uid)) as FcaCookieEntry[]),
    listen: vi.fn((onEvent, onError) => {
      onEventCb = onEvent;
      onErrorCb = onError;
      return () => {
        onEventCb = null;
        onErrorCb = null;
      };
    }),
    disconnect: disconnectMock
  };

  return {
    client,
    emitEvent: (ev) => onEventCb?.(ev),
    emitError: (err) => onErrorCb?.(err),
    sendMessageMock,
    getUserInfoMock,
    disconnectMock
  };
}

function listAllFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listAllFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

describe('MediaDownloader', () => {
  let tmpDir: string;
  let mediaCacheDir: string;
  let servers: http.Server[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mqtt-dl-test-'));
    mediaCacheDir = path.join(tmpDir, 'media-cache');
    fs.mkdirSync(mediaCacheDir, { recursive: true });
    servers = [];
  });

  afterEach(async () => {
    for (const s of servers) {
      s.closeAllConnections?.();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function startTestServer(
    handler: http.RequestListener
  ): Promise<{ server: http.Server; baseUrl: string }> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return { server, baseUrl: `http://127.0.0.1:${port}` };
  }

  it('exports 10 MB cap and 2 max concurrent defaults', () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(10 * 1024 * 1024);
    expect(DEFAULT_MAX_CONCURRENT_DOWNLOADS).toBe(2);
  });

  it('downloads attachments, sniffs magic bytes / Content-Type / type fallbacks, skips stickers & invalid URLs, and sanitizes paths', async () => {
    const { baseUrl } = await startTestServer((req, res) => {
      switch (req.url) {
        case '/magic-png':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_PNG);
          break;
        case '/magic-jpg':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_JPEG);
          break;
        case '/magic-gif':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_GIF);
          break;
        case '/magic-webp':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_WEBP);
          break;
        case '/magic-mp4':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_MP4);
          break;
        case '/magic-mov':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_MOV);
          break;
        case '/magic-m4a':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_M4A);
          break;
        case '/magic-webm':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_WEBM);
          break;
        case '/magic-mp3':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_MP3);
          break;
        case '/magic-ogg':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_OGG);
          break;
        case '/magic-pdf':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_PDF);
          break;
        case '/magic-zip':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_ZIP);
          break;
        case '/ct-svg':
          res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
          res.end('<svg></svg>');
          break;
        case '/fallback-unknown-bin':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(Buffer.from('UNKNOWN_RAW_PAYLOAD'));
          break;
        case '/fallback-unknown-audio':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(Buffer.from('RAW_AUDIO_BYTES'));
          break;
        case '/named-doc':
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(MOCK_ZIP);
          break;
        default:
          res.writeHead(404).end();
      }
    });

    const downloader = new MediaDownloader({ mediaCacheDir });
    const result = await downloader.downloadAttachments('../../thread-evil', '../mid.$msg1', [
      { type: 'sticker', id: '12345', url: `${baseUrl}/magic-png`, filename: null, fileSize: null },
      { type: 'photo', id: null, url: 'ftp://example.com/nope.jpg', filename: null, fileSize: null },
      { type: 'photo', id: null, url: null, filename: null, fileSize: null },
      { type: 'photo', id: '1', url: `${baseUrl}/magic-png`, filename: null, fileSize: null },
      { type: 'photo', id: '2', url: `${baseUrl}/magic-jpg`, filename: null, fileSize: null },
      { type: 'animated_image', id: '3', url: `${baseUrl}/magic-gif`, filename: null, fileSize: null },
      { type: 'photo', id: '4', url: `${baseUrl}/magic-webp`, filename: null, fileSize: null },
      { type: 'video', id: '5', url: `${baseUrl}/magic-mp4`, filename: null, fileSize: null },
      { type: 'video', id: '6', url: `${baseUrl}/magic-mov`, filename: null, fileSize: null },
      { type: 'audio', id: '7', url: `${baseUrl}/magic-m4a`, filename: null, fileSize: null },
      { type: 'video', id: '8', url: `${baseUrl}/magic-webm`, filename: null, fileSize: null },
      { type: 'audio', id: '9', url: `${baseUrl}/magic-mp3`, filename: null, fileSize: null },
      { type: 'audio', id: '10', url: `${baseUrl}/magic-ogg`, filename: null, fileSize: null },
      { type: 'file', id: '11', url: `${baseUrl}/magic-pdf`, filename: null, fileSize: null },
      { type: 'file', id: '12', url: `${baseUrl}/magic-zip`, filename: null, fileSize: null },
      { type: 'photo', id: '13', url: `${baseUrl}/ct-svg`, filename: null, fileSize: null },
      { type: 'file', id: '14', url: `${baseUrl}/fallback-unknown-bin`, filename: null, fileSize: null },
      { type: 'audio', id: '15', url: `${baseUrl}/fallback-unknown-audio`, filename: null, fileSize: null },
      {
        type: 'file',
        id: '16',
        url: `${baseUrl}/named-doc`,
        filename: '../../escape/quarterly.docx',
        fileSize: null
      }
    ]);

    expect(result.hasOversizedMedia).toBe(false);
    expect(result.attachments).toHaveLength(16);

    const exts = result.attachments.map((a) => path.extname(a.filePath));
    expect(exts).toEqual([
      '.png',
      '.jpg',
      '.gif',
      '.webp',
      '.mp4',
      '.mov',
      '.m4a',
      '.webm',
      '.mp3',
      '.ogg',
      '.pdf',
      '.zip',
      '.svg',
      '.bin',
      '.mp3',
      '.docx'
    ]);

    expect(result.attachments[0].mediaType).toBe('image');
    expect(result.attachments[2].mediaType).toBe('image'); // animated_image -> image
    expect(result.attachments[4].mediaType).toBe('video');
    expect(result.attachments[8].mediaType).toBe('audio');
    expect(result.attachments[10].mediaType).toBe('file');
    expect(result.attachments[15].originalName).toContain('quarterly.docx');

    for (const att of result.attachments) {
      const rel = path.relative(mediaCacheDir, att.filePath);
      expect(rel.startsWith('..')).toBe(false);
      expect(path.isAbsolute(rel)).toBe(false);
      expect(fs.existsSync(att.filePath)).toBe(true);
      expect(att.fileSize).toBe(fs.statSync(att.filePath).size);
    }
  });

  it('aborts downloads exceeding maxBytes via Content-Length and leaves no file on disk', async () => {
    let bytesWrittenToSocket = 0;
    const { baseUrl } = await startTestServer((req, res) => {
      if (req.url === '/oversized-cl') {
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': String(10_000)
        });
        const chunk = Buffer.alloc(1000, 0x41);
        const interval = setInterval(() => {
          if (res.destroyed || res.writableEnded || bytesWrittenToSocket >= 10_000) {
            clearInterval(interval);
            res.end();
            return;
          }
          res.write(chunk);
          bytesWrittenToSocket += chunk.length;
        }, 10);
      }
    });

    const downloader = new MediaDownloader({
      mediaCacheDir,
      maxBytes: 1024
    });

    const result = await downloader.downloadAttachments('t1', 'm1', [
      { type: 'video', id: 'v1', url: `${baseUrl}/oversized-cl`, filename: 'big.mp4', fileSize: null }
    ]);

    expect(result.hasOversizedMedia).toBe(true);
    expect(result.attachments).toEqual([]);
    expect(listAllFilesRecursive(mediaCacheDir)).toEqual([]);
  });

  it('aborts chunked stream (without Content-Length) exceeding maxBytes and removes partial temp files', async () => {
    const { baseUrl } = await startTestServer((req, res) => {
      if (req.url === '/oversized-chunked') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream'
        });
        // Stream 4 chunks of 512 bytes = 2048 bytes (> 1024 limit) without Content-Length
        let sent = 0;
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(timer);
            return;
          }
          if (sent >= 4) {
            clearInterval(timer);
            res.end();
            return;
          }
          res.write(Buffer.alloc(512, 0x61));
          sent += 1;
        }, 10);
      }
    });

    const downloader = new MediaDownloader({
      mediaCacheDir,
      maxBytes: 1024
    });

    const result = await downloader.downloadAttachments('t1', 'm-chunk', [
      { type: 'file', id: 'f1', url: `${baseUrl}/oversized-chunked`, filename: 'stream.bin', fileSize: null }
    ]);

    expect(result.hasOversizedMedia).toBe(true);
    expect(result.attachments).toEqual([]);
    expect(listAllFilesRecursive(mediaCacheDir)).toEqual([]);
  });

  it('caps global concurrent downloads at maxConcurrent (default 2) across concurrent batches', async () => {
    let activeRequests = 0;
    let maxObservedConcurrency = 0;
    let totalRequests = 0;
    const releaseGates: Array<() => void> = [];

    const { baseUrl } = await startTestServer((req, res) => {
      totalRequests += 1;
      activeRequests += 1;
      if (activeRequests > maxObservedConcurrency) {
        maxObservedConcurrency = activeRequests;
      }
      releaseGates.push(() => {
        activeRequests -= 1;
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
        res.end(MOCK_PNG);
      });
    });

    const downloader = new MediaDownloader({ mediaCacheDir }); // default maxConcurrent = 2

    const batch1Promise = downloader.downloadAttachments('t1', 'msg-a', [
      { type: 'photo', id: '1', url: `${baseUrl}/a1`, filename: 'a1.png', fileSize: null },
      { type: 'photo', id: '2', url: `${baseUrl}/a2`, filename: 'a2.png', fileSize: null },
      { type: 'photo', id: '3', url: `${baseUrl}/a3`, filename: 'a3.png', fileSize: null }
    ]);
    const batch2Promise = downloader.downloadAttachments('t2', 'msg-b', [
      { type: 'photo', id: '4', url: `${baseUrl}/b1`, filename: 'b1.png', fileSize: null },
      { type: 'photo', id: '5', url: `${baseUrl}/b2`, filename: 'b2.png', fileSize: null }
    ]);

    await vi.waitFor(() => expect(releaseGates.length).toBe(2));
    await new Promise((r) => setTimeout(r, 40));
    expect(totalRequests).toBe(2);
    expect(maxObservedConcurrency).toBe(2);

    // Drain queued downloads one-by-one while verifying concurrency never exceeds 2
    while (totalRequests < 5 || releaseGates.length > 0) {
      const next = releaseGates.shift();
      if (next) {
        next();
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    const [res1, res2] = await Promise.all([batch1Promise, batch2Promise]);
    expect(totalRequests).toBe(5);
    expect(maxObservedConcurrency).toBe(2);
    expect(res1.attachments).toHaveLength(3);
    expect(res2.attachments).toHaveLength(2);
  });

  it('logs warning and continues remaining attachments when individual download returns 500 or times out', async () => {
    const logger = createMemoryLogger();
    const { baseUrl } = await startTestServer((req, res) => {
      if (req.url === '/fail-500') {
        res.writeHead(500);
        res.end('Internal Error');
        return;
      }
      if (req.url === '/slow-timeout') {
        // Deliberately never respond until client aborts
        return;
      }
      if (req.url === '/good-png') {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
        res.end(MOCK_PNG);
      }
    });

    const downloader = new MediaDownloader({
      mediaCacheDir,
      timeoutMs: 80,
      logger
    });

    const res = await downloader.downloadAttachments('t1', 'msg-err', [
      { type: 'photo', id: 'bad', url: `${baseUrl}/fail-500`, filename: null, fileSize: null },
      { type: 'photo', id: 'slow', url: `${baseUrl}/slow-timeout`, filename: null, fileSize: null },
      { type: 'photo', id: 'ok', url: `${baseUrl}/good-png`, filename: 'ok.png', fileSize: null }
    ]);

    expect(res.hasOversizedMedia).toBe(false);
    expect(res.failedCount).toBe(2);
    expect(res.attachments).toHaveLength(1);
    expect(path.basename(res.attachments[0].filePath)).toBe('ok.png');
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('MqttBotEngine', () => {
  let tmpDir: string;
  let mediaCacheDir: string;
  let db: AppDatabase;
  let servers: http.Server[] = [];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mqtt-engine-test-'));
    mediaCacheDir = path.join(tmpDir, 'media-cache');
    fs.mkdirSync(mediaCacheDir, { recursive: true });
    db = await AppDatabase.open(':memory:');
    servers = [];
  });

  afterEach(async () => {
    for (const s of servers) {
      s.closeAllConnections?.();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function startHttpFixture(
    handler: http.RequestListener
  ): Promise<{ server: http.Server; baseUrl: string }> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return { server, baseUrl: `http://127.0.0.1:${port}` };
  }

  async function setupEngine(opts?: {
    controlled?: ControlledClient;
    maxBytes?: number;
    minSendDelayMs?: number;
    pendingDownloadWaitMs?: number;
    onIncomingChatMessage?: (msg: IncomingBotMessage) => Promise<void> | void;
    translator?: {
      translateChineseToVietnamese: ReturnType<
        typeof vi.fn<GeminiTranslator['translateChineseToVietnamese']>
      >;
    };
    envGeminiApiKey?: string;
  }) {
    const controlled = opts?.controlled ?? createControlledClient();
    const transport: MessengerTransport = {
      connect: vi.fn(async () => controlled.client)
    };
    const sessionManager = new SessionManager({
      db,
      transport,
      reconnectDelaysMs: [50, 100]
    });
    await sessionManager.connectWithAppState(createValidAppStateJson());

    await db.upsertGroups([
      {
        threadId: 'group-1',
        threadUrl: 'https://www.messenger.com/t/group-1',
        name: 'Nhóm Chính',
        avatarUrl: null,
        isGroup: true
      },
      {
        threadId: 'group-unmonitored',
        threadUrl: 'https://www.messenger.com/t/group-unmonitored',
        name: 'Nhóm Không Theo Dõi',
        avatarUrl: null,
        isGroup: true
      }
    ]);
    await db.setGroupMonitored('group-1', true);

    const cacheCleaner = new CacheCleaner(db, mediaCacheDir);
    const downloader = new MediaDownloader({
      mediaCacheDir,
      maxBytes: opts?.maxBytes
    });
    const actionLock = new TabActionLock();
    const emittedEvents: WsServerEvent[] = [];
    const logger = createMemoryLogger();

    const engine = new MqttBotEngine({
      db,
      sessionManager,
      downloader,
      actionLock,
      cacheCleaner,
      onEvent: (ev) => emittedEvents.push(ev),
      onIncomingChatMessage: opts?.onIncomingChatMessage,
      translator: opts?.translator,
      envGeminiApiKey: opts?.envGeminiApiKey,
      logger,
      minSendDelayMs: opts?.minSendDelayMs ?? 0,
      pendingDownloadWaitMs: opts?.pendingDownloadWaitMs ?? 4000
    });

    engine.start();
    controlled.getUserInfoMock.mockClear();

    return {
      controlled,
      sessionManager,
      cacheCleaner,
      downloader,
      actionLock,
      emittedEvents,
      logger,
      engine
    };
  }

  it('caches text + HTTP image, resolves full name via LRU getUserInfo, notifies CacheCleaner, and resends in ONE single sendMessage call', async () => {
    const { baseUrl } = await startHttpFixture((req, res) => {
      if (req.url === '/photo.png') {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
        res.end(MOCK_PNG);
        return;
      }
      res.writeHead(404).end();
    });

    const controlled = createControlledClient({
      userNames: { '20001': 'Phạm Minh' }
    });
    const ctx = await setupEngine({ controlled });
    const notifySpy = vi.spyOn(ctx.cacheCleaner, 'notifyMessageCached');

    try {
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.text.img.1',
        senderId: '20001',
        body: 'Ảnh quan trọng',
        attachments: [
          {
            type: 'photo',
            id: 'att1',
            url: `${baseUrl}/photo.png`,
            filename: 'hoa-don.png',
            fileSize: MOCK_PNG.length
          }
        ],
        timestampMs: Date.now()
      });

      await vi.waitFor(async () => {
        const cached = await db.getCachedMessage('mid.text.img.1');
        expect(cached).not.toBeNull();
        expect(cached?.attachments).toHaveLength(1);
      });

      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(controlled.getUserInfoMock).toHaveBeenCalledWith(['20001']);

      // Second message from same sender uses LRU cache -> no duplicate getUserInfo call
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.text.2',
        senderId: '20001',
        body: 'Tin thứ hai',
        attachments: [],
        timestampMs: Date.now()
      });

      await vi.waitFor(async () => {
        const cached2 = await db.getCachedMessage('mid.text.2');
        expect(cached2?.senderName).toBe('Phạm Minh');
      });
      expect(controlled.getUserInfoMock).toHaveBeenCalledTimes(1);

      // Unsend first message -> ONE single sendMessage call with header text + attachmentPaths
      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.text.img.1',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });

      await vi.waitFor(() => {
        expect(controlled.sendMessageMock).toHaveBeenCalledTimes(1);
      });

      const [sentThread, sentPayload] = controlled.sendMessageMock.mock.calls[0];
      expect(sentThread).toBe('group-1');
      expect(sentPayload.body).toBe('[Phạm Minh] vừa thu hồi: Ảnh quan trọng');
      expect(sentPayload.attachmentPaths).toHaveLength(1);
      expect(fs.existsSync(sentPayload.attachmentPaths[0])).toBe(true);

      const logs = await db.listUnsendLogs();
      expect(logs[0]).toMatchObject({
        threadId: 'group-1',
        groupName: 'Nhóm Chính',
        senderName: 'Phạm Minh',
        textContent: 'Ảnh quan trọng',
        mediaCount: 1,
        actionTaken: 'RESENT',
        errorMessage: null
      });
      expect(ctx.emittedEvents.some((e) => e.type === 'unsend_logged')).toBe(true);
    } finally {
      await ctx.engine.stop();
    }
  });

  it('deduplicates concurrent in-flight getUserInfo calls per UID and falls back to DB / Người dùng <uid> on failure', async () => {
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });

    let failMode = false;
    const controlled = createControlledClient({
      onGetUserInfo: async (ids) => {
        if (failMode) {
          throw new Error('Graph API transient failure');
        }
        if (ids.includes('30001')) {
          await lookupGate;
        }
        return Object.fromEntries(ids.map((id) => [id, { name: `Full Name ${id}` }]));
      }
    });

    const ctx = await setupEngine({ controlled });

    try {
      await db.upsertGroups([
        {
          threadId: 'group-2',
          threadUrl: 'https://www.messenger.com/t/group-2',
          name: 'Nhóm Phụ',
          avatarUrl: null,
          isGroup: true
        }
      ]);
      await db.setGroupMonitored('group-2', true);

      // Seed prior message in DB for UID 30002 to test DB fallback when getUserInfo fails
      await db.saveCachedMessage(
        {
          localMsgId: 'mid.seed.30002',
          threadId: 'group-1',
          senderName: 'Nguyễn Văn B',
          senderKey: '30002',
          isSelf: false,
          textContent: 'seeded',
          hasOversizedMedia: false,
          unsendHandled: false,
          createdAt: Date.now() - 10_000
        },
        []
      );

      // Two messages from UID 30001 arrive concurrently across two groups while lookupGate is pending
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.inflight.1',
        senderId: '30001',
        body: 'Msg 1',
        attachments: [],
        timestampMs: Date.now()
      });
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-2',
        messageId: 'mid.inflight.2',
        senderId: '30001',
        body: 'Msg 2',
        attachments: [],
        timestampMs: Date.now()
      });

      await vi.waitFor(() => expect(controlled.getUserInfoMock).toHaveBeenCalledTimes(1));
      releaseLookup();

      await vi.waitFor(async () => {
        const c1 = await db.getCachedMessage('mid.inflight.1');
        const c2 = await db.getCachedMessage('mid.inflight.2');
        expect(c1?.senderName).toBe('Full Name 30001');
        expect(c2?.senderName).toBe('Full Name 30001');
      });
      expect(controlled.getUserInfoMock).toHaveBeenCalledTimes(1);

      // Now simulate getUserInfo failure -> fallback to DB name for 30002, and 'Người dùng 30003' for unknown
      failMode = true;
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.fallback.db',
        senderId: '30002',
        body: 'DB fallback',
        attachments: [],
        timestampMs: Date.now()
      });
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.fallback.uid',
        senderId: '30003',
        body: 'UID fallback',
        attachments: [],
        timestampMs: Date.now()
      });

      await vi.waitFor(async () => {
        const cDb = await db.getCachedMessage('mid.fallback.db');
        const cUid = await db.getCachedMessage('mid.fallback.uid');
        expect(cDb?.senderName).toBe('Nguyễn Văn B');
        expect(cUid?.senderName).toBe('Người dùng 30003');
      });
    } finally {
      await ctx.engine.stop();
    }
  });

  it('evicts oldest UID from LRU cache once size exceeds 1000', async () => {
    const controlled = createControlledClient();
    const ctx = await setupEngine({ controlled });

    try {
      // Send 1001 distinct UIDs (uid-0 through uid-1000)
      for (let i = 0; i <= 1000; i++) {
        controlled.emitEvent({
          type: 'message',
          threadId: 'group-1',
          messageId: `mid.lru.${i}`,
          senderId: `uid-${i}`,
          body: `hi ${i}`,
          attachments: [],
          timestampMs: Date.now() + i
        });
      }

      await vi.waitFor(async () => {
        expect(await db.getCachedMessage('mid.lru.1000')).not.toBeNull();
      });
      expect(controlled.getUserInfoMock).toHaveBeenCalledTimes(1001);

      // uid-1000 is still cached -> no extra getUserInfo call
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.lru.hit',
        senderId: 'uid-1000',
        body: 'hit',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => {
        expect(await db.getCachedMessage('mid.lru.hit')).not.toBeNull();
      });
      expect(controlled.getUserInfoMock).toHaveBeenCalledTimes(1001);

      // uid-0 was evicted from 1000-entry LRU -> triggers fresh getUserInfo call
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.lru.miss',
        senderId: 'uid-0',
        body: 'miss',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(() => expect(controlled.getUserInfoMock).toHaveBeenCalledTimes(1002));
    } finally {
      await ctx.engine.stop();
    }
  });

  it('resends native stickers and 👍 Like stickers back-to-back under TabActionLock', async () => {
    expect(LIKE_STICKER_IDS.has(DEFAULT_LIKE_STICKER_ID)).toBe(true);

    const callOrder: string[] = [];
    const controlled = createControlledClient({
      userNames: { '20001': 'Trần Lan' },
      onSendMessage: async (_threadId, payload) => {
        callOrder.push(payload.sticker ? `sticker:${payload.sticker}` : `body:${payload.body}`);
        return { messageId: `mid.sent.${callOrder.length}` };
      }
    });
    const ctx = await setupEngine({ controlled });

    try {
      // 1. Native custom sticker
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.sticker.custom',
        senderId: '20001',
        body: '',
        attachments: [
          { type: 'sticker', id: '99887766', url: 'https://scontent.xx/sticker.png', filename: null, fileSize: null }
        ],
        timestampMs: Date.now()
      });

      // 2. Native Like sticker (369239263222822)
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.sticker.like',
        senderId: '20001',
        body: '',
        attachments: [
          { type: 'sticker', id: '369239263222822', url: null, filename: null, fileSize: null }
        ],
        timestampMs: Date.now()
      });

      // 3. Text-only 👍 Like icon
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.text.like',
        senderId: '20001',
        body: ' 👍 ',
        attachments: [],
        timestampMs: Date.now()
      });

      await vi.waitFor(async () => {
        const c1 = await db.getCachedMessage('mid.sticker.custom');
        const c2 = await db.getCachedMessage('mid.sticker.like');
        const c3 = await db.getCachedMessage('mid.text.like');
        expect(c1?.stickerId).toBe('99887766');
        expect(c2?.specialIcon).toBe('like');
        expect(c3?.specialIcon).toBe('like');
      });

      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.sticker.custom',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });
      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.sticker.like',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });
      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.text.like',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });

      await vi.waitFor(() => {
        expect(controlled.sendMessageMock).toHaveBeenCalledTimes(6);
      });

      expect(callOrder).toEqual([
        'body:[Trần Lan] vừa thu hồi:',
        'sticker:99887766',
        'body:[Trần Lan] vừa thu hồi:',
        'sticker:369239263222822',
        'body:[Trần Lan] vừa thu hồi:  👍 ',
        `sticker:${DEFAULT_LIKE_STICKER_ID}`
      ]);
    } finally {
      await ctx.engine.stop();
    }
  });

  it('waits for slow in-flight download on fast unsend and appends oversized notice when > maxBytes', async () => {
    const { baseUrl } = await startHttpFixture((req, res) => {
      if (req.url === '/slow-ok.png') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
          res.end(MOCK_PNG);
        }, 90);
        return;
      }
      if (req.url === '/too-big.mp4') {
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': '5000' });
        res.end(Buffer.alloc(5000, 0x41));
        return;
      }
      res.writeHead(404).end();
    });

    const controlled = createControlledClient({
      userNames: { '20001': 'Lê Hải' }
    });
    const ctx = await setupEngine({
      controlled,
      maxBytes: 1024,
      pendingDownloadWaitMs: 2000
    });

    try {
      // 1. Slow image that finishes before pendingDownloadWaitMs
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.slow.img',
        senderId: '20001',
        body: '',
        attachments: [{ type: 'photo', id: 'p1', url: `${baseUrl}/slow-ok.png`, filename: null, fileSize: null }],
        timestampMs: Date.now()
      });

      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.slow.img')).not.toBeNull());

      // Unsend immediately while download (90ms) is still in-flight!
      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.slow.img',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });

      await vi.waitFor(() => expect(controlled.sendMessageMock).toHaveBeenCalledTimes(1));
      expect(controlled.sendMessageMock.mock.calls[0][1].attachmentPaths).toHaveLength(1);

      // 2. Oversized video (> maxBytes)
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.oversized',
        senderId: '20001',
        body: '',
        attachments: [{ type: 'video', id: 'v1', url: `${baseUrl}/too-big.mp4`, filename: 'huge.mp4', fileSize: null }],
        timestampMs: Date.now()
      });

      await vi.waitFor(async () => {
        const cached = await db.getCachedMessage('mid.oversized');
        expect(cached?.hasOversizedMedia).toBe(true);
      });

      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.oversized',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });

      await vi.waitFor(() => expect(controlled.sendMessageMock).toHaveBeenCalledTimes(2));
      expect(controlled.sendMessageMock.mock.calls[1][1]).toEqual({
        body: '[Lê Hải] vừa thu hồi: (Có tệp đính kèm vượt quá giới hạn gửi lại 10MB)'
      });
    } finally {
      await ctx.engine.stop();
    }
  });

  it('enforces group.isMonitored, antiUnsendEnabled, shouldIgnoreUnsend, self-ignore, atomic dedupe, and missing-file notice', async () => {
    const controlled = createControlledClient({
      uid: '10000111222333',
      userNames: {
        '20001': 'Phạm Minh',
        '20002': 'Người Bị Chặn'
      }
    });
    const ctx = await setupEngine({ controlled });

    try {
      // 1. Unmonitored group -> zero DB or getUserInfo work
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-unmonitored',
        messageId: 'mid.unmon.1',
        senderId: '20001',
        body: 'Should ignore unmonitored',
        attachments: [],
        timestampMs: Date.now()
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(await db.getCachedMessage('mid.unmon.1')).toBeNull();
      expect(controlled.getUserInfoMock).not.toHaveBeenCalled();

      // 2. Self-message (senderId === botUid) -> completely ignored
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.self.1',
        senderId: '10000111222333',
        body: 'Bot own message',
        attachments: [],
        timestampMs: Date.now()
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(await db.getCachedMessage('mid.self.1')).toBeNull();

      // 3. Atomic markUnsendHandled deduplication (2 unsend events -> 1 resend)
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.dedupe.1',
        senderId: '20001',
        body: 'Tin chỉ gửi lại 1 lần',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.dedupe.1')).not.toBeNull());

      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.dedupe.1',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });
      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.dedupe.1',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });
      await vi.waitFor(() => expect(controlled.sendMessageMock).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 40));
      expect(controlled.sendMessageMock).toHaveBeenCalledTimes(1);

      // 4. Ignore rule -> IGNORED log, no sendMessage
      await db.addIgnoredUser({
        scopeThreadId: 'group-1',
        matchType: 'sender_key',
        matchValue: '20002',
        note: 'Ignore 20002'
      });
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.ignored.1',
        senderId: '20002',
        body: 'Tin bị bỏ qua',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.ignored.1')).not.toBeNull());

      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.ignored.1',
        senderId: '20002',
        deletionTimestampMs: Date.now()
      });
      await vi.waitFor(async () => {
        const logs = await db.listUnsendLogs();
        expect(logs.some((l) => l.textContent === 'Tin bị bỏ qua' && l.actionTaken === 'IGNORED')).toBe(true);
      });
      expect(controlled.sendMessageMock).toHaveBeenCalledTimes(1);

      // 5. Missing cached attachment on disk -> appends missing count notice
      await db.saveCachedMessage(
        {
          localMsgId: 'mid.missing.file',
          threadId: 'group-1',
          senderName: 'Phạm Minh',
          senderKey: '20001',
          isSelf: false,
          textContent: 'Ảnh đã xóa cache',
          hasOversizedMedia: false,
          unsendHandled: false,
          createdAt: Date.now()
        },
        [
          {
            localMsgId: 'mid.missing.file',
            mediaType: 'image',
            filePath: path.join(mediaCacheDir, 'non-existent.png'),
            fileSize: 100,
            originalName: 'non-existent.png'
          }
        ]
      );
      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.missing.file',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });
      await vi.waitFor(() => expect(controlled.sendMessageMock).toHaveBeenCalledTimes(2));
      expect(controlled.sendMessageMock.mock.calls[1][1]).toEqual({
        body: '[Phạm Minh] vừa thu hồi: Ảnh đã xóa cache (Không tìm thấy 1 tệp đệm đã bị xóa)'
      });

      // 6. antiUnsendEnabled = false -> no resend on unsend
      await db.updateGroupSettings('group-1', { antiUnsendEnabled: false });
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.disabled.anti',
        senderId: '20001',
        body: 'Anti-unsend off',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.disabled.anti')).not.toBeNull());
      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.disabled.anti',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(controlled.sendMessageMock).toHaveBeenCalledTimes(2);
    } finally {
      await ctx.engine.stop();
    }
  });

  it('forwards @bot /event messages on non-blocking queue and respects botCommandsEnabled toggle', async () => {
    let releaseSlowHttp!: () => void;
    const slowHttpGate = new Promise<void>((resolve) => {
      releaseSlowHttp = resolve;
    });
    const { baseUrl } = await startHttpFixture(async (req, res) => {
      if (req.url === '/blocked-img') {
        await slowHttpGate;
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
        res.end(MOCK_PNG);
      }
    });

    const receivedCommands: IncomingBotMessage[] = [];
    const controlled = createControlledClient({
      userNames: { '20001': 'Minh Command' }
    });
    const ctx = await setupEngine({
      controlled,
      onIncomingChatMessage: async (msg) => {
        receivedCommands.push(msg);
      }
    });

    try {
      // Trigger a slow media download first to verify command forwarding is NOT blocked by downloads
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.slow.blocker',
        senderId: '20001',
        body: '',
        attachments: [{ type: 'photo', id: 'p1', url: `${baseUrl}/blocked-img`, filename: null, fileSize: null }],
        timestampMs: Date.now()
      });

      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.cmd.1',
        senderId: '20001',
        body: '@bot /event list',
        attachments: [],
        timestampMs: Date.now()
      });

      await vi.waitFor(() => expect(receivedCommands).toHaveLength(1));
      expect(receivedCommands[0]).toEqual({
        threadId: 'group-1',
        senderName: 'Minh Command',
        senderKey: '20001',
        isSelf: false,
        textContent: '@bot /event list'
      });

      // Disable botCommandsEnabled -> command must NOT be forwarded
      await db.updateGroupSettings('group-1', { botCommandsEnabled: false });
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.cmd.disabled',
        senderId: '20001',
        body: '@bot /event add 20:00 | Test',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.cmd.disabled')).not.toBeNull());
      await new Promise((r) => setTimeout(r, 40));
      expect(receivedCommands).toHaveLength(1);
    } finally {
      releaseSlowHttp();
      await ctx.engine.stop();
    }
  });

  it('implements sendMessageToGroup across MONITORING/PAUSED/STOPPED, getTabStatuses, syncTabs, and stream errors', async () => {
    const controlled = createControlledClient();
    const ctx = await setupEngine({ controlled });

    try {
      // Start idempotency check: second start() does not attach a second listener
      ctx.engine.start();
      expect(controlled.client.listen).toHaveBeenCalledTimes(1);

      expect(ctx.engine.getTabStatuses()).toEqual({
        'group-1': 'listening',
        'group-unmonitored': 'off'
      });

      await ctx.engine.syncTabs();
      expect(ctx.emittedEvents.at(-1)).toEqual({
        type: 'state_updated',
        status: 'MONITORING',
        tabStatuses: {
          'group-1': 'listening',
          'group-unmonitored': 'off'
        }
      });

      const sendOk = await ctx.engine.sendMessageToGroup('group-1', { text: 'Nhắc lịch họp' });
      expect(sendOk).toEqual({ sent: true });
      expect(controlled.sendMessageMock).toHaveBeenLastCalledWith('group-1', {
        body: 'Nhắc lịch họp'
      });

      // Pause monitoring -> tab status becomes off, sendMessageToGroup blocked unless allowWhenPaused
      await ctx.sessionManager.pauseMonitoring();
      expect(ctx.engine.getTabStatuses()).toEqual({
        'group-1': 'off',
        'group-unmonitored': 'off'
      });

      const blockedWhenPaused = await ctx.engine.sendMessageToGroup('group-1', { text: 'Blocked' });
      expect(blockedWhenPaused.sent).toBe(false);

      const allowedWhenPaused = await ctx.engine.sendMessageToGroup('group-1', {
        text: 'Manual send',
        allowWhenPaused: true,
        attachmentPaths: ['/tmp/poster.png']
      });
      expect(allowedWhenPaused).toEqual({ sent: true });
      expect(controlled.sendMessageMock).toHaveBeenLastCalledWith('group-1', {
        body: 'Manual send',
        attachmentPaths: ['/tmp/poster.png']
      });

      // Fatal MQTT stream error forwards to sessionManager.handleStreamError -> AUTH_REQUIRED
      controlled.emitError(new Error('Account Checkpoint required'));
      expect(ctx.sessionManager.getStatus()).toBe('AUTH_REQUIRED');

      const blockedWhenAuthRequired = await ctx.engine.sendMessageToGroup('group-1', {
        text: 'Nope',
        allowWhenPaused: true
      });
      expect(blockedWhenAuthRequired.sent).toBe(false);
    } finally {
      await ctx.engine.stop();
    }
  });

  it('records FAILED unsend log when client.sendMessage throws', async () => {
    const controlled = createControlledClient({
      userNames: { '20001': 'Minh' },
      onSendMessage: async () => {
        throw new Error('MQTT send timeout');
      }
    });
    const ctx = await setupEngine({ controlled });

    try {
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.fail.send',
        senderId: '20001',
        body: 'Tin gửi lại lỗi',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.fail.send')).not.toBeNull());

      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.fail.send',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });

      await vi.waitFor(async () => {
        const logs = await db.listUnsendLogs();
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({
          actionTaken: 'FAILED',
          errorMessage: 'MQTT send timeout'
        });
      });
    } finally {
      await ctx.engine.stop();
    }
  });

  it('proceeds after pendingDownloadWaitMs expires when a media download stalls and respects minSendDelayMs pacing', async () => {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const { baseUrl } = await startHttpFixture(async (req, res) => {
      if (req.url === '/very-slow.png') {
        await slowGate;
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
        res.end(MOCK_PNG);
      }
    });

    const sendTimestamps: number[] = [];
    const controlled = createControlledClient({
      userNames: { '20001': 'Phạm Minh' },
      onSendMessage: async () => {
        sendTimestamps.push(Date.now());
        return { messageId: `mid.paced.${sendTimestamps.length}` };
      }
    });
    const ctx = await setupEngine({
      controlled,
      pendingDownloadWaitMs: 60,
      minSendDelayMs: 80
    });

    try {
      // Stalled download + fast unsend -> proceeds after ~60ms without hanging
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.stalled.1',
        senderId: '20001',
        body: 'Tin kèm ảnh chậm',
        attachments: [{ type: 'photo', id: 'p1', url: `${baseUrl}/very-slow.png`, filename: null, fileSize: null }],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.stalled.1')).not.toBeNull());

      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.stalled.1',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });

      await vi.waitFor(() => expect(controlled.sendMessageMock).toHaveBeenCalledTimes(1));
      expect(controlled.sendMessageMock.mock.calls[0][1]).toEqual({
        body: '[Phạm Minh] vừa thu hồi: Tin kèm ảnh chậm'
      });

      // Two rapid sends on same thread must be spaced by >= ~70ms (minSendDelayMs = 80)
      await ctx.engine.sendMessageToGroup('group-1', { text: 'Paced send 2' });
      expect(sendTimestamps).toHaveLength(2);
      expect(sendTimestamps[1] - sendTimestamps[0]).toBeGreaterThanOrEqual(65);
    } finally {
      releaseSlow();
      await ctx.engine.stop();
    }
  });

  it('re-attaches MQTT listener automatically when SessionManager reconnects after transient stream error', async () => {
    const client1 = createControlledClient({ userNames: { '20001': 'Minh 1' } });
    const client2 = createControlledClient({ userNames: { '20001': 'Minh 1' } });
    let connectCount = 0;

    const transport: MessengerTransport = {
      connect: vi.fn(async () => {
        connectCount += 1;
        return connectCount === 1 ? client1.client : client2.client;
      })
    };
    const sessionManager = new SessionManager({
      db,
      transport,
      reconnectDelaysMs: [30, 60]
    });
    await sessionManager.connectWithAppState(createValidAppStateJson());

    await db.upsertGroups([
      {
        threadId: 'group-1',
        threadUrl: 'https://www.messenger.com/t/group-1',
        name: 'Nhóm Reconnect',
        avatarUrl: null,
        isGroup: true
      }
    ]);
    await db.setGroupMonitored('group-1', true);

    const engine = new MqttBotEngine({
      db,
      sessionManager,
      downloader: new MediaDownloader({ mediaCacheDir }),
      actionLock: new TabActionLock(),
      minSendDelayMs: 0
    });
    engine.start();

    try {
      // Transient drop on client1 -> reconnects to client2
      client1.emitError(new Error('ECONNRESET socket hang up'));
      await vi.waitFor(() => expect(sessionManager.getClient()).toBe(client2.client), {
        timeout: 2000
      });
      expect(client2.client.listen).toHaveBeenCalledTimes(1);

      client2.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.after.reconnect',
        senderId: '20001',
        body: 'Tin sau reconnect',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.after.reconnect')).not.toBeNull());

      client2.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.after.reconnect',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });
      await vi.waitFor(() => expect(client2.sendMessageMock).toHaveBeenCalledTimes(1));
      expect(client2.sendMessageMock).toHaveBeenCalledWith('group-1', {
        body: '[Minh 1] vừa thu hồi: Tin sau reconnect'
      });
    } finally {
      await engine.stop();
      await sessionManager.stop();
    }
  });

  it('ignores stale runEpoch continuations across rapid stop()/start(), ignores detached client listeners, skips download wait when antiUnsendEnabled is false, and filters Facebook User', async () => {
    // 1. Pre-check antiUnsendEnabled === false BEFORE waitForPendingDownload (no 3s stall)
    let releaseSlowImg!: () => void;
    const slowImgGate = new Promise<void>((resolve) => {
      releaseSlowImg = resolve;
    });
    let enteredSlowHttp!: () => void;
    const enteredSlowHttpPromise = new Promise<void>((resolve) => {
      enteredSlowHttp = resolve;
    });

    const { baseUrl } = await startHttpFixture(async (req, res) => {
      if (req.url === '/slow-stall.png') {
        enteredSlowHttp();
        await slowImgGate;
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
        res.end(MOCK_PNG);
        return;
      }
      res.writeHead(404).end();
    });

    let releaseUserLookup!: (val: Record<string, { name: string }>) => void;
    let blocked90001Once = false;
    const controlled = createControlledClient({
      onGetUserInfo: async (ids) => {
        if (ids.includes('90001') && !blocked90001Once) {
          blocked90001Once = true;
          return new Promise<Record<string, { name: string }>>((resolve) => {
            releaseUserLookup = resolve;
          });
        }
        if (ids.includes('90002')) {
          return { '90002': { name: 'Facebook User' } };
        }
        return Object.fromEntries(ids.map((id) => [id, { name: `Real Name ${id}` }]));
      }
    });

    // Keep an un-cleared callback handle to simulate a leaky client1 listener that keeps firing after disconnect/detach
    let rawClient1OnEvent: ((ev: MqttIncomingEvent) => void) | null = null;
    let rawClient1OnError: ((err: Error) => void) | null = null;
    const leakyClient1: MessengerApiClient = {
      ...controlled.client,
      listen: vi.fn((onEvent, onError) => {
        rawClient1OnEvent = onEvent;
        rawClient1OnError = onError;
        return () => {
          // Intentionally do NOT clear callbacks to prove engine guards client !== this.attachedClient
        };
      })
    };

    const client2 = createControlledClient({ userNames: { '90003': 'Client2 User' } });
    let connectAttempt = 0;
    const transport: MessengerTransport = {
      connect: vi.fn(async () => {
        connectAttempt += 1;
        return connectAttempt === 1 ? leakyClient1 : client2.client;
      })
    };
    const sessionManager = new SessionManager({
      db,
      transport,
      reconnectDelaysMs: [20, 50]
    });
    await sessionManager.connectWithAppState(createValidAppStateJson());

    await db.upsertGroups([
      {
        threadId: 'group-1',
        threadUrl: 'https://www.messenger.com/t/group-1',
        name: 'Nhóm Chính',
        avatarUrl: null,
        isGroup: true
      }
    ]);
    await db.setGroupMonitored('group-1', true);

    const engine = new MqttBotEngine({
      db,
      sessionManager,
      downloader: new MediaDownloader({ mediaCacheDir }),
      actionLock: new TabActionLock(),
      minSendDelayMs: 0,
      pendingDownloadWaitMs: 3000
    });
    engine.start();

    try {
      // A. Generic 'Facebook User' must NOT poison userNameCache or DB
      await db.saveCachedMessage(
        {
          localMsgId: 'mid.seed.90002',
          threadId: 'group-1',
          senderName: 'Tên Thật 90002',
          senderKey: '90002',
          isSelf: false,
          textContent: 'seed',
          hasOversizedMedia: false,
          unsendHandled: false,
          createdAt: Date.now() - 5000
        },
        []
      );
      rawClient1OnEvent!({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.fbuser.1',
        senderId: '90002',
        body: 'Test generic name',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => {
        const cached = await db.getCachedMessage('mid.fbuser.1');
        expect(cached?.senderName).toBe('Tên Thật 90002');
      });

      // B. Pre-check antiUnsendEnabled === false skips 3000ms waitForPendingDownload
      rawClient1OnEvent!({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.fastskip.1',
        senderId: '90002',
        body: 'Photo msg',
        attachments: [{ type: 'photo', id: 'p1', url: `${baseUrl}/slow-stall.png`, filename: null, fileSize: null }],
        timestampMs: Date.now()
      });
      await enteredSlowHttpPromise;
      await db.updateGroupSettings('group-1', { antiUnsendEnabled: false });

      const t0 = Date.now();
      rawClient1OnEvent!({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.fastskip.1',
        senderId: '90002',
        deletionTimestampMs: Date.now()
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(Date.now() - t0).toBeLessThan(500);
      expect(controlled.sendMessageMock).not.toHaveBeenCalled();

      // C. Stale inFlightDownloads & getUserInfo across stop()/start() epoch boundary
      await db.updateGroupSettings('group-1', { antiUnsendEnabled: true });

      // 1) Release slowImgGate AFTER stop() + start() -> epoch 1 download must NOT write attachments in epoch 2
      await engine.stop();
      engine.start();

      // Re-emit mid.fastskip.1 in epoch 2? First verify releasing epoch 1's download does NOT add attachments to mid.fastskip.1!
      releaseSlowImg();
      await new Promise((r) => setTimeout(r, 40));
      const fastSkipAfter = await db.getCachedMessage('mid.fastskip.1');
      expect(fastSkipAfter?.attachments).toEqual([]);

      // 2) Pending getUserInfo when stop() is called must NOT populate userNameCache once released
      rawClient1OnEvent!({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.epoch.1',
        senderId: '90001',
        body: 'Epoch 1 message',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(() => expect(typeof releaseUserLookup).toBe('function'));

      const stopPromise = engine.stop();
      releaseUserLookup({ '90001': { name: 'Old Epoch Stale Name' } });
      await stopPromise;
      engine.start();

      // New message from 90001 in new epoch must query fresh instead of using stale 'Old Epoch Stale Name'
      rawClient1OnEvent!({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.epoch.2',
        senderId: '90001',
        body: 'Epoch 2 message',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => {
        const cached = await db.getCachedMessage('mid.epoch.2');
        expect(cached?.senderName).toBe('Real Name 90001');
      });

      // D. Switch SessionManager to client2, then fire stale event/error from leaky client1 -> MUST be ignored!
      await sessionManager.connectWithAppState(createValidAppStateJson());
      expect(sessionManager.getClient()).toBe(client2.client);

      rawClient1OnEvent!({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.stale.client1',
        senderId: '90003',
        body: 'Should be dropped',
        attachments: [],
        timestampMs: Date.now()
      });
      rawClient1OnError!(new Error('Not logged in (1357001)'));
      await new Promise((r) => setTimeout(r, 40));

      expect(sessionManager.getStatus()).toBe('MONITORING');
      expect(sessionManager.getClient()).toBe(client2.client);
      expect(await db.getCachedMessage('mid.stale.client1')).toBeNull();
    } finally {
      releaseSlowImg();
      await engine.stop();
      await sessionManager.stop();
    }
  });

  it('sends Facebook cookies only to Facebook/FBSBX/FBCDN media hosts and rejects HTML login redirects', async () => {
    const seenHeaders: Array<{ url: string; cookie: string | null }> = [];
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenHeaders.push({ url, cookie: headers.get('cookie') });

      if (url.includes('login-redirect.mp4')) {
        return new Response('<!DOCTYPE html><html><body>Log in to Facebook</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' }
        });
      }

      return new Response(pngBytes, {
        status: 200,
        headers: { 'content-type': 'image/png' }
      });
    }) as unknown as typeof fetch;

    const cookieTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'au-cookie-media-'));
    const downloader = new MediaDownloader({
      mediaCacheDir: path.join(cookieTempDir, 'cookie-media-cache'),
      fetchFn: fakeFetch
    });

    try {
    const result = await downloader.downloadAttachments(
      'group-cookie',
      'msg-cookie-1',
      [
        {
          type: 'photo',
          id: 'p1',
          url: 'https://cdn.fbsbx.com/v/t59/photo.png',
          filename: 'photo.png',
          fileSize: pngBytes.length
        },
        {
          type: 'photo',
          id: 'p2',
          url: 'https://example.org/public.png',
          filename: 'public.png',
          fileSize: pngBytes.length
        },
        {
          type: 'video',
          id: 'v1',
          url: 'https://video.xx.fbcdn.net/login-redirect.mp4',
          filename: 'login-redirect.mp4',
          fileSize: null
        }
      ],
      { cookieHeader: 'c_user=10001; xs=secret_xs' }
    );

    expect(seenHeaders.find((h) => h.url.includes('cdn.fbsbx.com'))?.cookie).toBe(
      'c_user=10001; xs=secret_xs'
    );
    expect(seenHeaders.find((h) => h.url.includes('example.org'))?.cookie).toBeNull();
    // HTML login redirect for video MUST be rejected, leaving only the 2 valid PNGs!
    expect(result.attachments).toHaveLength(2);
    expect(result.attachments.every((a) => a.mediaType === 'image')).toBe(true);
    } finally {
      fs.rmSync(cookieTempDir, { recursive: true, force: true });
    }
  });

  it('formats plain-object and opaque Error("[object Object]") sendMessage failures cleanly without [object Object]', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'au-errfmt-'));
    const db = await AppDatabase.open(':memory:');
    await db.upsertGroups([
      {
        threadId: 'grp-err',
        threadUrl: 'https://www.messenger.com/t/grp-err',
        name: 'Nhóm Lỗi',
        avatarUrl: null,
        isGroup: true
      }
    ]);
    await db.setGroupMonitored('grp-err', true);

    const fakeClient: MessengerApiClient = {
      getCurrentUserId: () => '10001',
      getUserInfo: async () => ({ '20001': { name: 'Tester' } }),
      getThreadList: async () => [],
      sendMessage: vi.fn(async () => {
        throw { error: 1545012, errorDescription: 'Not a member of thread' };
      }),
      getAppState: () => [
        { key: 'c_user', value: '10001', domain: '.facebook.com', path: '/' },
        { key: 'xs', value: 'xs_ok', domain: '.facebook.com', path: '/' }
      ],
      listen: () => () => {},
      disconnect: async () => {}
    };
    const sm = new SessionManager({
      db,
      transport: { connect: async () => fakeClient },
      envAppState: JSON.stringify([
        { key: 'c_user', value: '10001', domain: '.facebook.com', path: '/' },
        { key: 'xs', value: 'xs_ok', domain: '.facebook.com', path: '/' }
      ])
    });
    const engine = new MqttBotEngine({
      db,
      sessionManager: sm,
      downloader: new MediaDownloader({ mediaCacheDir: path.join(tmp, 'cache') }),
      actionLock: new TabActionLock(),
      minSendDelayMs: 0
    });

    try {
      await sm.startHeadlessSession();
      engine.start();
      const res = await engine.sendMessageToGroup('grp-err', { text: 'Test event' });
      expect(res.sent).toBe(false);
      expect(res.error).toContain('Not a member of thread');
      expect(res.error).toContain('1545012');
      expect(res.error).not.toContain('[object Object]');
    } finally {
      await engine.stop();
      await sm.stop();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('caches share and location attachments as readable text and resends them on unsend', async () => {
    const controlled = createControlledClient({
      userNames: { '20001': 'Hoàng Mạnh Đạt' }
    });
    const ctx = await setupEngine({ controlled });

    try {
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.share.1',
        senderId: '20001',
        body: '',
        attachments: [
          {
            type: 'share',
            id: 'sh1',
            url: 'https://www.facebook.com/story.php?story_fbid=10242420235436471&id=1661156663',
            filename: null,
            fileSize: null,
            title: 'Bài viết chia sẻ',
            description: 'Mô tả ngắn'
          }
        ],
        timestampMs: Date.now()
      });

      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.loc.1',
        senderId: '20001',
        body: '',
        attachments: [
          {
            type: 'location',
            id: 'loc1',
            url: 'https://maps.google.com/?q=21.0,105.8',
            filename: null,
            fileSize: null,
            title: 'Cầu lông Cổ Loa'
          }
        ],
        timestampMs: Date.now()
      });

      await vi.waitFor(async () => {
        expect(await db.getCachedMessage('mid.share.1')).not.toBeNull();
        expect(await db.getCachedMessage('mid.loc.1')).not.toBeNull();
      });

      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.share.1',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });
      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.loc.1',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });

      await vi.waitFor(() => expect(controlled.sendMessageMock).toHaveBeenCalledTimes(2));
      expect(controlled.sendMessageMock.mock.calls[0][1].body).toContain('Bài viết chia sẻ');
      expect(controlled.sendMessageMock.mock.calls[0][1].body).toContain(
        'https://www.facebook.com/story.php?story_fbid=10242420235436471&id=1661156663'
      );
      expect(controlled.sendMessageMock.mock.calls[1][1].body).toContain('Cầu lông Cổ Loa');
      expect(controlled.sendMessageMock.mock.calls[1][1].body).toContain(
        'https://maps.google.com/?q=21.0,105.8'
      );
    } finally {
      await ctx.engine.stop();
    }
  });

  it('refuses to resend empty header-only message and logs FAILED instead of RESENT', async () => {
    const controlled = createControlledClient({
      userNames: { '20001': 'Vương Khắc Hoàn' }
    });
    const ctx = await setupEngine({ controlled });

    try {
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.empty.1',
        senderId: '20001',
        body: '   ',
        attachments: [],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.empty.1')).not.toBeNull());

      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.empty.1',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });

      await vi.waitFor(async () => {
        const logs = await db.listUnsendLogs();
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({
          actionTaken: 'FAILED',
          mediaCount: 0
        });
        expect(logs[0].errorMessage).toContain('Không có nội dung');
      });
      expect(controlled.sendMessageMock).not.toHaveBeenCalled();
    } finally {
      await ctx.engine.stop();
    }
  });

  it('persists failedMediaCount when download fails and logs clear media description on unsend', async () => {
    const { baseUrl } = await startHttpFixture((req, res) => {
      if (req.url === '/broken.jpg') {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (req.url === '/ok1.png' || req.url === '/ok2.png') {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
        res.end(MOCK_PNG);
        return;
      }
      res.writeHead(404).end();
    });

    const controlled = createControlledClient({
      userNames: { '20001': 'Nguyễn Test' }
    });
    const ctx = await setupEngine({ controlled });

    try {
      // 1. Download fails -> records failedMediaCount and notifies on unsend
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.dl.fail',
        senderId: '20001',
        body: '',
        attachments: [
          { type: 'photo', id: 'f1', url: `${baseUrl}/broken.jpg`, filename: 'x.jpg', fileSize: null }
        ],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => {
        const cached = await db.getCachedMessage('mid.dl.fail');
        expect(cached?.failedMediaCount).toBe(1);
      });

      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.dl.fail',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });
      await vi.waitFor(() => expect(controlled.sendMessageMock).toHaveBeenCalledTimes(1));
      expect(controlled.sendMessageMock.mock.calls[0][1].body).toBe(
        '[Nguyễn Test] vừa thu hồi: (Không thể tải 1 tệp đính kèm khi nhận tin)'
      );

      // 2. Multi-image without text -> sends all images in 1 call and logs descriptive textContent
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.multi.img',
        senderId: '20001',
        body: '',
        attachments: [
          { type: 'photo', id: 'p1', url: `${baseUrl}/ok1.png`, filename: '1.png', fileSize: MOCK_PNG.length },
          { type: 'photo', id: 'p2', url: `${baseUrl}/ok2.png`, filename: '2.png', fileSize: MOCK_PNG.length }
        ],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => {
        const cached = await db.getCachedMessage('mid.multi.img');
        expect(cached?.attachments).toHaveLength(2);
      });
      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.multi.img',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });
      await vi.waitFor(() => expect(controlled.sendMessageMock).toHaveBeenCalledTimes(2));
      expect(controlled.sendMessageMock.mock.calls[1][1].attachmentPaths).toHaveLength(2);

      const logs = await db.listUnsendLogs();
      const multiLog = logs.find((l) => l.mediaCount === 2);
      expect(multiLog?.textContent).toContain('2 ảnh');
    } finally {
      await ctx.engine.stop();
    }
  });

  it('falls back to downloading and sending stickerUri as image when native sticker send fails', async () => {
    const { baseUrl } = await startHttpFixture((req, res) => {
      if (req.url === '/sticker.png') {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
        res.end(MOCK_PNG);
        return;
      }
      res.writeHead(404).end();
    });

    const controlled = createControlledClient({
      userNames: { '20001': 'Trần Sticker' },
      onSendMessage: async (_threadId, payload) => {
        if (payload.sticker) {
          throw new Error('Sticker ID not available');
        }
        return { messageId: 'mid.fallback.ok' };
      }
    });
    const ctx = await setupEngine({ controlled });

    try {
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.sticker.fb',
        senderId: '20001',
        body: '',
        attachments: [
          {
            type: 'sticker',
            id: '777888999',
            url: `${baseUrl}/sticker.png`,
            filename: null,
            fileSize: null
          }
        ],
        timestampMs: Date.now()
      });
      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.sticker.fb')).not.toBeNull());

      controlled.emitEvent({
        type: 'message_unsend',
        threadId: 'group-1',
        messageId: 'mid.sticker.fb',
        senderId: '20001',
        deletionTimestampMs: Date.now()
      });

      await vi.waitFor(() => {
        const logs = controlled.sendMessageMock.mock.calls;
        expect(logs.some((c) => Array.isArray(c[1].attachmentPaths) && c[1].attachmentPaths.length === 1)).toBe(true);
      });
      const logs = await db.listUnsendLogs();
      expect(logs[0]).toMatchObject({
        actionTaken: 'RESENT',
        mediaCount: 1,
        errorMessage: null
      });
    } finally {
      await ctx.engine.stop();
    }
  });

  it('does not call translator when autoTranslateEnabled is false (default)', async () => {
    const translator = {
      translateChineseToVietnamese: vi.fn(async () => 'Tối nay ăn gì?')
    };
    await db.updateGeminiApiKey('AIza-test-db-key');
    const controlled = createControlledClient({
      userNames: { '20001': 'Nguyễn Minh' }
    });
    const ctx = await setupEngine({ controlled, translator });

    try {
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.zh.off',
        senderId: '20001',
        body: '今天晚上吃什么？',
        attachments: [],
        timestampMs: Date.now()
      });

      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.zh.off')).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(translator.translateChineseToVietnamese).not.toHaveBeenCalled();
      expect(controlled.sendMessageMock).not.toHaveBeenCalled();
    } finally {
      await ctx.engine.stop();
    }
  });

  it('translates Chinese message with recent context (excluding current) and replies using template safely', async () => {
    const translator = {
      translateChineseToVietnamese: vi.fn<GeminiTranslator['translateChineseToVietnamese']>(
        async () => 'Tối nay ăn gì? Giá $& $$'
      )
    };
    await db.updateGeminiApiKey('AIza-test-db-key');
    await db.updateSettings({
      translateModel: 'gemini-3.5-flash-lite',
      translateContextCount: 5,
      translateTemplate: '[Dịch - {{sender}}]: {{translation}}'
    });
    const controlled = createControlledClient({
      userNames: { '20001': 'Nguyễn Minh', '20002': 'Trần Lan' }
    });
    const ctx = await setupEngine({ controlled, translator });
    await db.updateGroupSettings('group-1', { autoTranslateEnabled: true });

    try {
      await db.saveCachedMessage(
        {
          localMsgId: 'mid.ctx.1',
          threadId: 'group-1',
          senderName: 'Trần Lan',
          senderKey: '20002',
          isSelf: false,
          textContent: 'Đói quá mọi người ơi',
          hasOversizedMedia: false,
          unsendHandled: false,
          createdAt: Date.now() - 2000
        },
        []
      );

      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.zh.1',
        senderId: '20001',
        body: '今天晚上吃什么？',
        attachments: [],
        timestampMs: Date.now()
      });

      await vi.waitFor(() => expect(controlled.sendMessageMock).toHaveBeenCalledTimes(1));

      expect(translator.translateChineseToVietnamese).toHaveBeenCalledTimes(1);
      const req = translator.translateChineseToVietnamese.mock.calls[0][0];
      expect(req).toMatchObject({
        apiKey: 'AIza-test-db-key',
        model: 'gemini-3.5-flash-lite',
        senderName: 'Nguyễn Minh',
        text: '今天晚上吃什么？'
      });
      expect(req.context).toHaveLength(1);
      expect(req.context[0]).toMatchObject({
        senderName: 'Trần Lan',
        textContent: 'Đói quá mọi người ơi'
      });

      expect(controlled.sendMessageMock).toHaveBeenCalledWith('group-1', {
        body: '[Dịch - Nguyễn Minh]: Tối nay ăn gì? Giá $& $$',
        replyToMessageId: 'mid.zh.1'
      });
    } finally {
      await ctx.engine.stop();
    }
  });

  it('does not call translator for Chinese @mentions (with or without mentions metadata)', async () => {
    const translator = {
      translateChineseToVietnamese: vi.fn(async () => 'should not run')
    };
    const controlled = createControlledClient({
      userNames: { '20001': 'Nguyễn Minh', '20002': '阮俊平' }
    });
    const ctx = await setupEngine({
      controlled,
      translator,
      envGeminiApiKey: 'AIza-test-env-key'
    });
    await db.updateGroupSettings('group-1', { autoTranslateEnabled: true });

    try {
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.mention.meta',
        senderId: '20001',
        body: '@阮俊平 xuống đê',
        mentions: { '20002': '@阮俊平' },
        attachments: [],
        timestampMs: Date.now()
      });

      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.mention.plain',
        senderId: '20001',
        body: '@阮俊平 xuống đê',
        attachments: [],
        timestampMs: Date.now() + 10
      });

      await vi.waitFor(async () => {
        expect(await db.getCachedMessage('mid.mention.meta')).not.toBeNull();
        expect(await db.getCachedMessage('mid.mention.plain')).not.toBeNull();
      });
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(translator.translateChineseToVietnamese).not.toHaveBeenCalled();
      expect(controlled.sendMessageMock).not.toHaveBeenCalled();
    } finally {
      await ctx.engine.stop();
    }
  });

  it('does not call translator for @bot /event commands', async () => {
    const translator = {
      translateChineseToVietnamese: vi.fn(async () => 'should not run')
    };
    const controlled = createControlledClient({
      userNames: { '20001': 'Nguyễn Minh' }
    });
    const ctx = await setupEngine({
      controlled,
      translator,
      envGeminiApiKey: 'AIza-test-env-key'
    });
    await db.updateGroupSettings('group-1', { autoTranslateEnabled: true });

    try {
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.cmd.zh',
        senderId: '20001',
        body: '@bot /event list 今天',
        attachments: [],
        timestampMs: Date.now()
      });

      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.cmd.zh')).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(translator.translateChineseToVietnamese).not.toHaveBeenCalled();
      expect(controlled.sendMessageMock).not.toHaveBeenCalled();
    } finally {
      await ctx.engine.stop();
    }
  });

  it('does not call translator when Gemini API key is missing in both DB and env', async () => {
    const translator = {
      translateChineseToVietnamese: vi.fn(async () => 'should not run')
    };
    const controlled = createControlledClient({
      userNames: { '20001': 'Nguyễn Minh' }
    });
    const ctx = await setupEngine({ controlled, translator });
    await db.updateGroupSettings('group-1', { autoTranslateEnabled: true });

    try {
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.nokey.zh',
        senderId: '20001',
        body: '今天天气很好',
        attachments: [],
        timestampMs: Date.now()
      });

      await vi.waitFor(async () => expect(await db.getCachedMessage('mid.nokey.zh')).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(translator.translateChineseToVietnamese).not.toHaveBeenCalled();
      expect(controlled.sendMessageMock).not.toHaveBeenCalled();
    } finally {
      await ctx.engine.stop();
    }
  });

  it('aborts sending translation reply if engine stops while Gemini request is pending', async () => {
    let resolveTranslate!: (val: string | null) => void;
    const translator = {
      translateChineseToVietnamese: vi.fn(
        () =>
          new Promise<string | null>((resolve) => {
            resolveTranslate = resolve;
          })
      )
    };
    await db.updateGeminiApiKey('AIza-test-db-key');
    const controlled = createControlledClient({
      userNames: { '20001': 'Nguyễn Minh' }
    });
    const ctx = await setupEngine({ controlled, translator });
    await db.updateGroupSettings('group-1', { autoTranslateEnabled: true });

    controlled.emitEvent({
      type: 'message',
      threadId: 'group-1',
      messageId: 'mid.stop.zh',
      senderId: '20001',
      body: '你好世界',
      attachments: [],
      timestampMs: Date.now()
    });

    await vi.waitFor(() => expect(translator.translateChineseToVietnamese).toHaveBeenCalledTimes(1));

    const stopPromise = ctx.engine.stop();
    resolveTranslate('Xin chào thế giới');
    await stopPromise;

    expect(controlled.sendMessageMock).not.toHaveBeenCalled();
  });

  it('aborts sending translation reply if autoTranslateEnabled is disabled while Gemini request is pending', async () => {
    let resolveTranslate!: (val: string | null) => void;
    const translator = {
      translateChineseToVietnamese: vi.fn(
        () =>
          new Promise<string | null>((resolve) => {
            resolveTranslate = resolve;
          })
      )
    };
    await db.updateGeminiApiKey('AIza-test-db-key');
    const controlled = createControlledClient({
      userNames: { '20001': 'Nguyễn Minh' }
    });
    const ctx = await setupEngine({ controlled, translator });
    await db.updateGroupSettings('group-1', { autoTranslateEnabled: true });

    try {
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.disable.zh',
        senderId: '20001',
        body: '明天见',
        attachments: [],
        timestampMs: Date.now()
      });

      await vi.waitFor(() => expect(translator.translateChineseToVietnamese).toHaveBeenCalledTimes(1));

      await db.updateGroupSettings('group-1', { autoTranslateEnabled: false });
      resolveTranslate('Hẹn gặp ngày mai');
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(controlled.sendMessageMock).not.toHaveBeenCalled();
    } finally {
      await ctx.engine.stop();
    }
  });

  it('logs warning and does not fall back to non-reply send when reply send fails', async () => {
    const translator = {
      translateChineseToVietnamese: vi.fn(async () => 'Xin chào')
    };
    const secretKey = 'AIza-super-secret-key';
    await db.updateGeminiApiKey(secretKey);
    const controlled = createControlledClient({
      userNames: { '20001': 'Nguyễn Minh' },
      onSendMessage: async () => {
        throw new Error(`Reply rejected for ${secretKey}`);
      }
    });
    const ctx = await setupEngine({ controlled, translator });
    await db.updateGroupSettings('group-1', { autoTranslateEnabled: true });

    try {
      controlled.emitEvent({
        type: 'message',
        threadId: 'group-1',
        messageId: 'mid.reply.err',
        senderId: '20001',
        body: '你好',
        attachments: [],
        timestampMs: Date.now()
      });

      await vi.waitFor(() => expect(controlled.sendMessageMock).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(ctx.logger.warn).toHaveBeenCalled());

      expect(controlled.sendMessageMock).toHaveBeenCalledTimes(1);
      expect(controlled.sendMessageMock.mock.calls[0][1].replyToMessageId).toBe('mid.reply.err');

      const warnCalls = JSON.stringify((ctx.logger.warn as ReturnType<typeof vi.fn>).mock.calls);
      expect(warnCalls).toContain('Failed to send Chinese translation reply');
      expect(warnCalls).not.toContain(secretKey);
    } finally {
      await ctx.engine.stop();
    }
  });
});
