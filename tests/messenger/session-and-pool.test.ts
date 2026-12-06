import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TabActionLock } from '../../src/core/tab-action-lock.js';
import { ComposerAutomator } from '../../src/messenger/composer-automator.js';
import { GroupDiscoveryService, parseMessengerGroupUrl } from '../../src/messenger/group-discovery.js';
import { GroupWatcherPool } from '../../src/messenger/group-watcher-pool.js';
import { MediaHarvester } from '../../src/messenger/media-harvester.js';
import { SessionManager } from '../../src/messenger/session-manager.js';
import type { WsServerEvent } from '../../src/shared/types.js';
import { AppDatabase } from '../../src/storage/database.js';

const SAMPLE_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

interface ComposerSubmission {
  submittedText: string;
  attachedFiles: string[];
  timestamp: number;
}

describe('Task 7: GroupDiscoveryService, SessionManager & GroupWatcherPool', () => {
  let tempRoot: string;
  let db: AppDatabase;
  let server: http.Server;
  let baseUrl: string;
  let checkpointTouched: boolean;

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'au-task7-'));
    db = new AppDatabase(':memory:');
    checkpointTouched = false;

    server = http.createServer((req, res) => {
      const reqUrl = req.url ?? '/';

      if (reqUrl === '/checkpoint-touched' && req.method === 'POST') {
        checkpointTouched = true;
        res.writeHead(204);
        res.end();
        return;
      }

      if (reqUrl.startsWith('/redirect-checkpoint')) {
        res.writeHead(302, { Location: '/checkpoint/1501092823525282/' });
        res.end();
        return;
      }

      if (reqUrl.startsWith('/checkpoint')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
          <html>
            <body>
              <h1>Security Checkpoint</h1>
              <form id="cp-form">
                <input id="cp-code" name="approvals_code" type="text" />
                <button id="cp-submit" type="submit">Continue</button>
              </form>
              <script>
                const reportTouch = () => fetch('/checkpoint-touched', { method: 'POST' });
                document.getElementById('cp-code').addEventListener('input', reportTouch);
                document.getElementById('cp-code').addEventListener('focus', reportTouch);
                document.getElementById('cp-submit').addEventListener('click', (e) => {
                  e.preventDefault();
                  reportTouch();
                });
              </script>
            </body>
          </html>`);
        return;
      }

      if (reqUrl.startsWith('/login')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
          <html>
            <body>
              <form action="/login" method="post">
                <input name="email" type="text" />
                <input name="pass" type="password" />
                <button type="submit">Log In</button>
              </form>
            </body>
          </html>`);
        return;
      }

      if (reqUrl === '/media/sample.png') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': String(SAMPLE_PNG_BYTES.length)
        });
        res.end(SAMPLE_PNG_BYTES);
        return;
      }

      if (reqUrl.startsWith('/auth-home')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
          <html>
            <body>
              <header role="banner">
                <a
                  data-current-user="true"
                  data-bot-name="Nick Phụ Bot"
                  data-bot-sender-key="https://www.facebook.com/nick.phu.bot"
                  href="https://www.facebook.com/nick.phu.bot"
                  aria-label="Trang cá nhân của Nick Phụ Bot"
                >Nick Phụ Bot</a>
              </header>
              <nav role="navigation" aria-label="Đoạn chat">
                <a href="/t/1001/" data-group-thread="true">
                  <img src="/media/sample.png" alt="Avatar" />
                  <span dir="auto">Nhóm Công Việc</span>
                </a>
                <a href="/e2ee/t/2002/" data-group-thread="true">
                  <span dir="auto">Nhóm Bảo Mật E2EE</span>
                </a>
                <a href="/t/john.doe/">
                  <span dir="auto">John Doe</span>
                </a>
              </nav>
              <div role="main"></div>
            </body>
          </html>`);
        return;
      }

      if (reqUrl.startsWith('/group/')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
          <html>
            <body>
              <div role="main" style="height: 300px; overflow-y: auto;">
                <div id="message-list"></div>
                <input type="file" multiple style="display:none" />
                <div
                  role="textbox"
                  contenteditable="true"
                  aria-label="Tin nhắn"
                  style="min-height: 36px; border: 1px solid #ccc; white-space: pre-wrap;"
                ></div>
              </div>
              <script>
                window.__submissions = [];
                window.__pendingFiles = [];

                const fileInput = document.querySelector('input[type="file"]');
                const textbox = document.querySelector('[role="textbox"][contenteditable="true"]');
                const msgList = document.getElementById('message-list');

                fileInput.addEventListener('change', () => {
                  window.__pendingFiles = Array.from(fileInput.files || []).map((f) => f.name);
                });

                textbox.addEventListener('keydown', (e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    const text = textbox.innerText.replace(/\\r\\n/g, '\\n');
                    const files = [...window.__pendingFiles];
                    window.__submissions.push({
                      submittedText: text,
                      attachedFiles: files,
                      timestamp: Date.now()
                    });
                    textbox.innerHTML = '';
                    window.__pendingFiles = [];
                    fileInput.value = '';

                    // Also render the bot's outgoing message row into the chat just like Messenger does
                    const selfRow = document.createElement('div');
                    selfRow.setAttribute('role', 'row');
                    selfRow.setAttribute('data-self', 'true');
                    const bubble = document.createElement('div');
                    bubble.setAttribute('dir', 'auto');
                    bubble.setAttribute('data-message-bubble', 'true');
                    bubble.textContent = text;
                    selfRow.appendChild(bubble);
                    msgList.appendChild(selfRow);
                  }
                });

                window.__injectIncomingMessage = (opts) => {
                  const row = document.createElement('div');
                  row.setAttribute('role', 'row');
                  row.id = opts.domId;

                  const header = document.createElement('h4');
                  header.textContent = opts.senderName;
                  row.appendChild(header);

                  if (opts.senderKey) {
                    const link = document.createElement('a');
                    link.href = opts.senderKey;
                    link.textContent = opts.senderName;
                    row.appendChild(link);
                  }

                  if (opts.text) {
                    const bubble = document.createElement('div');
                    bubble.setAttribute('dir', 'auto');
                    bubble.setAttribute('data-message-bubble', 'true');
                    bubble.textContent = opts.text;
                    row.appendChild(bubble);
                  }

                  if (opts.imgSrc) {
                    const wrap = document.createElement('div');
                    wrap.setAttribute('data-message-bubble', 'true');
                    const img = document.createElement('img');
                    img.src = opts.imgSrc;
                    img.alt = opts.imgAlt || 'photo.png';
                    img.width = 200;
                    img.height = 200;
                    wrap.appendChild(img);
                    row.appendChild(wrap);
                  }

                  msgList.appendChild(row);
                };

                window.__unsendRow = (domId, senderName) => {
                  const row = document.getElementById(domId);
                  if (!row) return;
                  const auId = row.getAttribute('data-au-id');
                  row.innerHTML = '';
                  if (auId) {
                    row.setAttribute('data-au-id', auId);
                  }
                  const tombstone = document.createElement('i');
                  tombstone.setAttribute('data-unsent', 'true');
                  tombstone.textContent = senderName + ' đã thu hồi một tin nhắn';
                  row.appendChild(tombstone);
                };
              </script>
            </body>
          </html>`);
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  describe('parseMessengerGroupUrl & GroupDiscoveryService (Review Focus #4)', () => {
    it('normalizes /e2ee/t/<id>, /t/<id>, and facebook.com/messages/e2ee/t/<id> URLs and rejects invalid URLs', () => {
      expect(parseMessengerGroupUrl('https://www.messenger.com/e2ee/t/7890123456/?notif_id=99')).toEqual({
        threadId: '7890123456',
        threadUrl: 'https://www.messenger.com/e2ee/t/7890123456'
      });

      expect(parseMessengerGroupUrl('https://messenger.com/t/12345/')).toEqual({
        threadId: '12345',
        threadUrl: 'https://www.messenger.com/t/12345'
      });

      expect(parseMessengerGroupUrl('https://www.facebook.com/messages/e2ee/t/555666')).toEqual({
        threadId: '555666',
        threadUrl: 'https://www.messenger.com/e2ee/t/555666'
      });

      expect(parseMessengerGroupUrl('https://example.com/t/123')).toBeNull();
      expect(parseMessengerGroupUrl('https://www.messenger.com/login')).toBeNull();
      expect(parseMessengerGroupUrl('https://www.messenger.com/t/john.doe')).toBeNull();
      expect(parseMessengerGroupUrl('not-a-url')).toBeNull();
    });

    it('adds manual group URLs into SQLite and scans group threads from an authenticated page while preserving isMonitored', async () => {
      const discovery = new GroupDiscoveryService(db);
      const manual = discovery.addManualGroupUrl('https://www.messenger.com/t/1001/?ref=share', 'Nhóm Cũ');
      expect(manual.threadId).toBe('1001');
      expect(manual.threadUrl).toBe('https://www.messenger.com/t/1001');
      expect(manual.name).toBe('Nhóm Cũ');

      db.setGroupMonitored('1001', true);
      expect(() => discovery.addManualGroupUrl('https://example.com/t/999')).toThrow();

      const profileDir = path.join(tempRoot, 'profile-scan');
      const sessionManager = new SessionManager(profileDir, db);
      try {
        const started = await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        expect(started).toBe(true);

        const groups = await discovery.scanGroups(sessionManager.getContext()!, `${baseUrl}/auth-home`);
        const g1001 = groups.find((g) => g.threadId === '1001');
        const g2002 = groups.find((g) => g.threadId === '2002');
        const vanity = groups.find((g) => g.threadId === 'john.doe');

        expect(g1001).toMatchObject({
          threadId: '1001',
          name: 'Nhóm Công Việc',
          isMonitored: true
        });
        expect(g2002).toMatchObject({
          threadId: '2002',
          threadUrl: 'https://www.messenger.com/e2ee/t/2002',
          name: 'Nhóm Bảo Mật E2EE',
          isMonitored: false
        });
        expect(vanity).toBeUndefined();
      } finally {
        await sessionManager.stop();
      }
    });
  });

  describe('SessionManager Checkpoint & Login redirect detection', () => {
    it('immediately enters AUTH_REQUIRED on /login or /checkpoint redirects without touching checkpoint inputs', async () => {
      const statuses: string[] = [];
      const profileDir = path.join(tempRoot, 'profile-auth');
      const sessionManager = new SessionManager(profileDir, db, (s) => statuses.push(s));

      try {
        const loginOk = await sessionManager.startHeadlessSession(`${baseUrl}/login`);
        expect(loginOk).toBe(false);
        expect(sessionManager.getStatus()).toBe('AUTH_REQUIRED');

        const cpOk = await sessionManager.startHeadlessSession(`${baseUrl}/redirect-checkpoint`);
        expect(cpOk).toBe(false);
        expect(sessionManager.getStatus()).toBe('AUTH_REQUIRED');
        expect(checkpointTouched).toBe(false);
        expect(statuses).toContain('AUTH_REQUIRED');
      } finally {
        await sessionManager.stop();
      }
    });

    it('persists botName & botSenderKey when authenticated and transitions to AUTH_REQUIRED if later navigated to /checkpoint', async () => {
      const profileDir = path.join(tempRoot, 'profile-live');
      const sessionManager = new SessionManager(profileDir, db);

      try {
        const ok = await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        expect(ok).toBe(true);
        expect(sessionManager.getStatus()).toBe('MONITORING');

        const settings = db.getSettings();
        expect(settings.botName).toBe('Nick Phụ Bot');
        expect(settings.botSenderKey).toBe('https://www.facebook.com/nick.phu.bot');

        const page = sessionManager.getContext()!.pages()[0];
        await page.goto(`${baseUrl}/checkpoint/1501092823525282/`);

        await vi.waitFor(() => {
          expect(sessionManager.getStatus()).toBe('AUTH_REQUIRED');
        });
        expect(checkpointTouched).toBe(false);
      } finally {
        await sessionManager.stop();
      }
    });
  });

  describe('GroupWatcherPool end-to-end integration', () => {
    it('opens monitored tab, caches text+image, logs IGNORED for ignored user, resends once for normal user, pauses while PAUSED, and closes tab when unmonitored', async () => {
      const profileDir = path.join(tempRoot, 'profile-pool');
      const mediaCacheDir = path.join(tempRoot, 'media-cache');
      const events: WsServerEvent[] = [];

      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 20);
      const sessionManager = new SessionManager(profileDir, db);
      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer,
        onEvent: (evt) => events.push(evt),
        watchdogIntervalMs: 30_000
      });

      const threadId = '888999';
      db.upsertGroups([
        {
          threadId,
          threadUrl: `${baseUrl}/group/${threadId}`,
          name: 'Nhóm Dự Án Alpha',
          avatarUrl: null
        }
      ]);
      db.setGroupMonitored(threadId, true);
      db.addIgnoredUser({
        scopeThreadId: threadId,
        matchType: 'display_name',
        matchValue: 'Người Được Miễn',
        note: 'VIP'
      });

      try {
        const started = await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        expect(started).toBe(true);

        await pool.syncTabs();
        expect(pool.getTabStatuses()[threadId]).toBe('listening');

        const groupPage = sessionManager
          .getContext()!
          .pages()
          .find((p) => p.url().includes(`/group/${threadId}`))!;
        expect(groupPage).toBeDefined();

        // 1. Incoming message with text + image from normal member
        await groupPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'row-normal-1',
            senderName: 'Nguyễn Văn A',
            senderKey: 'https://www.facebook.com/nguyen.van.a',
            text: 'Báo cáo doanh thu quý 4',
            imgSrc: '/media/sample.png',
            imgAlt: 'chart.png'
          });
        });

        let normalMsgId = '';
        await vi.waitFor(async () => {
          normalMsgId =
            (await groupPage.locator('#row-normal-1').getAttribute('data-au-id')) ?? '';
          expect(normalMsgId).toBeTruthy();
          const cached = db.getCachedMessage(normalMsgId);
          expect(cached).not.toBeNull();
          expect(cached?.textContent).toBe('Báo cáo doanh thu quý 4');
          expect(cached?.attachments).toHaveLength(1);
          expect(fs.existsSync(cached!.attachments[0].filePath)).toBe(true);
        });

        // 2. Incoming message + unsend from ignored_users member -> IGNORED, no resend
        await groupPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'row-ignored-1',
            senderName: 'Người Được Miễn',
            senderKey: 'https://www.facebook.com/vip.member',
            text: 'Tin mật không gửi lại'
          });
        });

        await vi.waitFor(async () => {
          const id = await groupPage.locator('#row-ignored-1').getAttribute('data-au-id');
          expect(id).toBeTruthy();
          expect(db.getCachedMessage(id!)).not.toBeNull();
        });

        await groupPage.evaluate(() => {
          (window as unknown as { __unsendRow: (id: string, sender: string) => void }).__unsendRow(
            'row-ignored-1',
            'Người Được Miễn'
          );
        });

        await vi.waitFor(() => {
          const logs = db.listUnsendLogs();
          expect(logs.some((l) => l.senderName === 'Người Được Miễn' && l.actionTaken === 'IGNORED')).toBe(true);
        });

        let submissions = await groupPage.evaluate(
          () => (window as unknown as { __submissions: ComposerSubmission[] }).__submissions
        );
        expect(submissions).toHaveLength(0);

        // 3. Unsend non-ignored message (+ duplicate mutation) -> RESENT exactly once with text & image
        await groupPage.evaluate(() => {
          const w = window as unknown as { __unsendRow: (id: string, sender: string) => void };
          w.__unsendRow('row-normal-1', 'Nguyễn Văn A');
          w.__unsendRow('row-normal-1', 'Nguyễn Văn A');
        });

        await vi.waitFor(() => {
          const logs = db.listUnsendLogs();
          const resentLogs = logs.filter((l) => l.senderName === 'Nguyễn Văn A' && l.actionTaken === 'RESENT');
          expect(resentLogs).toHaveLength(1);
        });

        // Trigger another mutation on row-normal-1 to confirm no duplicate resend
        await groupPage.evaluate(() => {
          const row = document.getElementById('row-normal-1');
          if (row) {
            row.setAttribute('class', 're-mutated-tombstone');
          }
        });
        await new Promise((r) => setTimeout(r, 120));

        submissions = await groupPage.evaluate(
          () => (window as unknown as { __submissions: ComposerSubmission[] }).__submissions
        );
        expect(submissions).toHaveLength(1);
        expect(submissions[0].submittedText).toBe('[Nguyễn Văn A] vừa thu hồi: Báo cáo doanh thu quý 4');
        expect(submissions[0].attachedFiles).toHaveLength(1);

        const resentLogsAfter = db
          .listUnsendLogs()
          .filter((l) => l.senderName === 'Nguyễn Văn A' && l.actionTaken === 'RESENT');
        expect(resentLogsAfter).toHaveLength(1);
        expect(events.some((e) => e.type === 'unsend_logged' && e.entry.actionTaken === 'RESENT')).toBe(true);

        // 4. Pause monitoring -> incoming message unsent while PAUSED must NOT be resent
        sessionManager.pauseMonitoring();
        expect(sessionManager.getStatus()).toBe('PAUSED');

        await groupPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'row-paused-1',
            senderName: 'Trần Thị B',
            senderKey: 'https://www.facebook.com/tran.b',
            text: 'Thu hồi lúc đang tạm dừng'
          });
        });

        await vi.waitFor(async () => {
          const id = await groupPage.locator('#row-paused-1').getAttribute('data-au-id');
          expect(id).toBeTruthy();
          expect(db.getCachedMessage(id!)).not.toBeNull();
        });

        await groupPage.evaluate(() => {
          (window as unknown as { __unsendRow: (id: string, sender: string) => void }).__unsendRow(
            'row-paused-1',
            'Trần Thị B'
          );
        });
        await new Promise((r) => setTimeout(r, 150));

        submissions = await groupPage.evaluate(
          () => (window as unknown as { __submissions: ComposerSubmission[] }).__submissions
        );
        expect(submissions).toHaveLength(1);
        expect(db.listUnsendLogs().some((l) => l.senderName === 'Trần Thị B' && l.actionTaken === 'RESENT')).toBe(
          false
        );

        // 5. Resume monitoring + message edit -> unsend resends latest edited text
        sessionManager.resumeMonitoring();
        expect(sessionManager.getStatus()).toBe('MONITORING');

        await groupPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'row-resumed-1',
            senderName: 'Lê Văn C',
            senderKey: 'https://www.facebook.com/le.c',
            text: 'Nội dung ban đầu'
          });
        });

        let resumedMsgId = '';
        await vi.waitFor(async () => {
          resumedMsgId =
            (await groupPage.locator('#row-resumed-1').getAttribute('data-au-id')) ?? '';
          expect(resumedMsgId).toBeTruthy();
          expect(db.getCachedMessage(resumedMsgId)?.textContent).toBe('Nội dung ban đầu');
        });

        await groupPage.evaluate(() => {
          const bubble = document.querySelector('#row-resumed-1 [dir="auto"]');
          if (bubble) {
            bubble.textContent = 'Nội dung đã chỉnh sửa';
          }
        });

        await vi.waitFor(() => {
          expect(db.getCachedMessage(resumedMsgId)?.textContent).toBe('Nội dung đã chỉnh sửa');
        });

        await groupPage.evaluate(() => {
          (window as unknown as { __unsendRow: (id: string, sender: string) => void }).__unsendRow(
            'row-resumed-1',
            'Lê Văn C'
          );
        });

        await vi.waitFor(async () => {
          const subs = await groupPage.evaluate(
            () => (window as unknown as { __submissions: ComposerSubmission[] }).__submissions
          );
          expect(subs).toHaveLength(2);
          expect(subs[1].submittedText).toBe('[Lê Văn C] vừa thu hồi: Nội dung đã chỉnh sửa');
        });

        // 6. Unmonitor group + syncTabs() -> closes tab immediately
        db.setGroupMonitored(threadId, false);
        await pool.syncTabs();

        expect(groupPage.isClosed()).toBe(true);
        expect(pool.getTabStatuses()[threadId]).toBe('off');
      } finally {
        await pool.stopAll();
        await sessionManager.stop();
      }
    });

    it('preserves persisted listeningEnabled=false as PAUSED on startHeadlessSession, scans secondary navigation rail, and recovers about:blank error tabs', async () => {
      const profileDir = path.join(tempRoot, 'profile-pause-recover');
      const mediaCacheDir = path.join(tempRoot, 'media-pause-recover');
      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 20);
      const sessionManager = new SessionManager(profileDir, db);
      const discovery = new GroupDiscoveryService(db);

      // 1. Persist paused state before headless start
      db.updateSettings({ listeningEnabled: false });

      let allowGroupRecovery = false;
      const auxServer = http.createServer((req, res) => {
        const u = req.url ?? '/';
        if (u === '/flaky-group/777888') {
          if (!allowGroupRecovery) {
            req.socket.destroy();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><body><div role="main"><div role="row"><h4>A</h4><div dir="auto">Hi</div></div></div></body></html>');
          return;
        }
        if (u === '/dual-nav') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <!doctype html><html><body>
              <div role="navigation" aria-label="Icon Rail"><a href="/marketplace">Marketplace</a></div>
              <div role="navigation" aria-label="Danh sách đoạn chat">
                <a href="/t/777888"><span dir="auto">Nhóm Sau Icon Rail</span></a>
              </div>
            </body></html>
          `);
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => auxServer.listen(0, '127.0.0.1', () => resolve()));
      const auxUrl = `http://127.0.0.1:${(auxServer.address() as AddressInfo).port}`;

      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer,
        watchdogIntervalMs: 80
      });

      try {
        const started = await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        expect(started).toBe(true);
        expect(sessionManager.getStatus()).toBe('PAUSED');
        expect(db.getSettings().listeningEnabled).toBe(false);

        // 2. Scan groups when first [role="navigation"] is an empty icon rail
        const navPage = await sessionManager.getContext()!.newPage();
        await navPage.goto(`${auxUrl}/dual-nav`);
        const found = await discovery.scanGroupsFromPage(navPage);
        await navPage.close();
        expect(found.some((g) => g.threadId === '777888' && g.name === 'Nhóm Sau Icon Rail')).toBe(true);

        // 3. Initial open fails (leaving page on about:blank with status 'error'), then watchdog recovers via goto(threadUrl)
        db.upsertGroups([{ threadId: '777888', threadUrl: `${auxUrl}/flaky-group/777888`, name: 'Nhóm Flaky', avatarUrl: null }]);
        db.setGroupMonitored('777888', true);
        await pool.syncTabs();
        expect(pool.getTabStatuses()['777888']).toBe('error');

        allowGroupRecovery = true;
        await vi.waitFor(() => {
          expect(pool.getTabStatuses()['777888']).toBe('listening');
          const recoveredPage = sessionManager
            .getContext()!
            .pages()
            .find((p) => p.url().includes('/flaky-group/777888'));
          expect(recoveredPage).toBeDefined();
        }, { timeout: 3000 });
      } finally {
        await pool.stopAll();
        await sessionManager.stop();
        await new Promise<void>((resolve) => auxServer.close(() => resolve()));
      }
    });

    it('reconciles vanity Facebook profile URLs against React Fiber I64 senderId and resends rasterized <svg> Like stickers without sender avatars', async () => {
      const profileDir = path.join(tempRoot, 'profile-vanity-like');
      const mediaCacheDir = path.join(tempRoot, 'media-vanity-like');
      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 20);
      const sessionManager = new SessionManager(profileDir, db);
      vi.spyOn(sessionManager, 'resolveProfileSenderKey').mockImplementation(async (raw) =>
        raw.includes('nguyenhoang.hiep2804') ? '100030652008713' : null
      );

      // Pre-existing unresolved vanity URL rule (simulating rule already stored in data/app.db)
      db.addIgnoredUser({
        scopeThreadId: null,
        matchType: 'sender_key',
        matchValue: 'https://www.facebook.com/nguyenhoang.hiep2804',
        note: ''
      });

      const threadId = '555666';
      db.upsertGroups([
        {
          threadId,
          threadUrl: `${baseUrl}/group/${threadId}`,
          name: 'Nhóm Kiểm Chứng Live Bugs',
          avatarUrl: null
        }
      ]);
      db.setGroupMonitored(threadId, true);

      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer
      });

      try {
        const started = await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        expect(started).toBe(true);
        await pool.syncTabs();

        // Confirm pre-existing rule was reconciled to numeric UID 100030652008713
        expect(db.listIgnoredUsers()[0].resolvedSenderKey).toBe('100030652008713');

        const groupPage = sessionManager
          .getContext()!
          .pages()
          .find((p) => p.url().includes(`/group/${threadId}`))!;
        expect(groupPage).toBeDefined();

        // 1. Inject Comet row from Hiệp (no <a> link, only React Fiber I64 senderId [23290, 863684873] = 100030652008713)
        await groupPage.evaluate(() => {
          const log = document.getElementById('message-list')!;
          const row = document.createElement('div');
          row.id = 'comet-hiep-1';
          row.setAttribute('data-scope', 'messages_table');
          row.setAttribute('data-message-id', 'mid.$hiep_vanity_1');
          row.setAttribute('aria-roledescription', 'tin nhắn');
          row.setAttribute('aria-label', 'Lúc 15:40, Hiệp: Tin nhắn cần bỏ qua');
          row.innerHTML = `
            <h4 dir="auto"><span>Hiệp</span></h4>
            <span dir="auto"><div dir="auto">Tin nhắn cần bỏ qua</div></span>
          `;
          (row as unknown as Record<string, unknown>)['__reactFiber$mock'] = {
            memoizedProps: {
              message: {
                messageId: 'mid.$hiep_vanity_1',
                senderId: [23290, 863684873]
              }
            },
            return: null
          };
          log.appendChild(row);
        });

        await vi.waitFor(() => {
          const msg = db.getCachedMessage('mid.$hiep_vanity_1');
          expect(msg?.senderKey).toBe('100030652008713');
        });

        // Unsend Hiệp's message -> MUST be IGNORED (not resent!)
        await groupPage.evaluate(() => {
          const row = document.getElementById('comet-hiep-1')!;
          row.setAttribute('aria-label', 'Lúc 15:40, Hiệp: Tin nhắn đã xóa');
          row.innerHTML = `<h4 dir="auto"><span>Hiệp</span></h4><span dir="auto"><div dir="auto">Hiệp đã xóa một tin nhắn</div></span>`;
        });

        await vi.waitFor(() => {
          const logs = db.listUnsendLogs();
          expect(logs.some((l) => l.senderName === 'Hiệp' && l.actionTaken === 'IGNORED')).toBe(true);
        });

        // 2. Inject Comet Like icon (<svg>) row from non-ignored Ph X Dy alongside a 28x28 avatar <img>
        await groupPage.evaluate((srvUrl) => {
          const main = document.querySelector('[role="main"]')!;
          const box = document.querySelector('[role="textbox"]')!;
          const likeBtn = document.createElement('div');
          likeBtn.id = 'mock-native-like-btn';
          likeBtn.setAttribute('role', 'button');
          likeBtn.setAttribute('aria-label', 'Gửi lượt thích');
          likeBtn.style.cssText = 'width:32px;height:32px;';
          likeBtn.textContent = '👍';
          (window as unknown as { __nativeLikeClicks: number }).__nativeLikeClicks = 0;
          likeBtn.addEventListener('click', () => {
            (window as unknown as { __nativeLikeClicks: number }).__nativeLikeClicks++;
          });
          main.appendChild(likeBtn);
          box.addEventListener('keydown', () => {
            likeBtn.style.display = 'block';
          });

          const log = document.getElementById('message-list')!;
          const row = document.createElement('div');
          row.id = 'comet-dy-like';
          row.setAttribute('data-scope', 'messages_table');
          row.setAttribute('data-message-id', 'mid.$dy_like_1');
          row.setAttribute('aria-roledescription', 'tin nhắn');
          row.setAttribute('aria-label', 'Lúc 15:41, Ph X Dy: Có một nhãn dán đính kèm, tiêu đề là Like, thumbs up');
          row.setAttribute('style', '--chat-composer-button-color: #0084ff;');
          row.innerHTML = `
            <div role="button"><img src="${srvUrl}/media/photo-test.png" alt="Ph X Dy" style="width: 28px; height: 28px;" /></div>
            <h4 dir="auto"><span>Ph X Dy</span></h4>
            <div role="img" aria-label="Like, thumbs up">
              <svg viewBox="0 0 16 16" width="36" height="36">
                <path d="M2 6h12v8H2z" fill="var(--chat-composer-button-color)"></path>
              </svg>
            </div>
          `;
          log.appendChild(row);
        }, baseUrl);

        await vi.waitFor(() => {
          const msg = db.getCachedMessage('mid.$dy_like_1');
          expect(msg).not.toBeNull();
          expect(msg?.specialIcon).toBe('like');
          expect(msg?.attachments).toHaveLength(0);
        });

        // Unsend Dy's Like icon -> MUST resend header + click native Like button (0 image files, logged as 👍 (Nút Like))
        await groupPage.evaluate((srvUrl) => {
          const row = document.getElementById('comet-dy-like')!;
          row.setAttribute('aria-label', 'Lúc 15:41, Ph X Dy: Tin nhắn đã xóa');
          row.innerHTML = `
            <div role="button"><img src="${srvUrl}/media/photo-test.png" alt="Ph X Dy" style="width: 28px; height: 28px;" /></div>
            <h4 dir="auto"><span>Ph X Dy</span></h4>
            <span dir="auto"><div dir="auto">Ph X Dy đã xóa một tin nhắn</div></span>
          `;
        }, baseUrl);

        await vi.waitFor(async () => {
          const state = await groupPage.evaluate(() => ({
            subs: (window as unknown as { __submissions: ComposerSubmission[] }).__submissions,
            likeClicks: (window as unknown as { __nativeLikeClicks: number }).__nativeLikeClicks
          }));
          expect(state.subs).toHaveLength(1);
          expect(state.subs[0].submittedText).toBe('[Ph X Dy] vừa thu hồi:');
          expect(state.subs[0].attachedFiles).toEqual([]);
          expect(state.likeClicks).toBe(1);
        });

        await vi.waitFor(() => {
          expect(
            db.listUnsendLogs().some((l) => l.senderName === 'Ph X Dy' && l.textContent === '👍 (Nút Like)')
          ).toBe(true);
        });
      } finally {
        await pool.stopAll();
        await sessionManager.stop();
      }
    });

    it('decouples slow media harvesting so a fast text unsend in the same group is never blocked behind a slow video download', async () => {
      const profileDir = path.join(tempRoot, 'profile-decoupled');
      const mediaCacheDir = path.join(tempRoot, 'media-decoupled');
      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 10);
      const sessionManager = new SessionManager(profileDir, db);

      let releaseSlowHarvest!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlowHarvest = resolve;
      });
      const origHarvest = harvester.harvestForMessage.bind(harvester);
      vi.spyOn(harvester, 'harvestForMessage').mockImplementation(async (page, threadId, msg) => {
        if (msg.localMsgId === 'mid.$slow_vid') {
          await slowGate;
        }
        return origHarvest(page, threadId, msg);
      });

      const threadId = '888999';
      db.upsertGroups([
        {
          threadId,
          threadUrl: `${baseUrl}/group/${threadId}`,
          name: 'Nhóm Decoupled',
          avatarUrl: null
        }
      ]);
      db.setGroupMonitored(threadId, true);

      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer
      });

      try {
        await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        await pool.syncTabs();

        // Idle bootstrap tab should be parked on about:blank to save RAM
        const bootstrapPage = sessionManager.getContext()!.pages()[0];
        expect(bootstrapPage.url()).toBe('about:blank');

        const groupPage = sessionManager
          .getContext()!
          .pages()
          .find((p) => p.url().includes(`/group/${threadId}`))!;

        // 1. User A sends a heavy image whose harvest is intentionally stuck behind slowGate
        await groupPage.evaluate((srvUrl) => {
          const log = document.getElementById('message-list')!;
          const slowRow = document.createElement('div');
          slowRow.id = 'slow-row';
          slowRow.setAttribute('data-scope', 'messages_table');
          slowRow.setAttribute('data-message-id', 'mid.$slow_vid');
          slowRow.setAttribute('aria-label', 'Lúc 16:00, User A: Video nặng');
          slowRow.innerHTML = `<h4>User A</h4><div data-message-bubble="true"><div dir="auto">Video nặng</div><img src="${srvUrl}/media/photo-test.png" alt="vid" width="120" height="120" /></div>`;
          log.appendChild(slowRow);
        }, baseUrl);

        // Text record for mid.$slow_vid MUST hit SQLite immediately even before harvest finishes
        await vi.waitFor(() => {
          expect(db.getCachedMessage('mid.$slow_vid')?.textContent).toBe('Video nặng');
        });

        // 2. While slowGate is STILL blocked, User B sends & unsends a text message -> MUST resend immediately!
        await groupPage.evaluate(() => {
          const log = document.getElementById('message-list')!;
          const fastRow = document.createElement('div');
          fastRow.id = 'fast-row';
          fastRow.setAttribute('data-scope', 'messages_table');
          fastRow.setAttribute('data-message-id', 'mid.$fast_txt');
          fastRow.setAttribute('aria-label', 'Lúc 16:01, User B: Tin gấp');
          fastRow.innerHTML = `<h4>User B</h4><div data-message-bubble="true"><div dir="auto">Tin gấp</div></div>`;
          log.appendChild(fastRow);
        });

        await vi.waitFor(() => {
          expect(db.getCachedMessage('mid.$fast_txt')?.textContent).toBe('Tin gấp');
        });

        await groupPage.evaluate(() => {
          const r = document.getElementById('fast-row')!;
          r.setAttribute('aria-label', 'Lúc 16:01, User B: Tin nhắn đã xóa');
          r.innerHTML = `<h4>User B</h4><span dir="auto"><div dir="auto">User B đã xóa một tin nhắn</div></span>`;
        });

        await vi.waitFor(
          async () => {
            const subs = await groupPage.evaluate(
              () => (window as unknown as { __submissions: ComposerSubmission[] }).__submissions
            );
            expect(subs).toHaveLength(1);
            expect(subs[0].submittedText).toBe('[User B] vừa thu hồi: Tin gấp');
          },
          { timeout: 1500 }
        );
      } finally {
        releaseSlowHarvest();
        await pool.stopAll();
        await sessionManager.stop();
      }
    });

    it('upgrades short cached senderName to full Facebook name learned later for the same senderKey without triggering false self-ignore when bot shares full name', async () => {
      const profileDir = path.join(tempRoot, 'profile-fullname');
      const mediaCacheDir = path.join(tempRoot, 'media-fullname');
      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 10);
      const sessionManager = new SessionManager(profileDir, db);

      // Bot shares the same full display name ("Nguyễn Hoàng Hiệp") as the peer, with a DIFFERENT UID!
      const threadId = '888999';
      db.upsertGroups([
        {
          threadId,
          threadUrl: `${baseUrl}/group/${threadId}`,
          name: 'Nhóm Full Name',
          avatarUrl: null
        }
      ]);
      db.setGroupMonitored(threadId, true);

      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer
      });

      try {
        await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        db.updateSettings({
          botName: 'Nguyễn Hoàng Hiệp',
          botSenderKey: '100092325038237'
        });
        await pool.syncTabs();

        const groupPage = sessionManager
          .getContext()!
          .pages()
          .find((p) => p.url().includes(`/group/${threadId}`))!;

        // 1. First bubble arrives BEFORE avatar renders -> initially cached with short name "Hiệp" + UID 100030652008713
        await groupPage.evaluate(() => {
          const log = document.getElementById('message-list')!;
          const row1 = document.createElement('div');
          row1.id = 'fn-row-1';
          row1.setAttribute('data-scope', 'messages_table');
          row1.setAttribute('data-message-id', 'mid.$fn1');
          row1.setAttribute('aria-roledescription', 'tin nhắn');
          row1.setAttribute('aria-label', 'Lúc 16:50, Hiệp: Tin đầu tiên');
          row1.innerHTML = `<h4 dir="auto"><span>Hiệp</span></h4><span dir="auto"><div dir="auto">Tin đầu tiên</div></span>`;
          (row1 as unknown as Record<string, unknown>)['__reactFiber$fn1'] = {
            memoizedProps: { message: { messageId: 'mid.$fn1', senderId: [23290, 863684873] } },
            return: null
          };
          log.appendChild(row1);
        });

        await vi.waitFor(() => {
          expect(db.getCachedMessage('mid.$fn1')?.senderName).toBe('Hiệp');
        });

        // 2. Second bubble arrives WITH 28x28 avatar carrying full Facebook display name "Nguyễn Hoàng Hiệp"
        await groupPage.evaluate((srvUrl) => {
          const log = document.getElementById('message-list')!;
          const row2 = document.createElement('div');
          row2.id = 'fn-row-2';
          row2.setAttribute('data-scope', 'messages_table');
          row2.setAttribute('data-message-id', 'mid.$fn2');
          row2.setAttribute('aria-roledescription', 'tin nhắn');
          row2.setAttribute('aria-label', 'Lúc 16:51, Hiệp: Tin thứ hai');
          row2.innerHTML = `
            <div role="button"><img src="${srvUrl}/media/sample.png" alt="Nguyễn Hoàng Hiệp" width="28" height="28" /></div>
            <h4 dir="auto"><span>Hiệp</span></h4>
            <span dir="auto"><div dir="auto">Tin thứ hai</div></span>
          `;
          (row2 as unknown as Record<string, unknown>)['__reactFiber$fn2'] = {
            memoizedProps: { message: { messageId: 'mid.$fn2', senderId: [23290, 863684873] } },
            return: null
          };
          log.appendChild(row2);
        }, baseUrl);

        await vi.waitFor(() => {
          expect(db.getCachedMessage('mid.$fn2')?.senderName).toBe('Nguyễn Hoàng Hiệp');
        });

        // 3. Unsend FIRST message -> MUST resend using FULL Facebook name "[Nguyễn Hoàng Hiệp] vừa thu hồi: Tin đầu tiên"
        await groupPage.evaluate(() => {
          const r1 = document.getElementById('fn-row-1')!;
          r1.setAttribute('aria-label', 'Lúc 16:50, Hiệp: Tin nhắn đã xóa');
          r1.innerHTML = `<h4 dir="auto"><span>Hiệp</span></h4><span dir="auto"><div dir="auto">Hiệp đã xóa một tin nhắn</div></span>`;
        });

        await vi.waitFor(async () => {
          const subs = await groupPage.evaluate(
            () => (window as unknown as { __submissions: ComposerSubmission[] }).__submissions
          );
          expect(subs).toHaveLength(1);
          expect(subs[0].submittedText).toBe('[Nguyễn Hoàng Hiệp] vừa thu hồi: Tin đầu tiên');
        });
      } finally {
        await pool.stopAll();
        await sessionManager.stop();
      }
    });

    it('captures native stickerId + stickerUri from Comet sticker row and resends identical native borderless sticker on unsend', async () => {
      const profileDir = path.join(tempRoot, 'profile-native-stk');
      const mediaCacheDir = path.join(tempRoot, 'media-native-stk');
      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 10);
      const sessionManager = new SessionManager(profileDir, db);

      const threadId = '888999';
      db.upsertGroups([
        {
          threadId,
          threadUrl: `${baseUrl}/group/${threadId}`,
          name: 'Nhóm Native Sticker',
          avatarUrl: null
        }
      ]);
      db.setGroupMonitored(threadId, true);

      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer
      });

      try {
        await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        await pool.syncTabs();

        const groupPage = sessionManager
          .getContext()!
          .pages()
          .find((p) => p.url().includes(`/group/${threadId}`))!;

        const stickerUrl = `${baseUrl}/media/sample.png`;

        // Wire mock Messenger "Chọn nhãn dán" button with React entrypointProps.onSelect
        await groupPage.evaluate(() => {
          const main = document.querySelector('[role="main"]')!;
          const stkBtn = document.createElement('div');
          stkBtn.setAttribute('role', 'button');
          stkBtn.setAttribute('aria-label', 'Chọn nhãn dán');
          main.appendChild(stkBtn);

          (window as unknown as { __sentStickers: unknown[] }).__sentStickers = [];
          (stkBtn as unknown as Record<string, unknown>)['__reactFiber$mock'] = {
            memoizedProps: {},
            return: {
              memoizedProps: {
                entrypointProps: {
                  isSecureThread: false,
                  onSelect: (s: { stickerID: string }, m: { uri: string }) => {
                    (window as unknown as { __sentStickers: unknown[] }).__sentStickers.push({
                      stickerID: s.stickerID,
                      uri: m.uri
                    });
                  }
                }
              },
              return: null
            }
          };
        });

        // Inject real-style Comet sticker row with 28x28 full-name avatar + child fiber stickerId
        await groupPage.evaluate((stkUrl) => {
          const log = document.getElementById('message-list')!;
          const row = document.createElement('div');
          row.id = 'native-stk-live';
          row.setAttribute('data-scope', 'messages_table');
          row.setAttribute('data-message-id', 'mid.$native_stk_e2e');
          row.setAttribute('aria-roledescription', 'tin nhắn');
          row.setAttribute('aria-label', 'Lúc 17:15, Hiệp: Có một nhãn dán đính kèm, tiêu đề là Bugcat Capoo');
          row.innerHTML = `
            <div role="button"><img src="${stkUrl}" alt="Nguyễn Hoàng Hiệp" width="28" height="28" /></div>
            <h4 dir="auto"><span>Hiệp</span></h4>
            <div role="img" aria-label="Bugcat Capoo sticker" style="background-image: url(&quot;${stkUrl}&quot;); width: 96px; height: 96px;"></div>
          `;
          (row as unknown as Record<string, unknown>)['__reactFiber$live'] = {
            memoizedProps: {},
            return: null,
            child: {
              memoizedProps: {
                message: {
                  messageId: 'mid.$native_stk_e2e',
                  senderId: [23290, 863684873],
                  stickerId: [55254, 4107447986]
                }
              },
              child: null,
              sibling: null
            }
          };
          log.appendChild(row);
        }, stickerUrl);

        await vi.waitFor(() => {
          const cached = db.getCachedMessage('mid.$native_stk_e2e');
          expect(cached?.senderName).toBe('Nguyễn Hoàng Hiệp');
          expect(cached?.stickerId).toBe('237318230421170');
          expect(cached?.stickerUri).toBe(stickerUrl);
        });

        // Unsend sticker -> MUST send "[Nguyễn Hoàng Hiệp] vừa thu hồi:" + invoke native sticker onSelect (0 file uploads!)
        await groupPage.evaluate(() => {
          const r = document.getElementById('native-stk-live')!;
          r.setAttribute('aria-label', 'Lúc 17:15, Hiệp: Tin nhắn đã xóa');
          r.innerHTML = `<h4 dir="auto"><span>Hiệp</span></h4><span dir="auto"><div dir="auto">Hiệp đã xóa một tin nhắn</div></span>`;
        });

        await vi.waitFor(async () => {
          const state = await groupPage.evaluate(() => ({
            subs: (window as unknown as { __submissions: ComposerSubmission[] }).__submissions,
            sentStickers: (window as unknown as { __sentStickers: unknown[] }).__sentStickers
          }));
          expect(state.subs).toHaveLength(1);
          expect(state.subs[0].submittedText).toBe('[Nguyễn Hoàng Hiệp] vừa thu hồi:');
          expect(state.subs[0].attachedFiles).toEqual([]);
          expect(state.sentStickers).toEqual([
            {
              stickerID: '237318230421170',
              uri: stickerUrl
            }
          ]);
        });
      } finally {
        await pool.stopAll();
        await sessionManager.stop();
      }
    });

    it('dispatches sendMessageToGroup on open monitored tab, uses temporary tab for unmonitored group, and enforces session gating', async () => {
      const profileDir = path.join(tempRoot, 'profile-send-group');
      const mediaCacheDir = path.join(tempRoot, 'media-send-group');
      const tempAttachmentPath = path.join(tempRoot, 'event-flyer.png');
      fs.writeFileSync(tempAttachmentPath, SAMPLE_PNG_BYTES);

      const tempSubmissions: ComposerSubmission[] = [];
      const auxServer = http.createServer((req, res) => {
        const u = req.url ?? '/';
        if (u === '/submit-beacon' && req.method === 'POST') {
          let body = '';
          req.on('data', (chunk) => {
            body += String(chunk);
          });
          req.on('end', () => {
            tempSubmissions.push(JSON.parse(body) as ComposerSubmission);
            res.writeHead(204).end();
          });
          return;
        }
        if (u === '/unmonitored/999000') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html>
            <html>
              <body>
                <div role="dialog" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.4);">
                  <div role="button" aria-label="Đóng" id="close-overlay" style="width:30px;height:30px;">X</div>
                </div>
                <div role="main">
                  <input type="file" multiple style="display:none" />
                  <div role="textbox" contenteditable="true" aria-label="Tin nhắn" style="min-height:36px;white-space:pre-wrap;"></div>
                </div>
                <script>
                  document.getElementById('close-overlay').addEventListener('click', (e) => {
                    e.currentTarget.parentElement.remove();
                  });
                  let pendingFiles = [];
                  const fileInput = document.querySelector('input[type="file"]');
                  const textbox = document.querySelector('[role="textbox"][contenteditable="true"]');
                  fileInput.addEventListener('change', () => {
                    pendingFiles = Array.from(fileInput.files || []).map((f) => f.name);
                  });
                  textbox.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      const text = textbox.innerText.replace(/\\r\\n/g, '\\n');
                      const files = [...pendingFiles];
                      textbox.innerHTML = '';
                      pendingFiles = [];
                      fetch('/submit-beacon', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          submittedText: text,
                          attachedFiles: files,
                          timestamp: Date.now()
                        })
                      });
                    }
                  });
                </script>
              </body>
            </html>`);
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => auxServer.listen(0, '127.0.0.1', () => resolve()));
      const auxUrl = `http://127.0.0.1:${(auxServer.address() as AddressInfo).port}`;

      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 10);
      const sessionManager = new SessionManager(profileDir, db);
      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer
      });

      const monitoredId = '888999';
      const unmonitoredId = '999000';
      const checkpointId = '777111';
      db.upsertGroups([
        {
          threadId: monitoredId,
          threadUrl: `${baseUrl}/group/${monitoredId}`,
          name: 'Nhóm Đang Theo Dõi',
          avatarUrl: null
        },
        {
          threadId: unmonitoredId,
          threadUrl: `${auxUrl}/unmonitored/${unmonitoredId}`,
          name: 'Nhóm Không Theo Dõi',
          avatarUrl: null
        },
        {
          threadId: checkpointId,
          threadUrl: `${baseUrl}/redirect-checkpoint`,
          name: 'Nhóm Bị Checkpoint',
          avatarUrl: null
        }
      ]);
      db.setGroupMonitored(monitoredId, true);

      try {
        // 1. Before session start (STOPPED) -> rejects even with allowWhenPaused
        const stoppedRes = await pool.sendMessageToGroup(monitoredId, {
          text: 'Không được gửi khi STOPPED',
          allowWhenPaused: true
        });
        expect(stoppedRes.sent).toBe(false);
        expect(stoppedRes.error).toBe('Phiên Messenger chưa sẵn sàng để gửi tin nhắn');

        await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        await pool.syncTabs();

        const context = sessionManager.getContext()!;
        const pagesBefore = context.pages().length;

        // 2. Fast path on already-open monitored tab
        const monitoredRes = await pool.sendMessageToGroup(monitoredId, {
          text: 'Thông báo nhanh\nDòng 2',
          attachmentPaths: [tempAttachmentPath]
        });
        expect(monitoredRes).toEqual({ sent: true });
        expect(context.pages().length).toBe(pagesBefore);

        const monitoredPage = context.pages().find((p) => p.url().includes(`/group/${monitoredId}`))!;
        const monitoredSubs = await monitoredPage.evaluate(
          () => (window as unknown as { __submissions: ComposerSubmission[] }).__submissions
        );
        expect(monitoredSubs).toHaveLength(1);
        expect(monitoredSubs[0].submittedText).toBe('Thông báo nhanh\nDòng 2');
        expect(monitoredSubs[0].attachedFiles).toEqual(['event-flyer.png']);

        // 3. Temporary-tab fallback on unmonitored group -> opens, dismisses overlay, sends, flushes, closes
        const unmonitoredRes = await pool.sendMessageToGroup(unmonitoredId, {
          text: 'Gửi nhóm tạm\nChi tiết',
          attachmentPaths: [tempAttachmentPath]
        });
        expect(unmonitoredRes).toEqual({ sent: true });
        expect(context.pages().length).toBe(pagesBefore);
        expect(tempSubmissions).toHaveLength(1);
        expect(tempSubmissions[0].submittedText).toBe('Gửi nhóm tạm\nChi tiết');
        expect(tempSubmissions[0].attachedFiles).toEqual(['event-flyer.png']);

        // 4. Unknown group -> clean error
        const missingGroupRes = await pool.sendMessageToGroup('non-existent-group', {
          text: 'Hi'
        });
        expect(missingGroupRes).toEqual({
          sent: false,
          error: 'Không tìm thấy nhóm đích hoặc phiên trình duyệt'
        });

        // 5. PAUSED gating: denied by default, allowed when allowWhenPaused: true
        sessionManager.pauseMonitoring();
        expect(sessionManager.getStatus()).toBe('PAUSED');

        const pausedDenied = await pool.sendMessageToGroup(monitoredId, {
          text: 'Bị chặn khi PAUSED'
        });
        expect(pausedDenied).toEqual({
          sent: false,
          error: 'Phiên Messenger chưa sẵn sàng để gửi tin nhắn'
        });

        const pausedAllowed = await pool.sendMessageToGroup(monitoredId, {
          text: 'Gửi thủ công khi PAUSED',
          allowWhenPaused: true
        });
        expect(pausedAllowed).toEqual({ sent: true });

        const subsAfterPaused = await monitoredPage.evaluate(
          () => (window as unknown as { __submissions: ComposerSubmission[] }).__submissions
        );
        expect(subsAfterPaused).toHaveLength(2);
        expect(subsAfterPaused[1].submittedText).toBe('Gửi thủ công khi PAUSED');

        // 6. Temporary tab redirecting to /checkpoint must abort without touching inputs and close temp page
        sessionManager.resumeMonitoring();
        const cpRes = await pool.sendMessageToGroup(checkpointId, { text: 'Blocked by checkpoint' });
        expect(cpRes.sent).toBe(false);
        expect(cpRes.error).toBeTruthy();
        expect(checkpointTouched).toBe(false);
        expect(context.pages().every((p) => !p.url().includes('/checkpoint'))).toBe(true);
      } finally {
        await pool.stopAll();
        await sessionManager.stop();
        await new Promise<void>((resolve) => auxServer.close(() => resolve()));
      }
    });

    it('invokes onIncomingChatMessage with upgraded full Facebook name for peer messages when MONITORING, never for isSelf or PAUSED', async () => {
      const profileDir = path.join(tempRoot, 'profile-incoming-bridge');
      const mediaCacheDir = path.join(tempRoot, 'media-incoming-bridge');
      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 10);
      const sessionManager = new SessionManager(profileDir, db);

      const receivedPrimary: Array<{
        threadId: string;
        senderName: string;
        senderKey: string | null;
        isSelf: boolean;
        textContent: string;
      }> = [];
      const receivedReplacement: typeof receivedPrimary = [];

      const threadId = '888999';
      db.upsertGroups([
        {
          threadId,
          threadUrl: `${baseUrl}/group/${threadId}`,
          name: 'Nhóm Event Bridge',
          avatarUrl: null
        }
      ]);
      db.setGroupMonitored(threadId, true);

      // Seed prior full display name in DB for senderKey 100030652008713
      db.saveCachedMessage(
        {
          localMsgId: 'seed-full-name-1',
          threadId,
          senderName: 'Nguyễn Hoàng Hiệp',
          senderKey: '100030652008713',
          isSelf: false,
          textContent: 'Tin cũ trước đó',
          hasOversizedMedia: false,
          unsendHandled: false,
          createdAt: Date.now() - 5000
        },
        []
      );

      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer,
        onIncomingChatMessage: async (msg) => {
          receivedPrimary.push(msg);
          return true;
        }
      });

      try {
        await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        await pool.syncTabs();

        const groupPage = sessionManager
          .getContext()!
          .pages()
          .find((p) => p.url().includes(`/group/${threadId}`))!;
        expect(groupPage).toBeDefined();

        // 1. Peer message with short DOM name "Hiệp" + React Fiber senderId 100030652008713 -> upgraded to "Nguyễn Hoàng Hiệp"
        await groupPage.evaluate(() => {
          const log = document.getElementById('message-list')!;
          const row = document.createElement('div');
          row.id = 'bridge-peer-1';
          row.setAttribute('data-scope', 'messages_table');
          row.setAttribute('data-message-id', 'mid.$bridge_peer_1');
          row.setAttribute('aria-roledescription', 'tin nhắn');
          row.setAttribute('aria-label', 'Lúc 18:00, Hiệp: @Nick Phụ Bot /event 20:00 | Họp nhóm');
          row.innerHTML = `
            <h4 dir="auto"><span>Hiệp</span></h4>
            <span dir="auto"><div dir="auto">@Nick Phụ Bot /event 20:00 | Họp nhóm</div></span>
          `;
          (row as unknown as Record<string, unknown>)['__reactFiber$bridge1'] = {
            memoizedProps: {
              message: {
                messageId: 'mid.$bridge_peer_1',
                senderId: [23290, 863684873]
              }
            },
            return: null
          };
          log.appendChild(row);
        });

        await vi.waitFor(() => {
          expect(receivedPrimary).toHaveLength(1);
        });
        expect(receivedPrimary[0]).toEqual({
          threadId,
          senderName: 'Nguyễn Hoàng Hiệp',
          senderKey: '100030652008713',
          isSelf: false,
          textContent: '@Nick Phụ Bot /event 20:00 | Họp nhóm'
        });

        // 2. Empty text (image-only) peer message -> MUST NOT invoke onIncomingChatMessage
        await groupPage.evaluate((srvUrl) => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'bridge-img-only',
            senderName: 'Trần Văn B',
            senderKey: 'https://www.facebook.com/tran.van.b',
            imgSrc: `${srvUrl}/media/sample.png`
          });
        }, baseUrl);

        await vi.waitFor(async () => {
          const id = await groupPage.locator('#bridge-img-only').getAttribute('data-au-id');
          expect(id).toBeTruthy();
          expect(db.getCachedMessage(id!)).not.toBeNull();
        });
        expect(receivedPrimary).toHaveLength(1);

        // 3. Self message (data-self="true") -> MUST NEVER invoke onIncomingChatMessage
        await groupPage.evaluate(() => {
          const log = document.getElementById('message-list')!;
          const selfRow = document.createElement('div');
          selfRow.id = 'bridge-self-1';
          selfRow.setAttribute('role', 'row');
          selfRow.setAttribute('data-self', 'true');
          selfRow.setAttribute('data-message-id', 'mid.$bridge_self_1');
          selfRow.innerHTML = `<div dir="auto" data-message-bubble="true">@Nick Phụ Bot /event 21:00 | Tự gửi</div>`;
          log.appendChild(selfRow);
        });

        await vi.waitFor(() => {
          expect(db.getCachedMessage('mid.$bridge_self_1')).not.toBeNull();
        });
        await new Promise((r) => setTimeout(r, 80));
        expect(receivedPrimary).toHaveLength(1);

        // 4. PAUSED state -> caches message in DB, does NOT invoke onIncomingChatMessage
        sessionManager.pauseMonitoring();
        await groupPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'bridge-paused-1',
            senderName: 'Lê Thị C',
            senderKey: 'https://www.facebook.com/le.thi.c',
            text: '@Nick Phụ Bot /event list'
          });
        });

        await vi.waitFor(async () => {
          const id = await groupPage.locator('#bridge-paused-1').getAttribute('data-au-id');
          expect(id).toBeTruthy();
          expect(db.getCachedMessage(id!)).not.toBeNull();
        });
        await new Promise((r) => setTimeout(r, 80));
        expect(receivedPrimary).toHaveLength(1);

        // 5. Resume + setIncomingChatMessageHandler (including swallowing handler rejections without breaking queue)
        sessionManager.resumeMonitoring();
        let rejectNext = true;
        pool.setIncomingChatMessageHandler(async (msg) => {
          receivedReplacement.push(msg);
          if (rejectNext) {
            rejectNext = false;
            throw new Error('simulated handler failure');
          }
          return true;
        });

        await groupPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'bridge-resumed-1',
            senderName: 'Phạm D',
            senderKey: 'https://www.facebook.com/pham.d',
            text: '@Nick Phụ Bot /event help'
          });
        });
        await vi.waitFor(() => {
          expect(receivedReplacement).toHaveLength(1);
        });

        await groupPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'bridge-resumed-2',
            senderName: 'Phạm D',
            senderKey: 'https://www.facebook.com/pham.d',
            text: 'Tin tiếp theo sau lỗi'
          });
        });
        await vi.waitFor(() => {
          expect(receivedReplacement).toHaveLength(2);
        });
        expect(receivedReplacement[1].textContent).toBe('Tin tiếp theo sau lỗi');
        expect(receivedPrimary).toHaveLength(1);
      } finally {
        await pool.stopAll();
        await sessionManager.stop();
      }
    });

    it('skips onIncomingChatMessage for pre-existing historical rows on tab load and [role="main"] remount while still caching them and forwarding live commands', async () => {
      const profileDir = path.join(tempRoot, 'profile-initial-scan');
      const mediaCacheDir = path.join(tempRoot, 'media-initial-scan');
      const auxServer = http.createServer((req, res) => {
        if (req.url === '/history-group/888999') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html>
            <html>
              <body>
                <div role="main">
                  <div id="message-list">
                    <div id="hist-row-1" data-scope="messages_table" data-message-id="mid.$hist_cmd_1" role="row">
                      <h4>Nguyễn Văn X</h4>
                      <a href="https://www.facebook.com/nguyen.van.x">Nguyễn Văn X</a>
                      <div dir="auto" data-message-bubble="true">@Nick Phụ Bot /event --all now | Lệnh cũ lịch sử</div>
                    </div>
                  </div>
                </div>
              </body>
            </html>`);
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => auxServer.listen(0, '127.0.0.1', () => resolve()));
      const auxUrl = `http://127.0.0.1:${(auxServer.address() as AddressInfo).port}`;

      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 10);
      const sessionManager = new SessionManager(profileDir, db);

      const received: Array<{ threadId: string; textContent: string }> = [];
      const threadId = '888999';
      db.upsertGroups([
        {
          threadId,
          threadUrl: `${auxUrl}/history-group/${threadId}`,
          name: 'Nhóm Lịch Sử',
          avatarUrl: null
        }
      ]);
      db.setGroupMonitored(threadId, true);

      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer,
        onIncomingChatMessage: async (msg) => {
          received.push({ threadId: msg.threadId, textContent: msg.textContent });
          return true;
        }
      });

      try {
        await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        await pool.syncTabs();

        const groupPage = sessionManager
          .getContext()!
          .pages()
          .find((p) => p.url().includes(`/history-group/${threadId}`))!;
        expect(groupPage).toBeDefined();

        // Historical row MUST still be cached for anti-unsend, yet NEVER trigger command handler
        await vi.waitFor(() => {
          expect(db.getCachedMessage('mid.$hist_cmd_1')?.textContent).toBe(
            '@Nick Phụ Bot /event --all now | Lệnh cũ lịch sử'
          );
        });
        await new Promise((r) => setTimeout(r, 80));
        expect(received).toHaveLength(0);

        // Simulate React [role="main"] remount with historical row inside new root
        await groupPage.evaluate(() => {
          const oldMain = document.querySelector('[role="main"]')!;
          oldMain.remove();
          const newMain = document.createElement('div');
          newMain.setAttribute('role', 'main');
          newMain.innerHTML = `
            <div id="message-list">
              <div id="remount-row-1" data-scope="messages_table" data-message-id="mid.$remount_cmd_1" role="row">
                <h4>Nguyễn Văn X</h4>
                <a href="https://www.facebook.com/nguyen.van.x">Nguyễn Văn X</a>
                <div dir="auto" data-message-bubble="true">@Nick Phụ Bot /event --all now | Lệnh cũ sau remount</div>
              </div>
            </div>
          `;
          document.body.appendChild(newMain);
        });

        await vi.waitFor(() => {
          expect(db.getCachedMessage('mid.$remount_cmd_1')?.textContent).toBe(
            '@Nick Phụ Bot /event --all now | Lệnh cũ sau remount'
          );
        });
        await new Promise((r) => setTimeout(r, 80));
        expect(received).toHaveLength(0);

        // Live new command row inserted AFTER load/remount MUST trigger onIncomingChatMessage
        await groupPage.evaluate(() => {
          const list = document.getElementById('message-list')!;
          const row = document.createElement('div');
          row.id = 'live-row-1';
          row.setAttribute('data-scope', 'messages_table');
          row.setAttribute('data-message-id', 'mid.$live_cmd_1');
          row.setAttribute('role', 'row');
          row.innerHTML = `
            <h4>Nguyễn Văn X</h4>
            <a href="https://www.facebook.com/nguyen.van.x">Nguyễn Văn X</a>
            <div dir="auto" data-message-bubble="true">@Nick Phụ Bot /event 20:00 | Lệnh mới live</div>
          `;
          list.appendChild(row);
        });

        await vi.waitFor(() => {
          expect(received).toHaveLength(1);
        });
        expect(received[0]).toEqual({
          threadId,
          textContent: '@Nick Phụ Bot /event 20:00 | Lệnh mới live'
        });
      } finally {
        await pool.stopAll();
        await sessionManager.stop();
        await new Promise<void>((resolve) => auxServer.close(() => resolve()));
      }
    });

    it('runs onIncomingChatMessage on a separate commandQueue so slow broadcasts never block anti-unsend caching or resends in the same tab', async () => {
      const profileDir = path.join(tempRoot, 'profile-cmd-queue');
      const mediaCacheDir = path.join(tempRoot, 'media-cmd-queue');
      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 10);
      const sessionManager = new SessionManager(profileDir, db);

      let releaseBroadcast!: () => void;
      const slowBroadcastGate = new Promise<void>((resolve) => {
        releaseBroadcast = resolve;
      });
      let commandStarted = false;
      const commandsFinished: string[] = [];

      const threadId = '888999';
      db.upsertGroups([
        {
          threadId,
          threadUrl: `${baseUrl}/group/${threadId}`,
          name: 'Nhóm Command Queue',
          avatarUrl: null
        }
      ]);
      db.setGroupMonitored(threadId, true);

      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer,
        onIncomingChatMessage: async (msg) => {
          if (msg.textContent.includes('Broadcast chậm')) {
            commandStarted = true;
            await slowBroadcastGate;
          }
          commandsFinished.push(msg.textContent);
          return true;
        }
      });

      try {
        await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        await pool.syncTabs();

        const groupPage = sessionManager
          .getContext()!
          .pages()
          .find((p) => p.url().includes(`/group/${threadId}`))!;

        // 1. Trigger slow command (stays unresolved behind slowBroadcastGate)
        await groupPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'row-slow-cmd',
            senderName: 'Admin A',
            senderKey: 'https://www.facebook.com/admin.a',
            text: '@Nick Phụ Bot /event --all now | Broadcast chậm'
          });
        });

        await vi.waitFor(() => {
          expect(commandStarted).toBe(true);
        });

        // 2. While slowBroadcastGate is STILL unresolved, another peer message arrives & is unsent -> MUST cache & resend immediately!
        await groupPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'row-urgent-unsend',
            senderName: 'Trần C',
            senderKey: 'https://www.facebook.com/tran.c',
            text: 'Tin nhắn gấp cần giữ'
          });
        });

        await vi.waitFor(async () => {
          const id = await groupPage.locator('#row-urgent-unsend').getAttribute('data-au-id');
          expect(id).toBeTruthy();
          expect(db.getCachedMessage(id!)?.textContent).toBe('Tin nhắn gấp cần giữ');
        }, { timeout: 1500 });

        await groupPage.evaluate(() => {
          (window as unknown as { __unsendRow: (id: string, sender: string) => void }).__unsendRow(
            'row-urgent-unsend',
            'Trần C'
          );
        });

        await vi.waitFor(async () => {
          const subs = await groupPage.evaluate(
            () => (window as unknown as { __submissions: ComposerSubmission[] }).__submissions
          );
          expect(subs).toHaveLength(1);
          expect(subs[0].submittedText).toBe('[Trần C] vừa thu hồi: Tin nhắn gấp cần giữ');
        }, { timeout: 1500 });

        // Broadcast still hasn't resolved yet, proving eventQueue ran completely unblocked
        expect(commandsFinished).toEqual([]);
      } finally {
        releaseBroadcast();
        await pool.stopAll();
        await sessionManager.stop();
      }
    });

    it('never forwards incoming messages whose senderKey matches botSenderKey even when DOM isSelf is false', async () => {
      const profileDir = path.join(tempRoot, 'profile-bot-key-loop');
      const mediaCacheDir = path.join(tempRoot, 'media-bot-key-loop');
      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 10);
      const sessionManager = new SessionManager(profileDir, db);

      const received: Array<{ senderKey: string | null; textContent: string }> = [];
      const threadId = '888999';
      db.upsertGroups([
        {
          threadId,
          threadUrl: `${baseUrl}/group/${threadId}`,
          name: 'Nhóm Self Loop Guard',
          avatarUrl: null
        }
      ]);
      db.setGroupMonitored(threadId, true);

      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer,
        onIncomingChatMessage: async (msg) => {
          received.push({ senderKey: msg.senderKey, textContent: msg.textContent });
          return true;
        }
      });

      try {
        // /auth-home persists botSenderKey = 'https://www.facebook.com/nick.phu.bot'
        await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        expect(db.getSettings().botSenderKey).toBe('https://www.facebook.com/nick.phu.bot');
        await pool.syncTabs();

        const groupPage = sessionManager
          .getContext()!
          .pages()
          .find((p) => p.url().includes(`/group/${threadId}`))!;

        // 1. Inject bot row WITHOUT data-self="true" (so dom-probe emits isSelf: false), matching normalized botSenderKey
        await groupPage.evaluate(() => {
          const log = document.getElementById('message-list')!;
          const row = document.createElement('div');
          row.id = 'bot-noself-row';
          row.setAttribute('role', 'row');
          row.setAttribute('data-message-id', 'mid.$bot_noself_1');
          row.innerHTML = `
            <h4>Nick Phụ Bot</h4>
            <a href="https://m.facebook.com/nick.phu.bot?fref=nf">Nick Phụ Bot</a>
            <div dir="auto" data-message-bubble="true">@Nick Phụ Bot /event --all now | Tự lặp</div>
          `;
          log.appendChild(row);
        });

        await vi.waitFor(() => {
          const cached = db.getCachedMessage('mid.$bot_noself_1');
          expect(cached).not.toBeNull();
          expect(cached?.isSelf).toBe(false);
          expect(cached?.senderKey).toBe('https://m.facebook.com/nick.phu.bot?fref=nf');
        });
        await new Promise((r) => setTimeout(r, 80));
        expect(received).toHaveLength(0);

        // 2. Real peer with different senderKey still triggers onIncomingChatMessage
        await groupPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'peer-valid-row',
            senderName: 'Người Dùng Thật',
            senderKey: 'https://www.facebook.com/nguoi.dung.that',
            text: '@Nick Phụ Bot /event help'
          });
        });

        await vi.waitFor(() => {
          expect(received).toHaveLength(1);
        });
        expect(received[0].textContent).toBe('@Nick Phụ Bot /event help');
      } finally {
        await pool.stopAll();
        await sessionManager.stop();
      }
    });
  });

  describe('Facebook Messages (/messages/t/...) scanning, bot identity, and account switch', () => {
    it('scans /messages/t/ and /messages/e2ee/t/ threads from sidebar without clicking top-bar Facebook Groups, scrolls parent wrapper, and reports scan counts', async () => {
      let clickedFacebookGroupsBanner = false;
      const fbServer = http.createServer((req, res) => {
        const u = req.url ?? '/';
        if (u.startsWith('/groups/feed')) {
          clickedFacebookGroupsBanner = true;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><body><h1>Facebook Groups Feed</h1></body></html>');
          return;
        }
        if (u.startsWith('/messages/t/')) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html>
            <html>
              <body>
                <div role="banner">
                  <a href="https://www.facebook.com/" aria-label="Facebook">Facebook</a>
                  <a href="/groups/feed/" aria-label="Nhóm">Nhóm</a>
                </div>

                <!-- Left icon rail only has 1 active thread link -->
                <div role="navigation" aria-label="Thanh biểu tượng">
                  <a href="/messages/t/30498844719718191/"><span dir="auto">Đoạn chat</span></a>
                </div>

                <!-- Actual Facebook Messages sidebar where scrollable div WRAPS role="grid" -->
                <div id="fb-sidebar" style="width: 340px;">
                  <div id="filter-chips">
                    <div role="tab" id="chip-all" aria-selected="true">Tất cả</div>
                    <div role="tab" id="chip-groups" aria-selected="false">Nhóm</div>
                  </div>
                  <div id="sidebar-scroll-wrapper" style="height: 160px; overflow-y: auto;">
                    <div role="grid" aria-label="Đoạn chat" id="thread-grid" style="min-height: 460px;">
                      <a id="t-group-1" href="/messages/t/30498844719718191/" style="display:block;height:80px;">
                        <span dir="auto">Nguyễn Hoàng Hiệp, Ph X Dy</span>
                      </a>
                      <a id="t-dm-1" href="/messages/e2ee/t/2373066933501233/" style="display:block;height:80px;">
                        <span dir="auto">Nguyễn Bá Biên</span>
                      </a>
                      <a id="t-group-2" href="/messages/e2ee/t/888999000111/" style="display:block;height:280px;">
                        <span dir="auto">Nhóm Vận Hành E2EE</span>
                      </a>
                    </div>
                  </div>
                </div>

                <div role="main">
                  <a href="/messages/t/9999999999/">Link trong khung chat không được quét</a>
                </div>

                <script>
                  // Attach React Fiber threadType metadata (1 = ONE_TO_ONE, 2 = GROUP)
                  document.getElementById('t-group-1')['__reactFiber$1'] = {
                    memoizedProps: { thread: { threadType: 2 } },
                    return: null
                  };
                  document.getElementById('t-dm-1')['__reactFiber$2'] = {
                    memoizedProps: { thread: { threadType: 1 } },
                    return: null
                  };

                  // Virtualized bottom thread appears only after scrolling sidebar-scroll-wrapper
                  const scroller = document.getElementById('sidebar-scroll-wrapper');
                  const grid = document.getElementById('thread-grid');
                  let appendedBottom = false;
                  scroller.addEventListener('scroll', () => {
                    if (!appendedBottom && scroller.scrollTop > 20) {
                      appendedBottom = true;
                      const extra = document.createElement('a');
                      extra.href = '/messages/t/777666555444/';
                      extra.innerHTML = '<span dir="auto">Nhóm Cuộn Xuống Mới Thấy</span>';
                      extra['__reactFiber$4'] = {
                        memoizedProps: { thread: { threadType: [0, 16] } },
                        return: null
                      };
                      grid.appendChild(extra);
                    }
                  });

                  // Clicking in-sidebar "Nhóm" tab reveals an extra group-only thread
                  document.getElementById('chip-groups').addEventListener('click', () => {
                    grid.innerHTML = '';
                    const g1 = document.createElement('a');
                    g1.href = '/messages/e2ee/t/888999000111/';
                    g1.innerHTML = '<span dir="auto">Nhóm Vận Hành E2EE</span>';
                    const gOnly = document.createElement('a');
                    gOnly.href = '/messages/t/555444333222/';
                    gOnly.innerHTML = '<span dir="auto">Nhóm Chỉ Hiện Ở Tab Nhóm</span>';
                    grid.appendChild(g1);
                    grid.appendChild(gOnly);
                  });
                </script>
              </body>
            </html>`);
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) => fbServer.listen(0, '127.0.0.1', () => resolve()));
      const fbBaseUrl = `http://127.0.0.1:${(fbServer.address() as AddressInfo).port}`;

      const profileDir = path.join(tempRoot, 'profile-fb-messages');
      const sessionManager = new SessionManager(profileDir, db);
      const discovery = new GroupDiscoveryService(db);

      try {
        const started = await sessionManager.startHeadlessSession(`${fbBaseUrl}/messages/t/30498844719718191/`);
        expect(started).toBe(true);

        const groups = await discovery.scanGroups(
          sessionManager.getContext()!,
          `${fbBaseUrl}/messages/t/30498844719718191/`
        );

        expect(clickedFacebookGroupsBanner).toBe(false);
        expect(groups.find((g) => g.threadId === '9999999999')).toBeUndefined();

        expect(groups.find((g) => g.threadId === '30498844719718191')).toMatchObject({
          threadUrl: 'https://www.messenger.com/t/30498844719718191',
          name: 'Nguyễn Hoàng Hiệp, Ph X Dy',
          isGroup: true
        });
        expect(groups.find((g) => g.threadId === '2373066933501233')).toMatchObject({
          threadUrl: 'https://www.messenger.com/e2ee/t/2373066933501233',
          name: 'Nguyễn Bá Biên',
          isGroup: false
        });
        expect(groups.find((g) => g.threadId === '888999000111')).toMatchObject({
          threadUrl: 'https://www.messenger.com/e2ee/t/888999000111',
          name: 'Nhóm Vận Hành E2EE',
          isGroup: true
        });
        expect(groups.find((g) => g.threadId === '777666555444')).toMatchObject({
          threadUrl: 'https://www.messenger.com/t/777666555444',
          name: 'Nhóm Cuộn Xuống Mới Thấy',
          isGroup: true
        });
        expect(groups.find((g) => g.threadId === '555444333222')).toMatchObject({
          threadUrl: 'https://www.messenger.com/t/555444333222',
          name: 'Nhóm Chỉ Hiện Ở Tab Nhóm',
          isGroup: true
        });

        const summary = discovery.getLastScanSummary();
        expect(summary.discoveredCount).toBe(5);
        expect(summary.groupCount).toBe(4);
      } finally {
        await sessionManager.stop();
        await new Promise<void>((resolve) => fbServer.close(() => resolve()));
      }
    });

    it('rejects scanGroups when redirected to /login instead of silently returning stale groups', async () => {
      db.upsertGroups([
        {
          threadId: '111222',
          threadUrl: 'https://www.messenger.com/t/111222',
          name: 'Nhóm Cũ Trong DB',
          avatarUrl: null
        }
      ]);
      const profileDir = path.join(tempRoot, 'profile-scan-login');
      const sessionManager = new SessionManager(profileDir, db);
      const discovery = new GroupDiscoveryService(db);

      try {
        await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        await expect(
          discovery.scanGroups(sessionManager.getContext()!, `${baseUrl}/login`)
        ).rejects.toThrow(/đăng nhập|checkpoint/i);
      } finally {
        await sessionManager.stop();
      }
    });

    it('extracts real CurrentUserInitialData identity on Facebook Messages instead of Facebook logo and clears stale groups when switching accounts', async () => {
      const fbAuthServer = http.createServer((req, res) => {
        if ((req.url ?? '').startsWith('/messages')) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html>
            <html>
              <body>
                <div role="banner">
                  <a href="https://www.facebook.com/" aria-label="Facebook">Facebook</a>
                  <a href="https://www.facebook.com/groups/feed/" aria-label="Nhóm">Nhóm</a>
                </div>
                <div role="navigation">
                  <a href="/messages/t/30498844719718191/"><span dir="auto">Nhóm Mới</span></a>
                </div>
                <script>
                  window.__fb = ["CurrentUserInitialData", [], {"ACCOUNT_ID":"61596963762283","USER_ID":"61596963762283","NAME":"Bot Tài Khoản Mới","SHORT_NAME":"Bot Mới"}, 270];
                </script>
              </body>
            </html>`);
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) => fbAuthServer.listen(0, '127.0.0.1', () => resolve()));
      const fbAuthUrl = `http://127.0.0.1:${(fbAuthServer.address() as AddressInfo).port}`;

      // Seed previous account identity and groups
      db.updateSettings({
        botName: 'Tài Khoản Cũ',
        botSenderKey: '100092325038237'
      });
      db.upsertGroups([
        {
          threadId: '8525153767549355',
          threadUrl: 'https://www.messenger.com/t/8525153767549355',
          name: 'Nhóm Của Tài Khoản Cũ',
          avatarUrl: null
        }
      ]);

      const profileDir = path.join(tempRoot, 'profile-account-switch');
      const sessionManager = new SessionManager(profileDir, db);

      try {
        const started = await sessionManager.startHeadlessSession(`${fbAuthUrl}/messages/t/30498844719718191/`);
        expect(started).toBe(true);

        const settings = db.getSettings();
        expect(settings.botSenderKey).toBe('61596963762283');
        expect(settings.botName).toBe('Bot Tài Khoản Mới');
        expect(db.listGroups()).toEqual([]);
      } finally {
        await sessionManager.stop();
        await new Promise<void>((resolve) => fbAuthServer.close(() => resolve()));
      }
    });

    it('ignores bare /t/ nav link in inbox switcher and distinguishes "Nhóm chat:" groups from unlabeled 1-on-1 DMs', async () => {
      const liveLikeServer = http.createServer((req, res) => {
        if ((req.url ?? '') === '/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html>
            <html>
              <body>
                <div role="navigation" aria-label="Chuyển hộp thư">
                  <a href="/t/" aria-label="Đoạn chat · 1 tin nhắn chưa đọc">Đoạn chat · 1 tin nhắn chưa đọc</a>
                </div>
                <div role="navigation" aria-label="Danh sách cuộc trò chuyện">
                  <a href="/t/">Đoạn chat</a>
                  <div role="grid" aria-label="Đoạn chat">
                    <div role="row"><div role="gridcell">
                      <a href="/t/28751342651131375/" aria-label="Nhóm chat: Big News"><span dir="auto">Big News</span></a>
                    </div></div>
                    <div role="row"><div role="gridcell">
                      <a href="/t/1471714587914747/" aria-label="Nhóm chat: CL CL( Cầu lông Cổ Loa)"><span dir="auto">CL CL( Cầu lông Cổ Loa)</span></a>
                    </div></div>
                    <div role="row"><div role="gridcell">
                      <a href="/t/7969861063040783/" aria-label="Nhóm chat: I'm back ! I'm back !"><span dir="auto">I'm back ! I'm back !</span></a>
                    </div></div>
                    <div role="row"><div role="gridcell">
                      <a href="/e2ee/t/1200872785798002/"><span dir="auto">Nguyễn Hoàng Hiệp</span></a>
                    </div></div>
                  </div>
                </div>
              </body>
            </html>`);
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) => liveLikeServer.listen(0, '127.0.0.1', () => resolve()));
      const liveLikeUrl = `http://127.0.0.1:${(liveLikeServer.address() as AddressInfo).port}`;

      const profileDir = path.join(tempRoot, 'profile-live-like');
      const sessionManager = new SessionManager(profileDir, db);
      const discovery = new GroupDiscoveryService(db);

      try {
        await sessionManager.startHeadlessSession(`${liveLikeUrl}/`);
        const groups = await discovery.scanGroups(sessionManager.getContext()!, `${liveLikeUrl}/`);
        const summary = discovery.getLastScanSummary();

        expect(summary.discoveredCount).toBe(4);
        expect(summary.groupCount).toBe(3);

        expect(groups.find((g) => g.threadId === '28751342651131375')).toMatchObject({
          name: 'Big News',
          isGroup: true
        });
        expect(groups.find((g) => g.threadId === '1471714587914747')).toMatchObject({
          name: 'CL CL( Cầu lông Cổ Loa)',
          isGroup: true
        });
        expect(groups.find((g) => g.threadId === '7969861063040783')).toMatchObject({
          name: "I'm back ! I'm back !",
          isGroup: true
        });
        expect(groups.find((g) => g.threadId === '1200872785798002')).toMatchObject({
          name: 'Nguyễn Hoàng Hiệp',
          isGroup: false
        });
      } finally {
        await sessionManager.stop();
        await new Promise<void>((resolve) => liveLikeServer.close(() => resolve()));
      }
    });

    it('extracts inbox groups and DMs from Messenger SSR deleteThenInsertThread payload even when sidebar stays on loading glimmer', async () => {
      const ssrPayload = JSON.stringify([
        [
          1,
          [
            5,
            'deleteThenInsertThread',
            [19, '1796477444624'],
            [19, '1796475844190'],
            'Snippet',
            'Big News',
            'https://scontent.example.com/big-news.jpg',
            true,
            [19, '80'],
            [19, '28751342651131375'],
            [19, '0'],
            [19, '2'],
            'inbox'
          ]
        ],
        [
          1,
          [
            5,
            'deleteThenInsertThread',
            [19, '1796475169884'],
            [19, '1796475169884'],
            'Snippet 2',
            'CL CL( Cầu lông Cổ Loa)',
            'https://scontent.example.com/cl.jpg',
            true,
            [19, '80'],
            [19, '1471714587914747'],
            [19, '0'],
            [19, '2'],
            'inbox'
          ]
        ],
        [
          1,
          [
            5,
            'deleteThenInsertThread',
            [19, '1796475169000'],
            [19, '1796475169000'],
            'Pending spam',
            'Tin Nhắn Chờ',
            null,
            false,
            [19, '0'],
            [19, '999888777666'],
            [19, '0'],
            [19, '2'],
            'pending'
          ]
        ],
        [
          1,
          [
            5,
            'deleteThenInsertThread',
            [19, '1796475168000'],
            [19, '1796475168000'],
            'E2EE group',
            'Nhóm E2EE SSR',
            null,
            false,
            [19, '0'],
            [19, '444555666777'],
            [19, '0'],
            [19, '16'],
            'inbox'
          ]
        ],
        [
          1,
          [
            5,
            'deleteThenInsertThread',
            [19, '1796475167000'],
            [19, '1796475167000'],
            'DM',
            'Bạn 1-1',
            null,
            false,
            [19, '0'],
            [19, '1000111222333'],
            [19, '0'],
            [19, '1'],
            'inbox'
          ]
        ]
      ]);
      const wrappedScriptJson = JSON.stringify({
        require: [['ScheduledServerJS', 'handle', null, [{ payload: ssrPayload }]]]
      });

      const glimmerServer = http.createServer((req, res) => {
        if ((req.url ?? '') === '/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html>
            <html>
              <body>
                <div role="navigation" aria-label="Danh sách cuộc trò chuyện">
                  <div aria-label="Đang tải..." role="status" data-visualcompletion="loading-state"></div>
                </div>
                <script type="application/json">${wrappedScriptJson}</script>
              </body>
            </html>`);
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) => glimmerServer.listen(0, '127.0.0.1', () => resolve()));
      const glimmerUrl = `http://127.0.0.1:${(glimmerServer.address() as AddressInfo).port}`;

      const profileDir = path.join(tempRoot, 'profile-ssr-glimmer');
      const sessionManager = new SessionManager(profileDir, db);
      const discovery = new GroupDiscoveryService(db);

      try {
        await sessionManager.startHeadlessSession(`${glimmerUrl}/`);
        const page = await sessionManager.getContext()!.newPage();
        await page.goto(`${glimmerUrl}/`, { waitUntil: 'domcontentloaded' });
        const groups = await discovery.scanGroupsFromPage(page);
        await page.close();

        const summary = discovery.getLastScanSummary();
        expect(summary.discoveredCount).toBe(4);
        expect(summary.groupCount).toBe(3);

        expect(groups.find((g) => g.threadId === '999888777666')).toBeUndefined();
        expect(groups.find((g) => g.threadId === '28751342651131375')).toMatchObject({
          name: 'Big News',
          threadUrl: 'https://www.messenger.com/t/28751342651131375',
          avatarUrl: 'https://scontent.example.com/big-news.jpg',
          isGroup: true
        });
        expect(groups.find((g) => g.threadId === '1471714587914747')).toMatchObject({
          name: 'CL CL( Cầu lông Cổ Loa)',
          isGroup: true
        });
        expect(groups.find((g) => g.threadId === '444555666777')).toMatchObject({
          name: 'Nhóm E2EE SSR',
          threadUrl: 'https://www.messenger.com/e2ee/t/444555666777',
          isGroup: true
        });
        expect(groups.find((g) => g.threadId === '1000111222333')).toMatchObject({
          name: 'Bạn 1-1',
          isGroup: false
        });
      } finally {
        await sessionManager.stop();
        await new Promise<void>((resolve) => glimmerServer.close(() => resolve()));
      }
    });
  });

  describe('Phase 1 Optimizations: per-group antiUnsendEnabled, scroll cache, rolling tab recycle & headless viewport', () => {
    it('skips resending unsent messages when antiUnsendEnabled=false for a group while still caching messages and forwarding commands', async () => {
      const profileDir = path.join(tempRoot, 'profile-per-group-toggle');
      const mediaCacheDir = path.join(tempRoot, 'media-per-group-toggle');
      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 20);
      const logs: string[] = [];
      const logger = {
        info: (m: string) => logs.push(`INFO:${m}`),
        warn: (m: string) => logs.push(`WARN:${m}`),
        error: (m: string) => logs.push(`ERROR:${m}`)
      };
      const sessionManager = new SessionManager(profileDir, db, undefined, logger);

      db.upsertGroups([
        { threadId: 'g-off', threadUrl: `${baseUrl}/group/g-off`, name: 'Nhóm Tắt Chống Thu Hồi', avatarUrl: null },
        { threadId: 'g-on', threadUrl: `${baseUrl}/group/g-on`, name: 'Nhóm Bật Chống Thu Hồi', avatarUrl: null }
      ]);
      db.updateGroupSettings('g-off', { isMonitored: true, antiUnsendEnabled: false, botCommandsEnabled: true });
      db.updateGroupSettings('g-on', { isMonitored: true, antiUnsendEnabled: true, botCommandsEnabled: true });

      const forwardedCmds: Array<{ threadId: string; textContent: string }> = [];
      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer,
        logger,
        onIncomingChatMessage: async (msg) => {
          forwardedCmds.push({ threadId: msg.threadId, textContent: msg.textContent });
          return true;
        }
      });

      try {
        await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        const homePage = sessionManager.getContext()!.pages()[0];
        expect(homePage.viewportSize()).toEqual({ width: 900, height: 640 });
        expect(logs.some((l) => l.includes('Headless session active'))).toBe(true);

        await pool.syncTabs();

        const offPage = sessionManager.getContext()!.pages().find((p) => p.url().includes('/group/g-off'))!;
        const onPage = sessionManager.getContext()!.pages().find((p) => p.url().includes('/group/g-on'))!;

        // Inject message + unsend in group with antiUnsendEnabled=false
        await offPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'off-msg-1',
            senderName: 'Minh Anh',
            senderKey: 'https://www.facebook.com/minh.anh',
            text: '@bot /event help'
          });
        });

        await vi.waitFor(() => {
          expect(forwardedCmds.some((c) => c.threadId === 'g-off')).toBe(true);
        });

        await offPage.evaluate(() => {
          (window as unknown as { __unsendRow: (id: string, name: string) => void }).__unsendRow('off-msg-1', 'Minh Anh');
        });
        await new Promise((r) => setTimeout(r, 250));

        const offSubmissions = await offPage.evaluate(
          () => (window as unknown as { __submissions: ComposerSubmission[] }).__submissions
        );
        expect(offSubmissions).toHaveLength(0);
        expect(db.listUnsendLogs().filter((l) => l.threadId === 'g-off')).toHaveLength(0);

        // Inject message + unsend in group with antiUnsendEnabled=true -> MUST resend
        await onPage.evaluate(() => {
          (window as unknown as { __injectIncomingMessage: (o: unknown) => void }).__injectIncomingMessage({
            domId: 'on-msg-1',
            senderName: 'Trần Bình',
            senderKey: 'https://www.facebook.com/tran.binh',
            text: 'Tin mật cần chống thu hồi'
          });
        });
        await vi.waitFor(() => {
          expect(db.listRecentSenders().some((s) => s.senderName === 'Trần Bình')).toBe(true);
        });
        await onPage.evaluate(() => {
          (window as unknown as { __unsendRow: (id: string, name: string) => void }).__unsendRow('on-msg-1', 'Trần Bình');
        });
        await vi.waitFor(() => {
          expect(db.listUnsendLogs().some((l) => l.threadId === 'g-on' && l.actionTaken === 'RESENT')).toBe(true);
        }, { timeout: 4000 });
      } finally {
        await pool.stopAll();
        await sessionManager.stop();
      }
    });

    it('caches chat scroll container and performs safe rolling tab recycle when an idle tab exceeds tabRecycleMaxAgeMs', async () => {
      let groupLoadCount = 0;
      const recycleServer = http.createServer((req, res) => {
        if ((req.url ?? '').startsWith('/group/rec-1')) {
          groupLoadCount += 1;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><html><body>
            <div role="main" id="chat-main" style="height: 150px; overflow-y: auto;">
              <div style="height: 400px;">Spacer</div>
              <div id="message-list"></div>
            </div>
          </body></html>`);
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => recycleServer.listen(0, '127.0.0.1', () => resolve()));
      const recycleUrl = `http://127.0.0.1:${(recycleServer.address() as AddressInfo).port}`;

      const profileDir = path.join(tempRoot, 'profile-recycle');
      const mediaCacheDir = path.join(tempRoot, 'media-recycle');
      const actionLock = new TabActionLock();
      const harvester = new MediaHarvester(mediaCacheDir, actionLock);
      const composer = new ComposerAutomator(actionLock, 20);
      const infoLogs: string[] = [];
      const logger = {
        info: (m: string) => infoLogs.push(m),
        warn: () => {},
        error: () => {}
      };
      const sessionManager = new SessionManager(profileDir, db, undefined, logger);

      db.upsertGroups([
        { threadId: 'rec-1', threadUrl: `${recycleUrl}/group/rec-1`, name: 'Nhóm Recycle', avatarUrl: null }
      ]);
      db.setGroupMonitored('rec-1', true);

      const pool = new GroupWatcherPool({
        db,
        sessionManager,
        harvester,
        composer,
        logger,
        watchdogIntervalMs: 80,
        tabRecycleMaxAgeMs: 180,
        tabIdleBeforeRecycleMs: 60
      });

      try {
        await sessionManager.startHeadlessSession(`${baseUrl}/auth-home`);
        await pool.syncTabs();
        expect(groupLoadCount).toBe(1);

        const tabPage = sessionManager.getContext()!.pages().find((p) => p.url().includes('/group/rec-1'))!;
        const hasCachedScrollEl = await tabPage.evaluate(
          () => Boolean((window as unknown as { __auScrollEl?: Element }).__auScrollEl)
        );
        expect(hasCachedScrollEl).toBe(true);

        // Wait for rolling recycle to complete reloading the idle aged tab once
        await vi.waitFor(() => {
          expect(groupLoadCount).toBeGreaterThanOrEqual(2);
          expect(pool.getTabStatuses()['rec-1']).toBe('listening');
          expect(infoLogs.some((m) => /recycl/i.test(m))).toBe(true);
        }, { timeout: 3000 });
      } finally {
        await pool.stopAll();
        await sessionManager.stop();
        await new Promise<void>((resolve) => recycleServer.close(() => resolve()));
      }
    });
  });
});
