import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { TabActionLock } from '../../src/core/tab-action-lock.js';
import { startApplication } from '../../src/index.js';
import { ComposerAutomator } from '../../src/messenger/composer-automator.js';
import { GroupDiscoveryService } from '../../src/messenger/group-discovery.js';
import { GroupWatcherPool } from '../../src/messenger/group-watcher-pool.js';
import { MediaHarvester } from '../../src/messenger/media-harvester.js';
import { SessionManager } from '../../src/messenger/session-manager.js';
import { createAppServer } from '../../src/server/app-server.js';
import type { WsServerEvent } from '../../src/shared/types.js';
import { CacheCleaner } from '../../src/storage/cache-cleaner.js';
import { AppDatabase } from '../../src/storage/database.js';

// Valid 1x1 PNG (68 bytes) & minimal MP4/OGG/PDF simulated binary payloads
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

interface SimulatedSubmission {
  submittedText: string;
  attachedFiles: string[];
  timestamp: number;
}

/**
 * Builds a realistic 2026 Facebook Messenger Comet simulated server (`data-scope="messages_table"`,
 * `data-message-id`, `"đã xóa một tin nhắn"`, E2EE `blob:` media, PIN dialog, `@mention` Lexical trap,
 * multi-rail sidebar, and `/checkpoint` gate).
 */
function createSimulatedMessengerServer() {
  let externalHitCount = 0;
  let checkpointInputTouched = false;
  let dynamicExtraGroupVisible = false;

  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const urlObj = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (pathname === '/external-trap') {
      externalHitCount++;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>External page should never be visited</body></html>');
      return;
    }

    if (pathname === '/checkpoint-touched' && req.method === 'POST') {
      checkpointInputTouched = true;
      res.writeHead(204).end();
      return;
    }

    if (pathname.startsWith('/checkpoint')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <h1>Facebook Security Checkpoint</h1>
        <input id="cp-inp" name="approvals_code" />
        <script>
          document.getElementById('cp-inp').addEventListener('focus', () => fetch('/checkpoint-touched', { method: 'POST' }));
          document.getElementById('cp-inp').addEventListener('input', () => fetch('/checkpoint-touched', { method: 'POST' }));
        </script>
      </body></html>`);
      return;
    }

    if (pathname === '/assets/avatar-small.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
      res.end(MOCK_PNG);
      return;
    }

    if (pathname.startsWith('/assets/photo')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(MOCK_PNG.length) });
      res.end(MOCK_PNG);
      return;
    }

    if (pathname === '/assets/sticker-like.png') {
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
        'Content-Disposition': 'attachment; filename="bao-cao-thang.pdf"',
        'Content-Length': String(MOCK_PDF.length)
      });
      res.end(MOCK_PDF);
      return;
    }

    if (pathname === '/messenger-home') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <header>
          <a href="https://www.facebook.com/profile.php?id=100099001122" data-bot-profile="true">Nick Phụ Bot</a>
        </header>
        <div role="navigation" aria-label="Thanh công cụ">
          <a href="/marketplace">Marketplace</a>
        </div>
        <div role="navigation" aria-label="Danh sách cuộc trò chuyện">
          <a href="/t/5001/" aria-label="Nhóm chat: Nhóm Test 1"><span dir="auto">Nhóm Test 1</span></a>
          <a href="/t/5002/" aria-label="Nhóm chat: Nhóm Test 2"><span dir="auto">Nhóm Test 2</span></a>
          <a href="/e2ee/t/9001/" aria-label="Nhóm chat: Nhóm Bảo Mật E2EE"><span dir="auto">Nhóm Bảo Mật E2EE</span></a>
          ${dynamicExtraGroupVisible ? '<a href="/t/5003/" aria-label="Nhóm chat: Nhóm Mới Phát Hiện"><span dir="auto">Nhóm Mới Phát Hiện</span></a>' : ''}
        </div>
        <div role="main"></div>
      </body></html>`);
      return;
    }

    if (pathname.startsWith('/t/') || pathname.startsWith('/e2ee/t/')) {
      const isE2ee = pathname.startsWith('/e2ee/t/');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        ${
          isE2ee
            ? `<div id="pin-dialog" role="dialog" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.45);">
                <p>Nhập mã PIN để khôi phục đoạn chat của bạn</p>
                <input aria-label="Mã PIN" />
                <div role="button" aria-label="Đóng" id="close-pin" style="width:32px;height:32px;cursor:pointer;">X</div>
               </div>`
            : ''
        }
        <div role="main" style="height:400px;overflow-y:auto;">
          <div role="log" id="chat-log" aria-label="Tin nhắn trong cuộc trò chuyện">
            <div data-scope="messages_table" tabindex="0"><h3 dir="auto">Nhóm Mô Phỏng</h3></div>
            <div aria-label="Lúc 14:00, Minh: Tin nhắn đã xóa" aria-roledescription="tin nhắn" data-message-id="mid.$hist_deleted" data-scope="messages_table" tabindex="0">
              <img src="/assets/avatar-small.png" alt="Phạm Minh" style="width:28px;height:28px;" />
              <h4 dir="auto"><span>Minh</span></h4>
              <span dir="auto"><div dir="auto">Minh đã xóa một tin nhắn</div></span>
            </div>
          </div>
          <input type="file" multiple style="display:none;" />
          <div role="textbox" contenteditable="true" aria-label="Tin nhắn" style="min-height:36px;border:1px solid #ccc;white-space:pre-wrap;"></div>
        </div>
        <script>
          const pinClose = document.getElementById('close-pin');
          if (pinClose) {
            pinClose.addEventListener('click', () => {
              document.getElementById('pin-dialog')?.remove();
            });
          }

          window.__submissions = [];
          window.__pendingFiles = [];
          window.__mentionPopupOpen = false;

          const chatLog = document.getElementById('chat-log');
          const fileInput = document.querySelector('input[type="file"]');
          const textbox = document.querySelector('[role="textbox"][contenteditable="true"]');

          fileInput.addEventListener('change', () => {
            window.__pendingFiles = Array.from(fileInput.files || []).map((f) => f.name);
          });

          // Simulate Lexical @mention trap if typed character-by-character via keydown
          textbox.addEventListener('keydown', (e) => {
            if (e.key === '@') {
              window.__mentionPopupOpen = true;
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (window.__mentionPopupOpen) {
                window.__mentionPopupOpen = false;
                return; // Swallows Enter if @ was typed via keydown instead of insertText!
              }
              const text = textbox.innerText.replace(/\\r\\n/g, '\\n').replace(/\\n$/, '');
              const files = [...window.__pendingFiles];
              window.__submissions.push({
                submittedText: text,
                attachedFiles: files,
                timestamp: Date.now()
              });
              textbox.innerHTML = '';
              window.__pendingFiles = [];
              fileInput.value = '';

              // Render bot's own outgoing Comet message row (including an image if files were attached)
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

          // Helper to simulate real 2026 Messenger Comet incoming messages
          window.__simSend = (opts) => {
            const row = document.createElement('div');
            row.id = opts.domId;
            row.setAttribute('data-scope', 'messages_table');
            row.setAttribute('data-message-id', opts.mid);
            row.setAttribute('aria-roledescription', 'tin nhắn');
            row.setAttribute('aria-label', opts.ariaLabel || ('Lúc 15:10, ' + (opts.isSelf ? 'Bạn' : opts.senderShort) + ': ' + (opts.text || 'Đính kèm')));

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

            if (opts.htmlBubble) {
              html += '<span dir="auto"><div dir="auto" class="msg-bubble">' + opts.htmlBubble + '</div></span>';
            } else if (opts.text) {
              html += '<span dir="auto"><div dir="auto" class="msg-bubble"></div></span>';
            }

            if (opts.photos) {
              for (const p of opts.photos) {
                html += '<div aria-label="Mở ảnh"><img src="' + p + '" alt="Ảnh gửi" style="width:200px;height:150px;" /></div>';
              }
            }

            if (opts.blobPhotoBytes) {
              const u8 = new Uint8Array(opts.blobPhotoBytes);
              const blobUrl = URL.createObjectURL(new Blob([u8], { type: 'image/png' }));
              html += '<div aria-label="Mở ảnh"><img src="' + blobUrl + '" alt="Ảnh E2EE" style="width:200px;height:150px;" /></div>';
            }

            if (opts.stickerSrc) {
              html += '<div aria-label="Nhãn dán Like"><img src="' + opts.stickerSrc + '" alt="Like" style="width:120px;height:120px;" /></div>';
            }

            if (opts.videoSrc) {
              html += '<video src="' + opts.videoSrc + '" style="width:240px;height:160px;"></video>';
            }

            if (opts.audioSrc) {
              html += '<audio src="' + opts.audioSrc + '"></audio>';
            }

            if (opts.fileHref) {
              html += '<a href="' + opts.fileHref + '" download="' + (opts.fileName || 'file.pdf') + '"><span>' + (opts.fileName || 'file.pdf') + '</span><span>' + (opts.fileSizeText || '1.2 KB') + '</span></a>';
            }

            if (opts.oversizedCard) {
              html += '<div role="button" class="file-attachment-card"><span dir="auto">' + opts.oversizedCard.name + '</span><span dir="auto">' + opts.oversizedCard.size + '</span></div>';
            }

            if (opts.externalLink) {
              html += '<a href="' + opts.externalLink + '"><span>trang-ngoai.html</span><span>5 MB</span></a>';
            }

            html += '<img src="/assets/avatar-small.png" alt="Đã xem bởi Nick Phụ Bot" style="width:14px;height:14px;display:inline-block;" />';
            row.innerHTML = html;

            if (opts.text && !opts.htmlBubble) {
              row.querySelector('.msg-bubble').textContent = opts.text;
            }
            chatLog.appendChild(row);
          };

          window.__simEdit = (domId, newText) => {
            const row = document.getElementById(domId);
            if (!row) return;
            const bubble = row.querySelector('.msg-bubble');
            if (bubble) bubble.textContent = newText;
            let badge = row.querySelector('.edit-badge');
            if (!badge) {
              badge = document.createElement('span');
              badge.className = 'edit-badge';
              badge.setAttribute('dir', 'auto');
              badge.textContent = 'Đã chỉnh sửa';
              row.appendChild(badge);
            }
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
    getExternalHitCount: () => externalHitCount,
    wasCheckpointInputTouched: () => checkpointInputTouched,
    setDynamicExtraGroupVisible: (v: boolean) => {
      dynamicExtraGroupVisible = v;
    }
  };
}

describe('Full QA Test Plan Simulation (TC-01 through TC-26 on Isolated Mock Data)', () => {
  let sim: ReturnType<typeof createSimulatedMessengerServer>;
  let simBaseUrl: string;
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'au-qa-plan-'));
    sim = createSimulatedMessengerServer();
    await new Promise<void>((resolve) => sim.server.listen(0, '127.0.0.1', () => resolve()));
    simBaseUrl = `http://127.0.0.1:${(sim.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => sim.server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('executes Suites 1–6 (TC-01, TC-03, TC-05..TC-24, TC-26) end-to-end across simulated Messenger groups', async () => {
    const suiteDir = path.join(tmpRoot, 'main-suite');
    const db = new AppDatabase(path.join(suiteDir, 'app.db'));
    const mediaCacheDir = path.join(suiteDir, 'media-cache');
    const profileDir = path.join(suiteDir, 'browser-profile');
    fs.mkdirSync(mediaCacheDir, { recursive: true });

    const cacheCleaner = new CacheCleaner(db, mediaCacheDir);
    const actionLock = new TabActionLock();
    const harvester = new MediaHarvester(mediaCacheDir, actionLock);
    const composer = new ComposerAutomator(actionLock, 120, 4000);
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

    appServer = await createAppServer({
      db,
      cacheCleaner,
      sessionManager: {
        getStatus: () => sessionManager.getStatus(),
        getContext: () => sessionManager.getContext(),
        openLoginWindow: () => sessionManager.openLoginWindow(`${simBaseUrl}/messenger-home`),
        startHeadlessSession: () => sessionManager.startHeadlessSession(`${simBaseUrl}/messenger-home`),
        pauseMonitoring: () => sessionManager.pauseMonitoring(),
        resumeMonitoring: () => sessionManager.resumeMonitoring()
      },
      groupDiscovery: {
        scanGroups: (ctx) => groupDiscovery.scanGroups(ctx, `${simBaseUrl}/messenger-home`),
        addManualGroupUrl: (url, name) => groupDiscovery.addManualGroupUrl(url, name)
      },
      watcherPool
    });

    const listenUrl = await appServer.listen(0, '127.0.0.1');
    const apiPort = (appServer.fastify.server.address() as AddressInfo).port;

    try {
      // --- TC-01: Headless session start & bot identity extraction ---
      const startRes = await appServer.fastify.inject({ method: 'POST', url: '/api/session/start-headless' });
      expect(startRes.statusCode).toBe(200);
      expect(startRes.json()).toEqual({ ok: true, status: 'MONITORING' });
      expect(db.getSettings().botName).toBe('Nick Phụ Bot');
      expect(db.getSettings().botSenderKey).toContain('100099001122');

      // --- TC-05 & TC-06: Scan groups, rewrite simulated URLs to local server, tick/untick ---
      const scan1 = await appServer.fastify.inject({ method: 'POST', url: '/api/groups/scan' });
      expect(scan1.statusCode).toBe(200);
      expect(scan1.json().groups.map((g: { threadId: string }) => g.threadId)).toEqual(
        expect.arrayContaining(['5001', '5002', '9001'])
      );

      // Point discovered group URLs at local simulated Messenger server for isolated testing
      db.upsertGroups([
        { threadId: '5001', threadUrl: `${simBaseUrl}/t/5001`, name: 'Nhóm Test 1', avatarUrl: null },
        { threadId: '5002', threadUrl: `${simBaseUrl}/t/5002`, name: 'Nhóm Test 2', avatarUrl: null },
        { threadId: '9001', threadUrl: `${simBaseUrl}/e2ee/t/9001`, name: 'Nhóm Bảo Mật E2EE', avatarUrl: null }
      ]);

      const tick5001 = await appServer.fastify.inject({
        method: 'PATCH',
        url: '/api/groups/5001',
        payload: { isMonitored: true }
      });
      expect(tick5001.statusCode).toBe(200);
      expect(watcherPool.getTabStatuses()['5001']).toBe('listening');

      // Re-scan with a newly created group appearing -> preserves 5001 isMonitored = true (TC-05)
      sim.setDynamicExtraGroupVisible(true);
      const scan2 = await appServer.fastify.inject({ method: 'POST', url: '/api/groups/scan' });
      expect(scan2.json().groups.find((g: { threadId: string }) => g.threadId === '5003')).toBeTruthy();
      db.upsertGroups([
        { threadId: '5001', threadUrl: `${simBaseUrl}/t/5001`, name: 'Nhóm Test 1', avatarUrl: null },
        { threadId: '5002', threadUrl: `${simBaseUrl}/t/5002`, name: 'Nhóm Test 2', avatarUrl: null },
        { threadId: '9001', threadUrl: `${simBaseUrl}/e2ee/t/9001`, name: 'Nhóm Bảo Mật E2EE', avatarUrl: null }
      ]);
      expect(db.listGroups().find((g) => g.threadId === '5001')?.isMonitored).toBe(true);

      // --- TC-07: Manual group URL validation ---
      const manualValid = await appServer.fastify.inject({
        method: 'POST',
        url: '/api/groups/manual',
        payload: { url: 'https://www.messenger.com/e2ee/t/777888/?notif=1', name: 'Nhóm Thủ Công' }
      });
      expect(manualValid.statusCode).toBe(201);
      expect(manualValid.json().group.threadUrl).toBe('https://www.messenger.com/e2ee/t/777888');

      const manualInvalid = await appServer.fastify.inject({
        method: 'POST',
        url: '/api/groups/manual',
        payload: { url: 'https://google.com/not-messenger' }
      });
      expect(manualInvalid.statusCode).toBe(400);

      // --- TC-08: >15 monitored groups count exposed for RAM warning ---
      for (let i = 1; i <= 15; i++) {
        const fakeId = `9900${i}`;
        db.upsertGroups([{ threadId: fakeId, threadUrl: `${simBaseUrl}/t/${fakeId}`, name: `Extra ${i}`, avatarUrl: null }]);
        db.setGroupMonitored(fakeId, true);
      }
      const ov16 = (await appServer.fastify.inject({ method: 'GET', url: '/api/overview' })).json();
      expect(ov16.monitoredGroupsCount).toBe(16); // > 15 triggers yellow RAM warning in GroupsView
      for (let i = 1; i <= 15; i++) {
        db.setGroupMonitored(`9900${i}`, false);
      }

      const getTabPage = (tid: string) =>
        sessionManager
          .getContext()!
          .pages()
          .find((p) => p.url().endsWith(`/t/${tid}`))!;

      const page5001 = getTabPage('5001');
      expect(page5001).toBeDefined();
      // Historical deleted message on page load must NOT be cached
      expect(db.getCachedMessage('mid.$hist_deleted')).toBeNull();

      // --- TC-09: Simple text unsend ---
      await page5001.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-tc09',
          mid: 'mid.$tc09',
          senderShort: 'Minh',
          senderFull: 'Phạm Minh',
          senderHref: 'https://www.facebook.com/pham.minh',
          text: 'Alo 123'
        });
      });
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$tc09')?.textContent).toBe('Alo 123'));

      await page5001.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-tc09', 'Minh', false, true);
      });
      await vi.waitFor(async () => {
        const subs = await page5001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions);
        expect(subs).toHaveLength(1);
        expect(subs[0].submittedText).toBe('[Phạm Minh] vừa thu hồi: Alo 123');
      });

      // --- TC-10: Multiline + inline emoji <img alt> + @mention ---
      await page5001.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-tc10',
          mid: 'mid.$tc10',
          senderShort: 'Lan',
          htmlBubble:
            'Dòng 1<br>Dòng 2 <img src="https://static.xx.fbcdn.net/images/emoji.php/v9/f.png" alt="😂" /><img data-emoji="1" src="/assets/avatar-small.png" alt="🔥" /><br>Chào @mọi người :)'
        });
      });
      await vi.waitFor(() =>
        expect(db.getCachedMessage('mid.$tc10')?.textContent).toBe('Dòng 1\nDòng 2 😂🔥\nChào @mọi người :)')
      );
      await page5001.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-tc10', 'Lan', false, false);
      });
      await vi.waitFor(async () => {
        const subs = await page5001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions);
        expect(subs).toHaveLength(2);
        expect(subs[1].submittedText).toBe('[Lan] vừa thu hồi: Dòng 1\nDòng 2 😂🔥\nChào @mọi người :)');
      });

      // --- TC-11: Edited message (does NOT trigger false unsend; unsend later resends edited text) ---
      await page5001.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-tc11',
          mid: 'mid.$tc11',
          senderShort: 'Tuấn',
          text: 'Tin gốc ban đầu'
        });
      });
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$tc11')?.textContent).toBe('Tin gốc ban đầu'));

      await page5001.evaluate(() => {
        (window as unknown as { __simEdit: (id: string, t: string) => void }).__simEdit('dom-tc11', 'Tin đã chỉnh sửa chuẩn');
      });
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$tc11')?.textContent).toBe('Tin đã chỉnh sửa chuẩn'));
      // Confirm no false unsend happened on edit
      expect(
        await page5001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions.length)
      ).toBe(2);

      await page5001.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-tc11', 'Tuấn', false, true);
      });
      await vi.waitFor(async () => {
        const subs = await page5001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions);
        expect(subs).toHaveLength(3);
        expect(subs[2].submittedText).toBe('[Tuấn] vừa thu hồi: Tin đã chỉnh sửa chuẩn');
      });

      // --- TC-12: Rapid burst of 4 unsends queued sequentially without loss or duplication ---
      for (let i = 1; i <= 4; i++) {
        await page5001.evaluate((idx) => {
          (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
            domId: `dom-burst-${idx}`,
            mid: `mid.$burst_${idx}`,
            senderShort: 'Khoa',
            text: `Tin dồn dập ${idx}`
          });
        }, i);
      }
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$burst_4')).not.toBeNull());

      await page5001.evaluate(() => {
        const w = window as unknown as { __simUnsend: (...a: unknown[]) => void };
        for (let i = 1; i <= 4; i++) {
          w.__simUnsend(`dom-burst-${i}`, 'Khoa', false, true);
        }
      });
      await vi.waitFor(async () => {
        const subs = await page5001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions);
        expect(subs).toHaveLength(7);
        expect(subs.slice(3, 7).map((s) => s.submittedText)).toEqual([
          '[Khoa] vừa thu hồi: Tin dồn dập 1',
          '[Khoa] vừa thu hồi: Tin dồn dập 2',
          '[Khoa] vừa thu hồi: Tin dồn dập 3',
          '[Khoa] vừa thu hồi: Tin dồn dập 4'
        ]);
      }, { timeout: 5000 });

      // --- TC-13: Spoof protection (plain & italic fake unsend messages) ---
      await page5001.evaluate(() => {
        const w = window as unknown as { __simSend: (o: unknown) => void };
        w.__simSend({
          domId: 'dom-spoof-1',
          mid: 'mid.$spoof1',
          senderShort: 'Kẻ Trêu',
          text: 'Hiệp đã xóa một tin nhắn'
        });
        w.__simSend({
          domId: 'dom-spoof-2',
          mid: 'mid.$spoof2',
          senderShort: 'Kẻ Trêu',
          htmlBubble: '<em>Kẻ Trêu đã thu hồi một tin nhắn</em>'
        });
      });
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$spoof2')).not.toBeNull());
      expect(
        await page5001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions.length)
      ).toBe(7);

      // --- TC-14 & TC-15: Multi-photo album + Text with photo ---
      await page5001.evaluate(() => {
        const w = window as unknown as { __simSend: (o: unknown) => void };
        w.__simSend({
          domId: 'dom-album',
          mid: 'mid.$album',
          senderShort: 'Hà',
          photos: ['/assets/photo-a.png', '/assets/photo-b.png']
        });
        w.__simSend({
          domId: 'dom-caption-photo',
          mid: 'mid.$cap_photo',
          senderShort: 'Hà',
          text: 'Ảnh hóa đơn hôm nay',
          photos: ['/assets/photo-c.png']
        });
      });
      await vi.waitFor(() => {
        expect(db.getCachedMessage('mid.$album')?.attachments).toHaveLength(2);
        expect(db.getCachedMessage('mid.$cap_photo')?.attachments).toHaveLength(1);
      });

      await page5001.evaluate(() => {
        const w = window as unknown as { __simUnsend: (...a: unknown[]) => void };
        w.__simUnsend('dom-album', 'Hà', false, true);
        w.__simUnsend('dom-caption-photo', 'Hà', false, true);
      });
      await vi.waitFor(
        async () => {
          const subs = await page5001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions);
          expect(subs).toHaveLength(9);
          expect(subs[7].submittedText).toBe('[Hà] vừa thu hồi:');
          expect(subs[7].attachedFiles).toHaveLength(2);
          expect(subs[8].submittedText).toBe('[Hà] vừa thu hồi: Ảnh hóa đơn hôm nay');
          expect(subs[8].attachedFiles).toHaveLength(1);
        },
        { timeout: 4000 }
      );

      // --- TC-16: Sticker unsend (with Comet outer aria-label containing "nhãn dán" + 28x28 sender avatar!) ---
      await page5001.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-sticker',
          mid: 'mid.$sticker1',
          senderShort: 'Hiệp',
          senderFull: 'Nguyễn Hoàng Hiệp Khác',
          ariaLabel: 'Lúc 15:10, Hiệp: Có một nhãn dán đính kèm, tiêu đề là Like, thumbs up',
          stickerSrc: '/assets/sticker-like.png'
        });
      });
      await vi.waitFor(() => {
        const cachedSticker = db.getCachedMessage('mid.$sticker1');
        expect(cachedSticker).not.toBeNull();
        // MUST be exactly 1 sticker (sender avatar MUST NOT be duplicated as a 2nd sticker!)
        expect(cachedSticker?.attachments).toHaveLength(1);
        expect(cachedSticker?.attachments[0].mediaType).toBe('sticker');
      });

      await page5001.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-sticker', 'Hiệp', false, true);
      });
      await vi.waitFor(async () => {
        const subs = await page5001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions);
        expect(subs).toHaveLength(10);
        expect(subs[9].submittedText).toBe('[Nguyễn Hoàng Hiệp Khác] vừa thu hồi:');
        expect(subs[9].attachedFiles).toHaveLength(1);
      });

      // --- TC-17: Video (<=25MB) & Voice note (<=25MB) muted capture & resend ---
      await page5001.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-av',
          mid: 'mid.$av1',
          senderShort: 'Đức',
          videoSrc: '/assets/short-clip.mp4',
          audioSrc: '/assets/voice-note.ogg'
        });
      });
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$av1')?.attachments).toHaveLength(2));
      await page5001.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-av', 'Đức', false, true);
      });
      await vi.waitFor(async () => {
        const subs = await page5001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions);
        expect(subs).toHaveLength(11);
        expect(subs[10].attachedFiles).toHaveLength(2);
      });

      // --- TC-18 & TC-19: PDF file (<=25MB), External Web Link safety, and >25MB oversized file ---
      await page5001.evaluate((extUrl) => {
        const w = window as unknown as { __simSend: (o: unknown) => void };
        w.__simSend({
          domId: 'dom-pdf',
          mid: 'mid.$pdf1',
          senderShort: 'Mai',
          fileHref: '/files/report.pdf',
          fileName: 'bao-cao-thang.pdf',
          fileSizeText: '1.2 KB'
        });
        w.__simSend({
          domId: 'dom-extlink',
          mid: 'mid.$extlink1',
          senderShort: 'Mai',
          text: 'Xem tin tại https://vnexpress.net/5-mb',
          externalLink: extUrl
        });
        w.__simSend({
          domId: 'dom-oversize',
          mid: 'mid.$oversize1',
          senderShort: 'Mai',
          oversizedCard: { name: 'video-4k.mp4', size: '32.5 MB' }
        });
      }, 'https://evil.example/external-trap');

      await vi.waitFor(() => {
        expect(db.getCachedMessage('mid.$pdf1')?.attachments).toHaveLength(1);
        expect(db.getCachedMessage('mid.$extlink1')?.attachments).toHaveLength(0);
        expect(db.getCachedMessage('mid.$oversize1')?.hasOversizedMedia).toBe(true);
      });
      expect(sim.getExternalHitCount()).toBe(0);

      await page5001.evaluate(() => {
        const w = window as unknown as { __simUnsend: (...a: unknown[]) => void };
        w.__simUnsend('dom-pdf', 'Mai', false, true);
        w.__simUnsend('dom-extlink', 'Mai', false, true);
        w.__simUnsend('dom-oversize', 'Mai', false, true);
      });
      await vi.waitFor(
        async () => {
          const subs = await page5001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions);
          expect(subs).toHaveLength(14);
          expect(subs[11].attachedFiles).toEqual(['bao-cao-thang.pdf']);
          expect(subs[12].submittedText).toBe('[Mai] vừa thu hồi: Xem tin tại https://vnexpress.net/5-mb');
          expect(subs[12].attachedFiles).toEqual([]);
          expect(subs[13].submittedText).toBe(
            '[Mai] vừa thu hồi: (Có tệp đính kèm vượt quá giới hạn gửi lại 25MB của Messenger)'
          );
        },
        { timeout: 4000 }
      );

      // --- TC-03: E2EE group with PIN overlay + decrypted blob: image ---
      await appServer.fastify.inject({
        method: 'PATCH',
        url: '/api/groups/9001',
        payload: { isMonitored: true }
      });
      const page9001 = getTabPage('9001');
      expect(page9001).toBeDefined();
      await page9001.evaluate((pngBytes) => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-e2ee-1',
          mid: 'mid.$e2ee1',
          senderShort: 'Bảo',
          text: 'Ảnh mật E2EE',
          blobPhotoBytes: pngBytes
        });
      }, Array.from(MOCK_PNG));
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$e2ee1')?.attachments).toHaveLength(1));
      await page9001.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-e2ee-1', 'Bảo', false, true);
      });
      await vi.waitFor(async () => {
        const subs = await page9001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions);
        expect(subs).toHaveLength(1);
        expect(subs[0].submittedText).toBe('[Bảo] vừa thu hồi: Ảnh mật E2EE');
        expect(subs[0].attachedFiles).toHaveLength(1);
      });

      // --- TC-20: Bot self-message skips attachment disk caching & self-unsend is 100% ignored ---
      await page5001.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-bot-own',
          mid: 'mid.$bot_own_test',
          senderShort: 'Bạn',
          isSelf: true,
          text: 'Tin của chính nick phụ',
          photos: ['/assets/photo-self.png']
        });
      });
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$bot_own_test')).not.toBeNull());
      // Bot's own outgoing media MUST NOT waste disk space in cached_attachments!
      expect(db.getCachedMessage('mid.$bot_own_test')?.attachments).toEqual([]);

      const subsBeforeSelfUnsend = await page5001.evaluate(
        () => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions.length
      );
      await page5001.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-bot-own', 'Bạn', true, true);
      });
      await new Promise((r) => setTimeout(r, 250));
      expect(
        await page5001.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions.length)
      ).toBe(subsBeforeSelfUnsend);

      // --- TC-21 & TC-22: Per-group Ignore List (1-click from recent-senders) vs Global Ignore List & Removal ---
      await appServer.fastify.inject({
        method: 'PATCH',
        url: '/api/groups/5002',
        payload: { isMonitored: true }
      });
      const page5002 = getTabPage('5002');

      const recentSenders = (await appServer.fastify.inject({ method: 'GET', url: '/api/recent-senders' })).json().senders;
      expect(recentSenders.some((s: { senderName: string }) => s.senderName === 'Phạm Minh')).toBe(true);

      // Scope rule ONLY to group 5001
      const rule5001 = (
        await appServer.fastify.inject({
          method: 'POST',
          url: '/api/ignore-list',
          payload: { scopeThreadId: '5001', matchType: 'display_name', matchValue: 'Minh', note: 'Test TC-21' }
        })
      ).json().rule;

      await page5001.evaluate(() => {
        const w = window as unknown as { __simSend: (o: unknown) => void };
        w.__simSend({ domId: 'dom-ig-5001', mid: 'mid.$ig_5001', senderShort: 'Minh', text: 'Bỏ qua ở nhóm 1' });
      });
      await page5002.evaluate(() => {
        const w = window as unknown as { __simSend: (o: unknown) => void };
        w.__simSend({ domId: 'dom-ig-5002', mid: 'mid.$ig_5002', senderShort: 'Minh', text: 'Vẫn bắt ở nhóm 2' });
      });
      await vi.waitFor(() => {
        expect(db.getCachedMessage('mid.$ig_5001')).not.toBeNull();
        expect(db.getCachedMessage('mid.$ig_5002')).not.toBeNull();
      });

      await page5001.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-ig-5001', 'Minh', false, true);
      });
      await page5002.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-ig-5002', 'Minh', false, true);
      });

      await vi.waitFor(async () => {
        const logs = db.listUnsendLogs();
        expect(logs.some((l) => l.threadId === '5001' && l.textContent === 'Bỏ qua ở nhóm 1' && l.actionTaken === 'IGNORED')).toBe(true);
        expect(logs.some((l) => l.threadId === '5002' && l.textContent === 'Vẫn bắt ở nhóm 2' && l.actionTaken === 'RESENT')).toBe(true);
      });

      // TC-22: Add global ignore rule, verify ignored in 5002, then delete rule and verify resent immediately
      await appServer.fastify.inject({ method: 'DELETE', url: `/api/ignore-list/${rule5001.id}` });
      const globalRule = (
        await appServer.fastify.inject({
          method: 'POST',
          url: '/api/ignore-list',
          payload: { scopeThreadId: null, matchType: 'display_name', matchValue: 'Minh'.normalize('NFD'), note: 'Global' }
        })
      ).json().rule;

      await page5002.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-ig-global',
          mid: 'mid.$ig_global',
          senderShort: 'Minh',
          text: 'Bỏ qua toàn cục'
        });
      });
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$ig_global')).not.toBeNull());
      await page5002.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-ig-global', 'Minh', false, true);
      });
      await vi.waitFor(() =>
        expect(db.listUnsendLogs().some((l) => l.textContent === 'Bỏ qua toàn cục' && l.actionTaken === 'IGNORED')).toBe(true)
      );

      // Remove global rule -> immediate resend on next unsend
      await appServer.fastify.inject({ method: 'DELETE', url: `/api/ignore-list/${globalRule.id}` });
      await page5002.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-ig-removed',
          mid: 'mid.$ig_removed',
          senderShort: 'Minh',
          text: 'Đã gỡ khỏi danh sách bỏ qua'
        });
      });
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$ig_removed')).not.toBeNull());
      await page5002.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-ig-removed', 'Minh', false, true);
      });
      await vi.waitFor(() =>
        expect(db.listUnsendLogs().some((l) => l.textContent === 'Đã gỡ khỏi danh sách bỏ qua' && l.actionTaken === 'RESENT')).toBe(true)
      );

      // --- TC-23: Pause / Resume toggle ---
      await appServer.fastify.inject({ method: 'POST', url: '/api/session/toggle-pause' });
      expect(sessionManager.getStatus()).toBe('PAUSED');

      await page5002.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-paused',
          mid: 'mid.$paused1',
          senderShort: 'Hùng',
          text: 'Thu hồi lúc đang tạm dừng'
        });
      });
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$paused1')).not.toBeNull());
      const count5002Before = await page5002.evaluate(
        () => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions.length
      );
      await page5002.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-paused', 'Hùng', false, true);
      });
      await new Promise((r) => setTimeout(r, 250));
      expect(
        await page5002.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions.length)
      ).toBe(count5002Before);

      await appServer.fastify.inject({ method: 'POST', url: '/api/session/toggle-pause' });
      expect(sessionManager.getStatus()).toBe('MONITORING');

      // --- TC-24: Custom resend template & manual Clear Cache ---
      await appServer.fastify.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: { resendTemplate: '🕵️ {{sender}} vừa xóa tin: {{content}}', adminPassword: 'vps-pass-2026' }
      });

      await page5002.evaluate(() => {
        (window as unknown as { __simSend: (o: unknown) => void }).__simSend({
          domId: 'dom-tpl',
          mid: 'mid.$tpl1',
          senderShort: 'Hùng',
          text: 'Mẫu câu mới'
        });
      });
      await vi.waitFor(() => expect(db.getCachedMessage('mid.$tpl1')).not.toBeNull());
      await page5002.evaluate(() => {
        (window as unknown as { __simUnsend: (...a: unknown[]) => void }).__simUnsend('dom-tpl', 'Hùng', false, true);
      });
      await vi.waitFor(async () => {
        const subs = await page5002.evaluate(() => (window as unknown as { __submissions: SimulatedSubmission[] }).__submissions);
        expect(subs.at(-1)?.submittedText).toBe('🕵️ Hùng vừa xóa tin: Mẫu câu mới');
      });

      const clearRes = await appServer.fastify.inject({ method: 'POST', url: '/api/cache/clear' });
      expect(clearRes.statusCode).toBe(200);
      expect(clearRes.json().cache.totalBytes).toBe(0);

      // --- TC-26: Remote VPS password enforcement on HTTP & WebSocket ---
      const unauthRemote = await appServer.fastify.inject({
        method: 'GET',
        url: '/api/overview',
        remoteAddress: '198.51.100.77'
      });
      expect(unauthRemote.statusCode).toBe(401);

      const authRemote = await appServer.fastify.inject({
        method: 'GET',
        url: '/api/overview',
        remoteAddress: '198.51.100.77',
        headers: { authorization: 'Bearer vps-pass-2026' }
      });
      expect(authRemote.statusCode).toBe(200);

      // Live WebSocket connection with valid token
      const wsClient = new WebSocket(`ws://127.0.0.1:${apiPort}/ws?token=vps-pass-2026`);
      const initialEvent = await new Promise<WsServerEvent>((resolve, reject) => {
        wsClient.once('message', (data) => resolve(JSON.parse(data.toString()) as WsServerEvent));
        wsClient.once('error', reject);
      });
      expect(initialEvent.type).toBe('state_updated');
      wsClient.close();

      // --- TC-06 (untick closes tab) ---
      await appServer.fastify.inject({
        method: 'PATCH',
        url: '/api/groups/5002',
        payload: { isMonitored: false }
      });
      expect(page5002.isClosed()).toBe(true);
      expect(watcherPool.getTabStatuses()['5002']).toBe('off');

      // --- TC-04: Checkpoint / session expiration halts tabs & enters AUTH_REQUIRED safely ---
      await page5001.goto(`${simBaseUrl}/checkpoint/verify`).catch(() => {});
      await vi.waitFor(() => {
        expect(sessionManager.getStatus()).toBe('AUTH_REQUIRED');
        expect(watcherPool.getTabStatuses()['5001']).toBe('off');
      });
      expect(sim.wasCheckpointInputTouched()).toBe(false);
    } finally {
      await watcherPool.stopAll();
      await sessionManager.stop();
      await appServer.close();
      db.close();
    }
  }, 60_000);

  it('executes TC-02 & TC-25: persists profile/group selection across restart and operates in background System Tray / RDP-disconnected mode', async () => {
    const bootDir = path.join(tmpRoot, 'boot-suite');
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

    // First boot: seed profile folder + monitored group in SQLite
    const app1 = await startApplication({
      dataDir: bootDir,
      port: 0,
      headlessOnly: false,
      autoResumeSession: false,
      shell: mockShell
    });
    expect(openedWindows).toHaveLength(1);
    expect(trayCbs).not.toBeNull();

    // Simulate closing dashboard window & toggling pause via System Tray (TC-25)
    trayCbs!.onTogglePause();
    const ovPaused = await (await fetch(`${app1.dashboardUrl}/api/overview`)).json();
    expect(ovPaused.listeningEnabled).toBe(false);

    trayCbs!.onTogglePause();
    const ovResumed = await (await fetch(`${app1.dashboardUrl}/api/overview`)).json();
    expect(ovResumed.listeningEnabled).toBe(true);

    await fetch(`${app1.dashboardUrl}/api/groups/manual`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.messenger.com/t/5001', name: 'Nhóm Bền Vững' })
    });
    await fetch(`${app1.dashboardUrl}/api/groups/5001`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ isMonitored: true })
    });
    await app1.shutdown();

    // Second boot in headless/VPS mode (TC-02 & TC-25): monitored group config survives restart cleanly
    const app2 = await startApplication({
      dataDir: bootDir,
      port: 0,
      headlessOnly: true,
      autoResumeSession: false
    });
    try {
      const groupsAfterRestart = (await (await fetch(`${app2.dashboardUrl}/api/groups`)).json()).groups;
      expect(groupsAfterRestart).toEqual([
        expect.objectContaining({ threadId: '5001', name: 'Nhóm Bền Vững', isMonitored: true })
      ]);
    } finally {
      await app2.shutdown();
    }
  });
});
