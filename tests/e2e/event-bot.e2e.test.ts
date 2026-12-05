import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { EventSchedulerService } from '../../src/core/event-scheduler.js';
import { TabActionLock } from '../../src/core/tab-action-lock.js';
import { startApplication } from '../../src/index.js';
import { ComposerAutomator } from '../../src/messenger/composer-automator.js';
import { GroupDiscoveryService } from '../../src/messenger/group-discovery.js';
import { GroupWatcherPool } from '../../src/messenger/group-watcher-pool.js';
import { MediaHarvester } from '../../src/messenger/media-harvester.js';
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

interface MockSubmission {
  threadId: string;
  submittedText: string;
  attachedFiles: string[];
  timestamp: number;
}

function createMockMessengerServer() {
  const submissions: MockSubmission[] = [];
  const visitedThreads: string[] = [];

  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const urlObj = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (pathname === '/__mock/submit' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as MockSubmission;
          submissions.push(parsed);
        } catch {
          // Ignore malformed test callback
        }
        res.writeHead(204).end();
      });
      return;
    }

    if (pathname === '/__mock/page-visit' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { threadId?: string };
          if (parsed.threadId) {
            visitedThreads.push(parsed.threadId);
          }
        } catch {
          // Ignore
        }
        res.writeHead(204).end();
      });
      return;
    }

    if (pathname === '/assets/avatar-small.png' || pathname.startsWith('/assets/photo')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
      res.end(MOCK_PNG);
      return;
    }

    if (pathname === '/messenger-home') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <header>
          <a href="https://www.facebook.com/profile.php?id=100099001122" data-bot-profile="true">Nick Phụ Bot</a>
        </header>
        <div role="navigation" aria-label="Danh sách cuộc trò chuyện">
          <a href="/t/5001/" aria-label="Nhóm chat: Nhóm Test 1"><span dir="auto">Nhóm Test 1</span></a>
          <a href="/t/5002/" aria-label="Nhóm chat: Nhóm Test 2"><span dir="auto">Nhóm Test 2</span></a>
          <a href="/t/5003/" aria-label="Nhóm chat: Nhóm Ngoài 3"><span dir="auto">Nhóm Ngoài 3</span></a>
        </div>
        <div role="main"></div>
      </body></html>`);
      return;
    }

    const threadMatch = pathname.match(/^\/t\/(\d+)\/?$/);
    if (threadMatch) {
      const threadId = threadMatch[1];
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <div role="main" style="height:400px;overflow-y:auto;">
          <div role="log" id="chat-log" aria-label="Tin nhắn trong cuộc trò chuyện">
            <div data-scope="messages_table" tabindex="0"><h3 dir="auto">Nhóm ${threadId}</h3></div>
          </div>
          <input type="file" multiple style="display:none;" />
          <div role="textbox" contenteditable="true" aria-label="Tin nhắn" style="min-height:36px;border:1px solid #ccc;white-space:pre-wrap;"></div>
        </div>
        <script>
          const THREAD_ID = ${JSON.stringify(threadId)};
          window.__submissions = [];
          window.__pendingFiles = [];
          window.__mentionPopupOpen = false;

          fetch('/__mock/page-visit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ threadId: THREAD_ID })
          }).catch(() => {});

          const chatLog = document.getElementById('chat-log');
          const fileInput = document.querySelector('input[type="file"]');
          const textbox = document.querySelector('[role="textbox"][contenteditable="true"]');

          fileInput.addEventListener('change', () => {
            window.__pendingFiles = Array.from(fileInput.files || []).map((f) => f.name);
          });

          textbox.addEventListener('keydown', (e) => {
            if (e.key === '@') {
              window.__mentionPopupOpen = true;
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (window.__mentionPopupOpen) {
                window.__mentionPopupOpen = false;
                return;
              }
              const text = textbox.innerText.replace(/\\r\\n/g, '\\n').replace(/\\n$/, '');
              const files = [...window.__pendingFiles];
              const entry = {
                threadId: THREAD_ID,
                submittedText: text,
                attachedFiles: files,
                timestamp: Date.now()
              };
              window.__submissions.push(entry);
              fetch('/__mock/submit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(entry)
              }).catch(() => {});

              textbox.innerHTML = '';
              window.__pendingFiles = [];
              fileInput.value = '';

              const botMid = 'mid.$bot_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
              const row = document.createElement('div');
              row.id = 'row-' + botMid;
              row.setAttribute('data-scope', 'messages_table');
              row.setAttribute('data-message-id', botMid);
              row.setAttribute('aria-roledescription', 'tin nhắn');
              row.setAttribute('aria-label', 'Lúc 15:00, Bạn: ' + text);
              row.innerHTML = '<h4 dir="auto"><span>Bạn đã gửi</span></h4>' +
                (text ? '<span dir="auto"><div dir="auto"></div></span>' : '') +
                (files.length > 0 ? '<div aria-label="Mở ảnh"><img src="/assets/photo-1.png" style="width:180px;height:120px;" /></div>' : '');
              if (text) {
                row.querySelector('span[dir="auto"] > div[dir="auto"]').innerText = text;
              }
              chatLog.appendChild(row);
            }
          });

          window.__simSend = (opts) => {
            const row = document.createElement('div');
            row.id = opts.domId;
            row.setAttribute('data-scope', 'messages_table');
            row.setAttribute('data-message-id', opts.mid);
            row.setAttribute('aria-roledescription', 'tin nhắn');
            row.setAttribute('aria-label', 'Lúc 15:10, ' + (opts.isSelf ? 'Bạn' : opts.senderShort) + ': ' + (opts.text || 'Đính kèm'));

            let html = '';
            if (!opts.isSelf) {
              html += '<img src="/assets/avatar-small.png" alt="' + (opts.senderFull || opts.senderShort) + '" style="width:28px;height:28px;display:inline-block;" />';
              if (opts.senderHref) {
                html += '<a href="' + opts.senderHref + '" aria-label="' + (opts.senderFull || opts.senderShort) + '"></a>';
              }
              html += '<h4 dir="auto"><span>' + opts.senderShort + '</span></h4>';
            } else {
              html += '<h4 dir="auto"><span>Bạn đã gửi</span></h4>';
            }
            if (opts.text) {
              html += '<span dir="auto"><div dir="auto" class="msg-bubble"></div></span>';
            }
            row.innerHTML = html;
            if (opts.text) {
              row.querySelector('.msg-bubble').textContent = opts.text;
            }
            chatLog.appendChild(row);
          };

          window.__simUnsend = (domId, senderShort, isSelf, replaceWholeNode) => {
            const oldRow = document.getElementById(domId);
            if (!oldRow) return;
            const mid = oldRow.getAttribute('data-message-id');
            const aria = 'Lúc 15:12, ' + (isSelf ? 'Bạn' : senderShort) + ': Tin nhắn đã xóa';
            const notice = isSelf ? 'Bạn đã xóa một tin nhắn' : (senderShort + ' đã xóa một tin nhắn');
            const inner =
              (!isSelf ? '<img src="/assets/avatar-small.png" alt="' + senderShort + '" style="width:28px;height:28px;" /><h4 dir="auto"><span>' + senderShort + '</span></h4>' : '<h4 dir="auto"><span>Bạn đã gửi</span></h4>') +
              '<span dir="auto"><div dir="auto">' + notice + '</div></span>';
            if (replaceWholeNode) {
              const nextRow = document.createElement('div');
              nextRow.id = domId;
              nextRow.setAttribute('data-scope', 'messages_table');
              nextRow.setAttribute('data-message-id', mid);
              nextRow.setAttribute('aria-roledescription', 'tin nhắn');
              nextRow.setAttribute('aria-label', aria);
              nextRow.innerHTML = inner;
              oldRow.replaceWith(nextRow);
            } else {
              oldRow.setAttribute('aria-label', aria);
              oldRow.innerHTML = inner;
            }
          };
        </script>
      </body></html>`);
      return;
    }

    res.writeHead(404).end();
  });

  return {
    server,
    getSubmissions: (threadId?: string) =>
      threadId ? submissions.filter((s) => s.threadId === threadId) : [...submissions],
    getVisitedThreads: () => [...visitedThreads]
  };
}

describe('Event Bot E2E Integration', () => {
  const tempRoots: string[] = [];

  function createTempRoot(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('wires EventSchedulerService and eventAttachmentsDir cleanly in startApplication (src/index.ts)', async () => {
    const tempRoot = createTempRoot('au-event-boot-');
    const dataDir = path.join(tempRoot, 'app-data');

    const app = await startApplication({
      dataDir,
      port: 0,
      headlessOnly: true,
      autoResumeSession: false
    });

    try {
      const eventAttachmentsDir = path.join(dataDir, 'event-attachments');
      expect(fs.existsSync(eventAttachmentsDir)).toBe(true);

      const createRes = await fetch(`${app.dashboardUrl}/api/events`, {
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
      expect(createRes.status).toBe(201);
      const createdJson = (await createRes.json()) as {
        event: { id: number; attachments: Array<{ filePath: string }> };
      };
      const savedPath = path.resolve(createdJson.event.attachments[0].filePath);
      expect(savedPath.startsWith(path.resolve(eventAttachmentsDir) + path.sep)).toBe(true);
      expect(fs.existsSync(savedPath)).toBe(true);

      // Must NOT return 503 ("Bộ lập lịch sự kiện chưa sẵn sàng"); scheduler is wired and responds 200
      const sendNowRes = await fetch(
        `${app.dashboardUrl}/api/events/${createdJson.event.id}/send-now`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}'
        }
      );
      expect(sendNowRes.status).toBe(200);
      const sendNowJson = (await sendNowRes.json()) as {
        ok: boolean;
        result: { ok: boolean; error?: string };
      };
      expect(sendNowJson.ok).toBe(false);
      expect(sendNowJson.result.error).toContain('Phiên Messenger chưa sẵn sàng');

      const delRes = await fetch(`${app.dashboardUrl}/api/events/${createdJson.event.id}`, {
        method: 'DELETE'
      });
      expect(delRes.status).toBe(200);
      expect(fs.existsSync(path.join(eventAttachmentsDir, String(createdJson.event.id)))).toBe(false);
    } finally {
      await app.shutdown();
    }
  });

  it('executes all 4 Event Bot E2E scenarios end-to-end across simulated Messenger groups', async () => {
    const tempRoot = createTempRoot('au-event-e2e-');
    const sim = createMockMessengerServer();
    await new Promise<void>((resolve) => sim.server.listen(0, '127.0.0.1', () => resolve()));
    const simBaseUrl = `http://127.0.0.1:${(sim.server.address() as AddressInfo).port}`;

    const db = new AppDatabase(':memory:');
    const mediaCacheDir = path.join(tempRoot, 'media-cache');
    const profileDir = path.join(tempRoot, 'browser-profile');
    const eventAttachmentsDir = path.join(tempRoot, 'event-attachments');
    fs.mkdirSync(mediaCacheDir, { recursive: true });
    fs.mkdirSync(eventAttachmentsDir, { recursive: true });

    const cacheCleaner = new CacheCleaner(db, mediaCacheDir);
    const actionLock = new TabActionLock();
    const harvester = new MediaHarvester(mediaCacheDir, actionLock);
    const composer = new ComposerAutomator(actionLock, 120, 5000);
    const groupDiscovery = new GroupDiscoveryService(db);

    let appServer: Awaited<ReturnType<typeof createAppServer>> | null = null;
    const sessionManager = new SessionManager(profileDir, db, () => {
      void appServer?.broadcastState();
    });
    const watcherPool = new GroupWatcherPool({
      db,
      sessionManager,
      harvester,
      composer,
      onEvent: (evt) => appServer?.broadcast(evt),
      watchdogIntervalMs: 30_000
    });
    const eventScheduler = new EventSchedulerService({
      db,
      getSessionStatus: () => sessionManager.getStatus(),
      sender: watcherPool,
      eventAttachmentsDir,
      onEvent: (evt) => appServer?.broadcast(evt),
      commandCooldownMs: 50
    });
    watcherPool.setIncomingChatMessageHandler((msg) =>
      eventScheduler.handleIncomingChatMessage(msg)
    );

    appServer = await createAppServer({
      db,
      cacheCleaner,
      sessionManager: {
        getStatus: () => sessionManager.getStatus(),
        getContext: () => sessionManager.getContext(),
        openLoginWindow: () => sessionManager.openLoginWindow(`${simBaseUrl}/messenger-home`),
        startHeadlessSession: () =>
          sessionManager.startHeadlessSession(`${simBaseUrl}/messenger-home`),
        pauseMonitoring: () => sessionManager.pauseMonitoring(),
        resumeMonitoring: () => sessionManager.resumeMonitoring()
      },
      groupDiscovery: {
        scanGroups: (ctx) => groupDiscovery.scanGroups(ctx, `${simBaseUrl}/messenger-home`),
        addManualGroupUrl: (url, name) => groupDiscovery.addManualGroupUrl(url, name)
      },
      watcherPool,
      eventScheduler,
      eventAttachmentsDir
    });

    await appServer.listen(0, '127.0.0.1');
    const apiPort = (appServer.fastify.server.address() as AddressInfo).port;
    const wsClient = new WebSocket(`ws://127.0.0.1:${apiPort}/ws`);
    const wsEvents: WsServerEvent[] = [];
    wsClient.on('message', (data) => {
      wsEvents.push(JSON.parse(data.toString()) as WsServerEvent);
    });

    try {
      const startRes = await appServer.fastify.inject({
        method: 'POST',
        url: '/api/session/start-headless'
      });
      expect(startRes.statusCode).toBe(200);
      expect(startRes.json()).toEqual({ ok: true, status: 'MONITORING' });
      expect(db.getSettings().botName).toBe('Nick Phụ Bot');

      await appServer.fastify.inject({ method: 'POST', url: '/api/groups/scan' });
      db.upsertGroups([
        { threadId: '5001', threadUrl: `${simBaseUrl}/t/5001`, name: 'Nhóm Test 1', avatarUrl: null },
        { threadId: '5002', threadUrl: `${simBaseUrl}/t/5002`, name: 'Nhóm Test 2', avatarUrl: null },
        { threadId: '5003', threadUrl: `${simBaseUrl}/t/5003`, name: 'Nhóm Ngoài 3', avatarUrl: null }
      ]);

      await appServer.fastify.inject({
        method: 'PATCH',
        url: '/api/groups/5001',
        payload: { isMonitored: true }
      });
      await appServer.fastify.inject({
        method: 'PATCH',
        url: '/api/groups/5002',
        payload: { isMonitored: true }
      });
      // Keep 5003 explicitly unmonitored
      expect(db.listGroups().find((g) => g.threadId === '5003')?.isMonitored).toBe(false);

      await appServer.fastify.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: { eventInterGroupDelayMs: 1000 }
      });

      const getTabPage = (tid: string) =>
        sessionManager
          .getContext()!
          .pages()
          .find((p) => p.url().endsWith(`/t/${tid}`));

      const page5001 = getTabPage('5001')!;
      const page5002 = getTabPage('5002')!;
      expect(page5001).toBeDefined();
      expect(page5002).toBeDefined();
      expect(getTabPage('5003')).toBeUndefined();

      // --- Scenario 1: @Nick Phụ Bot /event --all now | Họp gấp 18h -> BOTH 5001 & 5002, zero self-trigger loop ---
      await page5001.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-ev-s1',
          mid: 'mid.$ev_s1',
          senderShort: 'Hiệp',
          senderFull: 'Nguyễn Hoàng Hiệp',
          senderHref: 'https://www.facebook.com/nguyen.hoang.hiep',
          text: '@Nick Phụ Bot /event --all now | Họp gấp 18h'
        });
      });

      await vi.waitFor(
        () => {
          const subs5001 = sim.getSubmissions('5001');
          const subs5002 = sim.getSubmissions('5002');
          expect(subs5001.length).toBeGreaterThanOrEqual(1);
          expect(subs5002.length).toBeGreaterThanOrEqual(1);
          expect(subs5001[0].submittedText).toContain('Nguyễn Hoàng Hiệp');
          expect(subs5001[0].submittedText).toContain('Họp gấp 18h');
          expect(subs5002[0].submittedText).toContain('Nguyễn Hoàng Hiệp');
          expect(subs5002[0].submittedText).toContain('Họp gấp 18h');
        },
        { timeout: 10_000 }
      );

      // Confirm zero self-trigger loop after broadcast completes (even if bot message contains /event syntax)
      await page5001.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-ev-self-loop-guard',
          mid: 'mid.$ev_self_loop_guard',
          senderShort: 'Bạn',
          isSelf: true,
          text: '@Nick Phụ Bot /event --all now | Tin tự gửi không được kích hoạt lại'
        });
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(sim.getSubmissions('5001')).toHaveLength(1);
      expect(sim.getSubmissions('5002')).toHaveLength(1);
      expect(db.listScheduledEvents()).toHaveLength(1);

      // --- Scenario 2: @Nick Phụ Bot /event 20:00 10/12/2027 | Tổng kết dự án -> reply #ID, GET /api/events, list, cancel ---
      await page5001.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-ev-s2-create',
          mid: 'mid.$ev_s2_create',
          senderShort: 'Hiệp',
          senderFull: 'Nguyễn Hoàng Hiệp',
          senderHref: 'https://www.facebook.com/nguyen.hoang.hiep',
          text: '@Nick Phụ Bot /event 20:00 10/12/2027 | Tổng kết dự án'
        });
      });

      await vi.waitFor(() => {
        const subs5001 = sim.getSubmissions('5001');
        expect(subs5001).toHaveLength(2);
        expect(subs5001[1].submittedText).toMatch(/#\d+/);
        expect(subs5001[1].submittedText).toContain('Nguyễn Hoàng Hiệp');
        expect(subs5001[1].submittedText).toContain('Tổng kết dự án');
      });

      const listAfterCreate = await appServer.fastify.inject({ method: 'GET', url: '/api/events' });
      expect(listAfterCreate.statusCode).toBe(200);
      const scheduledEvent = listAfterCreate
        .json()
        .events.find((e: { content: string }) => e.content === 'Tổng kết dự án');
      expect(scheduledEvent).toBeDefined();
      expect(scheduledEvent.status).toBe('scheduled');

      // List command
      await page5001.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-ev-s2-list',
          mid: 'mid.$ev_s2_list',
          senderShort: 'Hiệp',
          senderFull: 'Nguyễn Hoàng Hiệp',
          senderHref: 'https://www.facebook.com/nguyen.hoang.hiep',
          text: '@Nick Phụ Bot /event list'
        });
      });

      await vi.waitFor(() => {
        const subs5001 = sim.getSubmissions('5001');
        expect(subs5001).toHaveLength(3);
        expect(subs5001[2].submittedText).toContain(`#${scheduledEvent.id}`);
        expect(subs5001[2].submittedText).toContain('Tổng kết dự án');
      });

      // Cancel command
      await page5001.evaluate((evId: number) => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-ev-s2-cancel',
          mid: 'mid.$ev_s2_cancel',
          senderShort: 'Hiệp',
          senderFull: 'Nguyễn Hoàng Hiệp',
          senderHref: 'https://www.facebook.com/nguyen.hoang.hiep',
          text: `@Nick Phụ Bot /event cancel ${evId}`
        });
      }, scheduledEvent.id);

      await vi.waitFor(() => {
        const subs5001 = sim.getSubmissions('5001');
        expect(subs5001).toHaveLength(4);
        expect(subs5001[3].submittedText).toContain(`#${scheduledEvent.id}`);
        expect(subs5001[3].submittedText).toContain('Đã hủy sự kiện');
      });

      const listAfterCancel = await appServer.fastify.inject({ method: 'GET', url: '/api/events' });
      expect(
        listAfterCancel
          .json()
          .events.some((e: { id: number }) => e.id === scheduledEvent.id)
      ).toBe(false);

      // --- Scenario 3: Dashboard POST /api/events with PNG targeting unmonitored 5003 + send-now ---
      const createUnmonitoredRes = await appServer.fastify.inject({
        method: 'POST',
        url: '/api/events',
        payload: {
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
        }
      });
      expect(createUnmonitoredRes.statusCode).toBe(201);
      const unmonitoredEvent = createUnmonitoredRes.json().event as { id: number };

      const sendNowUnmonitoredRes = await appServer.fastify.inject({
        method: 'POST',
        url: `/api/events/${unmonitoredEvent.id}/send-now`
      });
      expect(sendNowUnmonitoredRes.statusCode).toBe(200);
      expect(sendNowUnmonitoredRes.json().ok).toBe(true);
      expect(sendNowUnmonitoredRes.json().result).toMatchObject({
        ok: true,
        sentCount: 1,
        failedCount: 0
      });

      expect(sim.getVisitedThreads()).toContain('5003');
      const subs5003 = sim.getSubmissions('5003');
      expect(subs5003).toHaveLength(1);
      expect(subs5003[0].submittedText).toContain('Trần Quản Lý');
      expect(subs5003[0].submittedText).toContain('Mời tham gia buổi họp riêng nhóm 5003');
      expect(subs5003[0].attachedFiles).toEqual(['poster-5003.png']);

      // Temp tab for 5003 must be closed cleanly afterwards
      expect(
        sessionManager
          .getContext()!
          .pages()
          .filter((p) => p.url().includes('/t/5003'))
      ).toHaveLength(0);

      const eventsAfter5003 = await appServer.fastify.inject({ method: 'GET', url: '/api/events' });
      expect(
        eventsAfter5003
          .json()
          .deliveries.some(
            (d: { eventId: number; threadId: string; status: string }) =>
              d.eventId === unmonitoredEvent.id && d.threadId === '5003' && d.status === 'SENT'
          )
      ).toBe(true);

      // --- Scenario 4: Concurrent Anti-Unsend + Event Broadcast on 5001 ---
      const concurrentEventRes = await appServer.fastify.inject({
        method: 'POST',
        url: '/api/events',
        payload: {
          title: 'Lịch đồng thời',
          content: 'Phát thông báo giữa lúc thu hồi',
          creatorName: 'Nguyễn Hoàng Hiệp',
          targetScope: 'specific',
          targetThreadIds: ['5001'],
          recurrence: 'once',
          eventAt: Date.now() + 86_400_000
        }
      });
      expect(concurrentEventRes.statusCode).toBe(201);
      const concurrentEventId = concurrentEventRes.json().event.id as number;

      await page5001.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-concurrent-unsend',
          mid: 'mid.$concurrent_unsend',
          senderShort: 'Hùng',
          senderFull: 'Lê Văn Hùng',
          text: 'Tin nhắn quan trọng cần giữ'
        });
      });
      await vi.waitFor(() =>
        expect(db.getCachedMessage('mid.$concurrent_unsend')?.textContent).toBe(
          'Tin nhắn quan trọng cần giữ'
        )
      );

      const subsBeforeConcurrent = sim.getSubmissions('5001').length;

      const [concurrentSendRes] = await Promise.all([
        appServer.fastify.inject({
          method: 'POST',
          url: `/api/events/${concurrentEventId}/send-now`
        }),
        page5001.evaluate(() => {
          (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend(
            'dom-concurrent-unsend',
            'Hùng',
            false,
            true
          );
        })
      ]);
      expect(concurrentSendRes.statusCode).toBe(200);
      expect(concurrentSendRes.json().ok).toBe(true);

      await vi.waitFor(() => {
        expect(sim.getSubmissions('5001')).toHaveLength(subsBeforeConcurrent + 2);
      });

      const twoNewTexts = sim
        .getSubmissions('5001')
        .slice(subsBeforeConcurrent)
        .map((s) => s.submittedText);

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
      eventScheduler.stop();
      await watcherPool.stopAll();
      await sessionManager.stop();
      await appServer.close();
      db.close();
      await new Promise<void>((resolve) => sim.server.close(() => resolve()));
    }
  }, 60_000);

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
      maxCacheSizeMb: 2048,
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
