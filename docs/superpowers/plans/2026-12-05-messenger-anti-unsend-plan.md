# Messenger Anti-Unsend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a Windows Desktop and Windows VPS background application that logs into one secondary Facebook Messenger account via a persistent Chromium profile, monitors user-selected group chats, pre-caches text and media (≤ 25 MB), and automatically resends unsent messages into the originating group while respecting configurable ignore rules.

**Architecture:** A Node.js (TypeScript) core service manages a Playwright persistent Chromium context (`SessionManager` + `GroupWatcherPool`, one muted tab per monitored group), a `better-sqlite3` database with a disk-quota `CacheCleaner`, and an active `MediaHarvester` serialized with `ComposerAutomator` via `TabActionLock`. A local `Fastify` + WebSocket server hosts a static 4-screen React + Tailwind dashboard opened in a Windows App-Mode window with a System Tray controller (and survives Remote Desktop disconnects on Windows VPS).

**Tech Stack:** Node.js 20 LTS+, TypeScript 5, Playwright (`chromium`), `better-sqlite3`, Fastify 5, `@fastify/static`, `@fastify/websocket`, React 19, Vite 6, Tailwind CSS 4, Vitest + `jsdom`.

**Spec:** `D:\messenger-anti-unsend\docs\superpowers\specs\2026-12-05-messenger-anti-unsend-design.md`

## Global Constraints

- Target runtime & OS: Windows 10/11 Desktop and Windows Server / Windows VPS (via Remote Desktop), Node.js v20 LTS+, project root `D:\messenger-anti-unsend`.
- Single secondary Facebook account per instance stored in `D:\messenger-anti-unsend\data\browser-profile` (`locale: 'vi-VN'` with English fallback strings).
- Never use unofficial MQTT/FCA protocol libraries and never attempt to solve or bypass CAPTCHAs or Facebook security checkpoints automatically; on `/login` or `/checkpoint`, halt automation and set status to `AUTH_REQUIRED`.
- Messenger DOM selectors must rely on semantic attributes (`role="main"`, `role="row"`, `role="textbox"`, `aria-label`) rather than obfuscated atomic CSS classes.
- Per-file attachment download & resend limit: `25 MB` (`26,214,400` bytes); larger files set `hasOversizedMedia = true` without downloading.
- Default resend template: `"[{{sender}}] vừa thu hồi: {{content}}"` (media-only: `"[{{sender}}] vừa thu hồi:"`; oversized media appends `" (Có tệp đính kèm vượt quá giới hạn gửi lại 25MB của Messenger)"`).
- Per-thread resend spacing: minimum `1000ms` FIFO delay; every `localMsgId` may be resent at most once (`unsend_handled = 1`), and messages from the bot account itself are always ignored.
- Default cache eviction: `cacheTtlHours = 24`, `maxCacheSizeMb = 2048` (evict oldest cached messages until usage is ≤ 80% of `maxCacheSizeMb`), sweep interval `30` minutes, `unsend_logs` retained for `7` days; UI warns when monitored groups exceed `15`.

## Review Focus

1. **Spoofed user message containing unsend text:** A group member sends or edits a normal chat bubble whose text is literally `"Nguyễn Văn A đã thu hồi một tin nhắn"` — `dom-probe` must keep it as a normal text message and never emit an unsend event. (Pinned in Task 4)
2. **Unicode NFC/NFD & extra whitespace in Vietnamese display names:** An Ignore List rule saved as `"Nguyễn Văn A"` (`NFC`) must match DOM sender names rendered in `NFD` decomposed Unicode or with repeated whitespace (`"Nguyễn  Văn A"`). (Pinned in Task 3)
3. **Evicted or missing cached media file at resend time:** If one or more cached media files on disk were deleted before unsend occurs, `ComposerAutomator` must filter out missing paths instead of throwing `ENOENT`, still attaching remaining valid files and sending the text notice. (Pinned in Task 6)
4. **Messenger `/e2ee/t/<id>` vs `/t/<id>` URL variants & invalid links:** Manual group URLs with `/e2ee/t/<id>`, trailing slashes, or query parameters (`?notif_id=...`) must resolve to canonical `threadId` while preserving the `/e2ee/t/` path, and reject 1-on-1/non-Messenger URLs cleanly. (Pinned in Task 7)
5. **Remote VPS IP access without password on HTTP and WebSocket:** When `adminPassword` is set, loopback (`127.0.0.1` / `::1`) Desktop requests remain allowed while external IP requests without a valid token are rejected with `401` on both REST `/api/*` and WebSocket `/ws` upgrades. (Pinned in Task 8)

---

## File Structure

- `package.json`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`, `.gitignore` — Build, test, and dependency configs.
- `src/shared/types.ts` — Shared TypeScript interfaces for settings, groups, ignore rules, cached messages/attachments, logs, and WebSocket events.
- `src/storage/database.ts` — `better-sqlite3` schema initialization and typed CRUD methods for all 6 spec tables.
- `src/storage/cache-cleaner.ts` — Periodic and on-demand TTL + disk-quota eviction for `cached_messages`, `cached_attachments`, `./data/media-cache/`, and 7-day `unsend_logs`.
- `src/core/tab-action-lock.ts` — Per-thread FIFO async mutex shared by `MediaHarvester` and `ComposerAutomator`.
- `src/core/ignore-filter.ts` — Self-ignore check + Unicode-normalized global and per-group Ignore List matcher.
- `src/core/message-formatter.ts` — Formats resend text for text-only, text+media, media-only, oversized (>25 MB), and missing-file cases.
- `src/messenger/dom-probe.ts` — DOM row tagging (`data-au-id`), grouped-bubble sender inheritance, newline + `<img alt>` emoji extraction, and real unsend vs edit vs spoofed-text detection.
- `src/messenger/media-harvester.ts` — Active E2EE-compatible capture of inline images/stickers, muted video/audio blobs, and ≤25 MB file downloads under `TabActionLock`.
- `src/messenger/composer-automator.ts` — Per-thread FIFO `ResendQueue` (≥1000ms spacing), `setInputFiles` upload, and Lexical `Shift+Enter` multiline typing under `TabActionLock`.
- `src/messenger/session-manager.ts` — Playwright persistent Chromium launcher (headed Login Mode vs headless Monitoring Mode) and `/login` + `/checkpoint` health monitor.
- `src/messenger/group-discovery.ts` — Messenger conversation list group scanner and manual `/t/` / `/e2ee/t/` URL parser.
- `src/messenger/group-watcher-pool.ts` — Manages one muted Playwright `Page` per monitored group, 60s bottom-scroll & crash-reload watchdog, and end-to-end message -> cache -> unsend -> resend wiring.
- `src/server/auth-middleware.ts` — Loopback-aware `adminPassword` guard for Fastify routes and WebSocket connections.
- `src/server/app-server.ts` — Fastify REST endpoints, `/ws` real-time broadcaster, and static UI hosting.
- `src/ui/` (`index.html`, `main.tsx`, `api.ts`, `App.tsx`, `views/OverviewView.tsx`, `views/GroupsView.tsx`, `views/IgnoreListView.tsx`, `views/LogsSettingsView.tsx`) — 4-screen React + Tailwind control panel.
- `src/desktop/windows-shell.ts` — Edge/Chrome `--app` window launcher, Windows System Tray icon controller, and Windows `HKCU\...\Run` startup toggle.
- `src/index.ts`, `scripts/start-windows.bat` — Application bootstrapper and one-click Windows launcher.

---

### Task 1: Project Scaffolding, Shared Types & SQLite Repository

**Files:**
- Create: `D:\messenger-anti-unsend\package.json`
- Create: `D:\messenger-anti-unsend\tsconfig.json`
- Create: `D:\messenger-anti-unsend\vitest.config.ts`
- Create: `D:\messenger-anti-unsend\.gitignore`
- Create: `D:\messenger-anti-unsend\src\shared\types.ts`
- Create: `D:\messenger-anti-unsend\src\storage\database.ts`
- Test: `D:\messenger-anti-unsend\tests\storage\database.test.ts`

**Interfaces:**
- Consumes: none (foundational task).
- Produces:
  - `src/shared/types.ts`:
    ```ts
    export type MediaType = 'image' | 'video' | 'audio' | 'sticker' | 'file';
    export type IgnoreMatchType = 'sender_key' | 'display_name';
    export type UnsendAction = 'RESENT' | 'IGNORED' | 'FAILED';
    export type RuntimeStatus = 'STOPPED' | 'LOGIN_OPEN' | 'MONITORING' | 'PAUSED' | 'AUTH_REQUIRED';

    export interface AppSettings {
      listeningEnabled: boolean;
      resendTemplate: string;
      cacheTtlHours: number;
      maxCacheSizeMb: number;
      botName: string | null;
      botSenderKey: string | null;
      adminPassword: string;
      runOnStartup: boolean;
      port: number;
    }

    export interface GroupRecord {
      threadId: string;
      threadUrl: string;
      name: string;
      avatarUrl: string | null;
      isMonitored: boolean;
      updatedAt: number;
    }

    export interface IgnoredUserRule {
      id: number;
      scopeThreadId: string | null;
      matchType: IgnoreMatchType;
      matchValue: string;
      note: string;
      createdAt: number;
    }

    export interface CachedAttachment {
      id: number;
      localMsgId: string;
      mediaType: MediaType;
      filePath: string;
      fileSize: number;
      originalName: string;
    }

    export interface CachedMessage {
      localMsgId: string;
      threadId: string;
      senderName: string;
      senderKey: string | null;
      isSelf: boolean;
      textContent: string;
      hasOversizedMedia: boolean;
      unsendHandled: boolean;
      createdAt: number;
    }

    export interface UnsendLogEntry {
      id: number;
      threadId: string;
      groupName: string;
      senderName: string;
      textContent: string;
      mediaCount: number;
      actionTaken: UnsendAction;
      errorMessage: string | null;
      detectedAt: number;
    }

    export interface RecentSender {
      threadId: string;
      groupName: string;
      senderName: string;
      senderKey: string | null;
      lastSeenAt: number;
    }

    export type WsServerEvent =
      | { type: 'state_updated'; status: RuntimeStatus; tabStatuses: Record<string, 'listening' | 'loading' | 'error' | 'off'> }
      | { type: 'unsend_logged'; entry: UnsendLogEntry }
      | { type: 'groups_updated'; groups: GroupRecord[] };
    ```
  - `src/storage/database.ts`: `export class AppDatabase` (`constructor(dbPath: string)`, `getSettings(): AppSettings`, `updateSettings(patch: Partial<AppSettings>): AppSettings`, `upsertGroups(groups: Array<Pick<GroupRecord, 'threadId' | 'threadUrl' | 'name' | 'avatarUrl'>>): GroupRecord[]`, `setGroupMonitored(threadId: string, isMonitored: boolean): GroupRecord | null`, `listGroups(): GroupRecord[]`, `addIgnoredUser(rule: Omit<IgnoredUserRule, 'id' | 'createdAt'>): IgnoredUserRule`, `removeIgnoredUser(id: number): boolean`, `listIgnoredUsers(): IgnoredUserRule[]`, `saveCachedMessage(msg: CachedMessage, attachments: Array<Omit<CachedAttachment, 'id'>>): void`, `updateCachedMessageText(localMsgId: string, textContent: string): void`, `getCachedMessage(localMsgId: string): (CachedMessage & { attachments: CachedAttachment[] }) | null`, `markUnsendHandled(localMsgId: string): boolean`, `recordUnsendLog(entry: Omit<UnsendLogEntry, 'id' | 'detectedAt'>): UnsendLogEntry`, `listUnsendLogs(limit?: number): UnsendLogEntry[]`, `listRecentSenders(limit?: number): RecentSender[]`, `close(): void`).

- [ ] **Step 1: Initialize `D:\messenger-anti-unsend` package, TypeScript/Vitest configs, and write failing `database.test.ts`**

Create `package.json` (`type: "module"`, dependencies: `better-sqlite3`, `fastify`, `@fastify/static`, `@fastify/websocket`, `playwright`, `react`, `react-dom`; devDependencies: `typescript`, `vitest`, `jsdom`, `@types/better-sqlite3`, `@types/node`, `@types/react`, `@types/react-dom`, `vite`, `@vitejs/plugin-react`, `tailwindcss`, `@tailwindcss/vite`, `tsx`), install packages (`npm install`), and create `tests/storage/database.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AppDatabase } from '../../src/storage/database.js';

describe('AppDatabase', () => {
  let db: AppDatabase;
  beforeEach(() => { db = new AppDatabase(':memory:'); });
  afterEach(() => { db.close(); });

  it('provides spec default settings and persists partial updates', () => {
    const defaults = db.getSettings();
    expect(defaults.resendTemplate).toBe('[{{sender}}] vừa thu hồi: {{content}}');
    expect(defaults.cacheTtlHours).toBe(24);
    expect(defaults.maxCacheSizeMb).toBe(2048);
    const updated = db.updateSettings({ cacheTtlHours: 12, botName: 'Bot Phụ' });
    expect(updated.cacheTtlHours).toBe(12);
    expect(updated.botName).toBe('Bot Phụ');
  });

  it('preserves isMonitored when upserting refreshed group metadata', () => {
    db.upsertGroups([{ threadId: '1001', threadUrl: 'https://www.messenger.com/t/1001', name: 'Nhóm A', avatarUrl: null }]);
    db.setGroupMonitored('1001', true);
    db.upsertGroups([{ threadId: '1001', threadUrl: 'https://www.messenger.com/t/1001', name: 'Nhóm A Đổi Tên', avatarUrl: 'https://img/1.png' }]);
    const [group] = db.listGroups();
    expect(group.name).toBe('Nhóm A Đổi Tên');
    expect(group.isMonitored).toBe(true);
  });

  it('stores cached messages with attachments, exposes recent non-self senders, and atomically marks unsendHandled once', () => {
    db.upsertGroups([{ threadId: '1001', threadUrl: 'https://www.messenger.com/t/1001', name: 'Nhóm A', avatarUrl: null }]);
    db.saveCachedMessage(
      { localMsgId: 'm1', threadId: '1001', senderName: 'Nguyễn Văn A', senderKey: 'user.a', isSelf: false, textContent: 'Xin chào', hasOversizedMedia: false, unsendHandled: false, createdAt: Date.now() },
      [{ localMsgId: 'm1', mediaType: 'image', filePath: 'D:/tmp/1.jpg', fileSize: 1024, originalName: '1.jpg' }]
    );
    expect(db.getCachedMessage('m1')?.attachments).toHaveLength(1);
    expect(db.listRecentSenders()).toEqual([expect.objectContaining({ senderName: 'Nguyễn Văn A', groupName: 'Nhóm A' })]);
    expect(db.markUnsendHandled('m1')).toBe(true);
    expect(db.markUnsendHandled('m1')).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/storage/database.test.ts`
Expected: FAIL (`Cannot find module '../../src/storage/database.js'`)

- [ ] **Step 3: Implement `src/shared/types.ts` and `src/storage/database.ts`**

Enable SQLite WAL mode and `ON DELETE CASCADE` on `cached_attachments(local_msg_id)`. Create all 6 spec tables (`settings`, `groups`, `ignored_users`, `cached_messages`, `cached_attachments`, `unsend_logs`). Use `INSERT INTO groups ... ON CONFLICT(thread_id) DO UPDATE SET name=excluded.name, thread_url=excluded.thread_url, avatar_url=excluded.avatar_url, updated_at=excluded.updated_at` so `is_monitored` is preserved. Implement `markUnsendHandled` as `UPDATE cached_messages SET unsend_handled = 1 WHERE local_msg_id = ? AND unsend_handled = 0` returning `info.changes === 1`.

- [ ] **Step 4: Run test to verify it passes**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/storage/database.test.ts`
Expected: PASS (3 passed)

- [ ] **Step 5: Initialize Git repository and commit**

```powershell
Set-Location D:\messenger-anti-unsend
git init
git add .gitignore package.json package-lock.json tsconfig.json vitest.config.ts docs/ src/shared/types.ts src/storage/database.ts tests/storage/database.test.ts
git commit -m "feat: initialize project schema, shared types, and SQLite repository"
```

---

### Task 2: TTL & Disk-Quota Media Cache Cleaner

**Files:**
- Create: `D:\messenger-anti-unsend\src\storage\cache-cleaner.ts`
- Modify: `D:\messenger-anti-unsend\src\storage\database.ts`
- Test: `D:\messenger-anti-unsend\tests\storage\cache-cleaner.test.ts`

**Interfaces:**
- Consumes: `AppDatabase` (`src/storage/database.ts`).
- Produces:
  - Additional `AppDatabase` methods: `listExpiredMessageIds(cutoffMs: number): string[]`, `listCachedMessagesOldestFirst(): Array<{ localMsgId: string; totalBytes: number }>`, `deleteCachedMessages(localMsgIds: string[]): string[]` (returns deleted `filePath`s), `pruneUnsendLogsOlderThan(cutoffMs: number): number`.
  - `src/storage/cache-cleaner.ts`:
    ```ts
    export class CacheCleaner {
      constructor(db: AppDatabase, mediaCacheDir: string);
      runCleanupNow(nowMs?: number): Promise<{ deletedMessages: number; freedBytes: number; prunedLogs: number }>;
      getCacheStats(): Promise<{ totalBytes: number; messageCount: number }>;
      start(intervalMs?: number): void; // defaults to 30 * 60 * 1000
      stop(): void;
    }
    ```

- [ ] **Step 1: Write failing tests in `tests/storage/cache-cleaner.test.ts`**

```ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../../src/storage/database.js';
import { CacheCleaner } from '../../src/storage/cache-cleaner.js';

describe('CacheCleaner', () => {
  let tmpDir: string;
  let db: AppDatabase;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'au-cache-'));
    db = new AppDatabase(':memory:');
  });
  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('deletes messages and media files older than cacheTtlHours', async () => {
    db.updateSettings({ cacheTtlHours: 24, maxCacheSizeMb: 2048 });
    const oldFile = path.join(tmpDir, 't1', 'old', 'pic.jpg');
    fs.mkdirSync(path.dirname(oldFile), { recursive: true });
    fs.writeFileSync(oldFile, Buffer.alloc(4096));
    const now = 1_700_000_000_000;
    db.saveCachedMessage(
      { localMsgId: 'old', threadId: 't1', senderName: 'A', senderKey: null, isSelf: false, textContent: '', hasOversizedMedia: false, unsendHandled: false, createdAt: now - 25 * 3600_000 },
      [{ localMsgId: 'old', mediaType: 'image', filePath: oldFile, fileSize: 4096, originalName: 'pic.jpg' }]
    );

    const cleaner = new CacheCleaner(db, tmpDir);
    const res = await cleaner.runCleanupNow(now);
    expect(res.deletedMessages).toBe(1);
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(db.getCachedMessage('old')).toBeNull();
  });

  it('evicts oldest cached messages down to <= 80% of maxCacheSizeMb when over quota', async () => {
    db.updateSettings({ cacheTtlHours: 24, maxCacheSizeMb: 1 }); // 1 MB = 1,048,576 bytes; 80% = 838,860 bytes
    const now = 1_700_000_000_000;
    for (let i = 1; i <= 3; i++) {
      const f = path.join(tmpDir, `m${i}.bin`);
      fs.writeFileSync(f, Buffer.alloc(400_000)); // 3 * 400KB = 1.2MB > 1MB
      db.saveCachedMessage(
        { localMsgId: `m${i}`, threadId: 't1', senderName: 'A', senderKey: null, isSelf: false, textContent: '', hasOversizedMedia: false, unsendHandled: false, createdAt: now + i * 1000 },
        [{ localMsgId: `m${i}`, mediaType: 'file', filePath: f, fileSize: 400_000, originalName: `m${i}.bin` }]
      );
    }
    const cleaner = new CacheCleaner(db, tmpDir);
    await cleaner.runCleanupNow(now + 10_000);
    expect(db.getCachedMessage('m1')).toBeNull();
    expect(db.getCachedMessage('m2')).not.toBeNull();
    expect(db.getCachedMessage('m3')).not.toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/storage/cache-cleaner.test.ts`
Expected: FAIL (`Cannot find module '../../src/storage/cache-cleaner.js'`)

- [ ] **Step 3: Implement helper queries in `src/storage/database.ts` and `CacheCleaner` in `src/storage/cache-cleaner.ts`**

Evict expired rows (`created_at < nowMs - cacheTtlHours * 3600_000`), remove their files and empty parent message directories with `fs.promises.rm(..., { force: true })`, then check total cached attachment size against `maxCacheSizeMb * 1024 * 1024` and evict oldest messages until remaining bytes `<= Math.floor(maxBytes * 0.8)`. Also prune `unsend_logs` older than `7 * 24 * 3600_000`.

- [ ] **Step 4: Run test to verify it passes**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/storage/`
Expected: PASS

- [ ] **Step 5: Commit**

```powershell
Set-Location D:\messenger-anti-unsend
git add src/storage/database.ts src/storage/cache-cleaner.ts tests/storage/cache-cleaner.test.ts
git commit -m "feat: add TTL and 80%-watermark disk quota cache cleaner"
```

---

### Task 3: Per-Tab Action Lock, Ignore Filter & Message Formatter

**Files:**
- Create: `D:\messenger-anti-unsend\src\core\tab-action-lock.ts`
- Create: `D:\messenger-anti-unsend\src\core\ignore-filter.ts`
- Create: `D:\messenger-anti-unsend\src\core\message-formatter.ts`
- Test: `D:\messenger-anti-unsend\tests\core\tab-action-lock.test.ts`
- Test: `D:\messenger-anti-unsend\tests\core\ignore-filter.test.ts`
- Test: `D:\messenger-anti-unsend\tests\core\message-formatter.test.ts`

**Interfaces:**
- Consumes: `CachedMessage`, `IgnoredUserRule` (`src/shared/types.ts`).
- Produces:
  - `src/core/tab-action-lock.ts`: `export class TabActionLock { runExclusive<T>(threadId: string, fn: () => Promise<T>): Promise<T>; }`
  - `src/core/ignore-filter.ts`:
    ```ts
    export function normalizeDisplayName(name: string): string;
    export function normalizeSenderKey(raw: string): string;
    export function shouldIgnoreUnsend(input: {
      message: Pick<CachedMessage, 'threadId' | 'senderName' | 'senderKey' | 'isSelf'>;
      isSystemSelfUnsend: boolean;
      botSenderKey: string | null;
      botName: string | null;
      rules: IgnoredUserRule[];
    }): { ignore: boolean; reason?: 'self' | 'rule'; matchedRuleId?: number };
    ```
  - `src/core/message-formatter.ts`:
    ```ts
    export function formatResendText(input: {
      template: string;
      senderName: string;
      textContent: string;
      hasAttachments: boolean;
      hasOversizedMedia: boolean;
      missingAttachmentsCount?: number;
    }): string;
    ```

- [ ] **Step 1: Write failing tests in `tests/core/tab-action-lock.test.ts`, `ignore-filter.test.ts` (including Review Focus #2), and `message-formatter.test.ts`**

```ts
// tests/core/ignore-filter.test.ts
import { describe, it, expect } from 'vitest';
import { shouldIgnoreUnsend } from '../../src/core/ignore-filter.js';

describe('shouldIgnoreUnsend', () => {
  it('always ignores bot self messages and system self-unsend notices', () => {
    expect(shouldIgnoreUnsend({
      message: { threadId: 'g1', senderName: 'Bot Phụ', senderKey: 'bot.1', isSelf: true },
      isSystemSelfUnsend: false, botSenderKey: 'bot.1', botName: 'Bot Phụ', rules: []
    })).toEqual({ ignore: true, reason: 'self' });
  });

  it('matches NFD decomposed Vietnamese display names and extra spaces against NFC ignore rules (Review Focus #2)', () => {
    const nfcRuleName = 'Nguyễn Văn Ánh'.normalize('NFC');
    const nfdDomName = '  Nguyễn   Văn Ánh '.normalize('NFD');
    const res = shouldIgnoreUnsend({
      message: { threadId: 'g1', senderName: nfdDomName, senderKey: null, isSelf: false },
      isSystemSelfUnsend: false,
      botSenderKey: null,
      botName: null,
      rules: [{ id: 7, scopeThreadId: null, matchType: 'display_name', matchValue: nfcRuleName, note: '', createdAt: 1 }]
    });
    expect(res).toEqual({ ignore: true, reason: 'rule', matchedRuleId: 7 });
  });

  it('normalizes full Facebook profile URLs when matching sender_key scoped to a specific group', () => {
    const res = shouldIgnoreUnsend({
      message: { threadId: 'g2', senderName: 'Minh', senderKey: 'https://www.facebook.com/profile.php?id=1000998877&sk=about', isSelf: false },
      isSystemSelfUnsend: false,
      botSenderKey: null,
      botName: null,
      rules: [{ id: 3, scopeThreadId: 'g2', matchType: 'sender_key', matchValue: 'https://facebook.com/profile.php?id=1000998877', note: '', createdAt: 1 }]
    });
    expect(res.ignore).toBe(true);
  });
});
```

Also assert in `tab-action-lock.test.ts` that two overlapping tasks on `'g1'` execute strictly in FIFO order without interleaving while `'g2'` runs concurrently; and assert in `message-formatter.test.ts`:
- text-only: `"[Nguyễn A] vừa thu hồi: Xin chào"`
- media-only (`textContent: ""`, `hasAttachments: true`): `"[Nguyễn A] vừa thu hồi:"`
- oversized (`textContent: ""`, `hasOversizedMedia: true`): `"[Nguyễn A] vừa thu hồi: (Có tệp đính kèm vượt quá giới hạn gửi lại 25MB của Messenger)"`

- [ ] **Step 2: Run tests to verify they fail**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/core/`
Expected: FAIL (missing modules in `src/core/`)

- [ ] **Step 3: Implement `tab-action-lock.ts`, `ignore-filter.ts`, and `message-formatter.ts`**

- `TabActionLock`: chain promises per `threadId` in a `Map<string, Promise<unknown>>`, cleaning up the map key when the tail settles.
- `normalizeSenderKey`: parse URL if `http(s)://` (extract `id` query param for `profile.php`, otherwise first pathname segment excluding `/messages`/`/t`), then `.normalize('NFC').trim().toLowerCase()`.
- `formatResendText`: replace `{{sender}}` and `{{content}}`; when `textContent.trim()` is empty and `hasAttachments` is true, strip trailing whitespace after `:` so output is `"[Tên A] vừa thu hồi:"`; append oversized suffix or missing-file suffix (`"(Không tìm thấy X tệp đệm đã bị xóa)"`) when applicable.

- [ ] **Step 4: Run tests to verify they pass**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/core/`
Expected: PASS

- [ ] **Step 5: Commit**

```powershell
Set-Location D:\messenger-anti-unsend
git add src/core/ tests/core/
git commit -m "feat: add per-tab FIFO action lock, Unicode-safe ignore filter, and resend formatter"
```

---

### Task 4: Messenger DOM Probe (Sender Inheritance, Emoji Alt & Unsend vs Edit Detection)

**Files:**
- Create: `D:\messenger-anti-unsend\src\messenger\dom-probe.ts`
- Test: `D:\messenger-anti-unsend\tests\messenger\dom-probe.test.ts`

**Interfaces:**
- Consumes: `MediaType` (`src/shared/types.ts`).
- Produces:
  - `src/messenger/dom-probe.ts`:
    ```ts
    export interface DomMediaCandidate {
      mediaType: MediaType;
      src: string | null;
      altOrName: string;
      displayedSizeText: string | null;
    }

    export interface ObservedDomMessage {
      localMsgId: string;
      senderName: string;
      senderKey: string | null;
      isSelf: boolean;
      textContent: string;
      media: DomMediaCandidate[];
    }

    export interface ObservedDomUnsend {
      localMsgId: string;
      isSystemSelfUnsend: boolean;
    }

    export interface ObservedDomEdit {
      localMsgId: string;
      newTextContent: string;
    }

    export interface DomProbeCallbacks {
      onNewMessage(msg: ObservedDomMessage): void;
      onMessageEdited(edit: ObservedDomEdit): void;
      onMessageUnsent(unsend: ObservedDomUnsend): void;
    }

    export function attachDomProbe(
      mainRoot: HTMLElement,
      callbacks: DomProbeCallbacks
    ): { scanExisting(): void; disconnect(): void };
    ```

- [ ] **Step 1: Write failing `jsdom` tests in `tests/messenger/dom-probe.test.ts` (including Review Focus #1)**

Test 4 concrete DOM scenarios using `new JSDOM(...)`:
1. **Consecutive grouped bubbles + inline emoji `<img alt="😂">` + multiline `<br>`:** Row 1 has sender header `"Trần Bình"` + `<a href="https://www.facebook.com/tran.binh">`; Row 2 omits sender header -> Row 2 inherits `senderName: "Trần Bình"`, `senderKey: "https://www.facebook.com/tran.binh"`, and extracts `"Haha 😂\ndòng 2"`.
2. **Real system unsend mutation:** Row tagged `data-au-id` removes `[dir="auto"]` message content bubble and renders a system notice element matching `/đã thu hồi một tin nhắn|unsent a message/i` -> `onMessageUnsent` fires with exact `localMsgId` (`isSystemSelfUnsend: true` when matching `/^bạn đã thu hồi|^you unsent/i`).
3. **Edited message mutation:** Row updates `[dir="auto"]` text alongside `"Đã chỉnh sửa"` / `"Edited"` badge while keeping the message bubble -> `onMessageEdited` fires with `newTextContent` and `onMessageUnsent` does **not** fire.
4. **Spoofed user text message (Review Focus #1):** A user sends (or edits) a normal `[dir="auto"]` chat bubble whose text is `"Trần Bình đã thu hồi một tin nhắn"` -> `onNewMessage` (or `onMessageEdited`) records the literal text and `onMessageUnsent` **never** fires.

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/messenger/dom-probe.test.ts`
Expected: FAIL (`Cannot find module '../../src/messenger/dom-probe.js'`)

- [ ] **Step 3: Implement `src/messenger/dom-probe.ts`**

Keep `dom-probe.ts` free of Node-only imports so it runs identically inside `jsdom` tests and Playwright `page.evaluate`. Distinguish real Messenger unsend system tombstones (absence of standard user text/media bubble `[dir="auto"][data-scope]` / message presentation cell + presence of unsend notice text node outside user bubble) from user-authored `[dir="auto"]` text bubbles. Classify media candidates inside the message body: `<img>` larger than inline 32x32 emoji/avatar -> `'image'` or `'sticker'` (when `aria-label` contains `sticker`/`nhãn dán`), `<video>` -> `'video'`, `<audio>` or `[aria-label*="tin nhắn thoại" i],[aria-label*="voice" i]` -> `'audio'`, file attachment cards with size label (`KB`/`MB`) -> `'file'`.

- [ ] **Step 4: Run test to verify it passes**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/messenger/dom-probe.test.ts`
Expected: PASS (4 passed)

- [ ] **Step 5: Commit**

```powershell
Set-Location D:\messenger-anti-unsend
git add src/messenger/dom-probe.ts tests/messenger/dom-probe.test.ts
git commit -m "feat: add Messenger semantic DOM probe with unsend, edit, and spoof protection"
```

---

### Task 5: Active Media Harvester (Images, Muted Video/Voice Blobs & ≤25MB Downloads)

**Files:**
- Create: `D:\messenger-anti-unsend\src\messenger\media-harvester.ts`
- Create: `D:\messenger-anti-unsend\tests\messenger\media-harvester-and-composer.test.ts`

**Interfaces:**
- Consumes: `TabActionLock` (`src/core/tab-action-lock.ts`), `ObservedDomMessage` (`src/messenger/dom-probe.ts`), `CachedAttachment` (`src/shared/types.ts`).
- Produces:
  - `src/messenger/media-harvester.ts`:
    ```ts
    export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
    export function parseDisplayedByteSize(label: string | null): number | null;
    export class MediaHarvester {
      constructor(mediaCacheDir: string, actionLock: TabActionLock);
      installPageHooks(page: import('playwright').Page): Promise<void>;
      harvestForMessage(
        page: import('playwright').Page,
        threadId: string,
        msg: ObservedDomMessage
      ): Promise<{ attachments: Array<Omit<CachedAttachment, 'id'>>; hasOversizedMedia: boolean }>;
    }
    ```

- [ ] **Step 1: Write failing Playwright tests in `tests/messenger/media-harvester-and-composer.test.ts` (Part 1: MediaHarvester)**

Spin up a local Fastify/HTTP test fixture page in Playwright headless Chromium and verify:
1. `parseDisplayedByteSize('12.5 MB')` returns `13107200` and `parseDisplayedByteSize('30 MB')` exceeds `MAX_ATTACHMENT_BYTES`.
2. An inline `<img>` (`blob:` URL created in-page and HTTP image URL) inside `[data-au-id="m1"]` is fetched in page context and saved into `<mediaCacheDir>/<threadId>/m1/`.
3. A file card with `displayedSizeText: '30.2 MB'` sets `hasOversizedMedia: true` without clicking download; a `1.2 KB` downloadable link triggers `page.waitForEvent('download')` under `TabActionLock` and saves the file to disk.

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/messenger/media-harvester-and-composer.test.ts`
Expected: FAIL (`Cannot find module '../../src/messenger/media-harvester.js'`)

- [ ] **Step 3: Implement `src/messenger/media-harvester.ts`**

- `installPageHooks(page)`: force HTMLMediaElements muted via `addInitScript` (`HTMLMediaElement.prototype.play` forces `this.muted = true; this.volume = 0`) and keep a ring buffer of recent `URL.createObjectURL(blob)` objects mapped by object URL so decrypted E2EE media blobs can be read into base64/Uint8Array before Messenger revokes them.
- `harvestForMessage`: fetch `image`/`sticker`/`video`/`audio` `src` inside `page.evaluate` (aborting if `Content-Length` or byte stream > `MAX_ATTACHMENT_BYTES`); for `file` attachments (or unpopulated video/audio requiring click), acquire `actionLock.runExclusive(threadId, ...)` and capture via `page.waitForEvent('download', { timeout: 10_000 })`.

- [ ] **Step 4: Run test to verify it passes**

Run: `Set-Location D:\messenger-anti-unsend; npx playwright install chromium; npx vitest run tests/messenger/media-harvester-and-composer.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```powershell
Set-Location D:\messenger-anti-unsend
git add src/messenger/media-harvester.ts tests/messenger/media-harvester-and-composer.test.ts
git commit -m "feat: add E2EE-compatible active MediaHarvester with 25MB guard"
```

---

### Task 6: Per-Thread Resend Queue & Lexical Composer Automator

**Files:**
- Create: `D:\messenger-anti-unsend\src\messenger\composer-automator.ts`
- Modify: `D:\messenger-anti-unsend\tests\messenger\media-harvester-and-composer.test.ts`

**Interfaces:**
- Consumes: `TabActionLock` (`src/core/tab-action-lock.ts`), `formatResendText` (`src/core/message-formatter.ts`), `CachedAttachment` (`src/shared/types.ts`).
- Produces:
  - `src/messenger/composer-automator.ts`:
    ```ts
    export interface ResendJob {
      threadId: string;
      template: string;
      senderName: string;
      textContent: string;
      attachments: CachedAttachment[];
      hasOversizedMedia: boolean;
    }

    export class ComposerAutomator {
      constructor(actionLock: TabActionLock, minDelayMs?: number); // default 1000ms
      enqueueResend(
        page: import('playwright').Page,
        job: ResendJob
      ): Promise<{ sent: boolean; attachedCount: number; formattedText: string; error?: string }>;
    }
    ```

- [ ] **Step 1: Add failing ComposerAutomator tests to `tests/messenger/media-harvester-and-composer.test.ts` (including Review Focus #3)**

Using a mock Messenger composer page (`<input type="file" multiple>` + `<div role="textbox" contenteditable="true">` recording `keydown` and submitted payloads):
1. Multiline message `"Dòng 1\nDòng 2"` with 1 image attaches the file via `setInputFiles`, inserts `"Dòng 1"`, presses `Shift+Enter`, inserts `"Dòng 2"`, and presses `Enter` once at the end; two consecutive `enqueueResend` calls on the same `threadId` finish at least `minDelayMs` apart.
2. **Missing cached file resilience (Review Focus #3):** When `job.attachments` contains one valid file and one already-deleted path (`D:/nonexistent/gone.jpg`), `enqueueResend` filters to existing files, attaches the 1 valid file, appends missing-file notice via `formatResendText`, and returns `{ sent: true, attachedCount: 1 }` without throwing `ENOENT`.

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/messenger/media-harvester-and-composer.test.ts`
Expected: FAIL (`Cannot find module '../../src/messenger/composer-automator.js'`)

- [ ] **Step 3: Implement `src/messenger/composer-automator.ts`**

Maintain a per-thread promise queue with `lastSentAt` timestamp enforcing `minDelayMs` (`1000ms` default). Inside `actionLock.runExclusive(job.threadId, ...)`: filter `job.attachments` with `fs.existsSync(a.filePath)`, pass valid paths to `page.locator('input[type="file"]').first().setInputFiles(validPaths)` when non-empty, click `[role="textbox"][contenteditable="true"]`, split `formattedText` on `\n` calling `page.keyboard.insertText(line)` with `page.keyboard.press('Shift+Enter')` between lines, then `page.keyboard.press('Enter')`.

- [ ] **Step 4: Run test to verify it passes**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/messenger/media-harvester-and-composer.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```powershell
Set-Location D:\messenger-anti-unsend
git add src/messenger/composer-automator.ts tests/messenger/media-harvester-and-composer.test.ts
git commit -m "feat: add per-thread ResendQueue and Lexical ComposerAutomator"
```

---

### Task 7: Playwright Session Manager, Group Discovery & Group Watcher Pool

**Files:**
- Create: `D:\messenger-anti-unsend\src\messenger\session-manager.ts`
- Create: `D:\messenger-anti-unsend\src\messenger\group-discovery.ts`
- Create: `D:\messenger-anti-unsend\src\messenger\group-watcher-pool.ts`
- Test: `D:\messenger-anti-unsend\tests\messenger\session-and-pool.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `TabActionLock`, `shouldIgnoreUnsend`, `attachDomProbe`, `MediaHarvester`, `ComposerAutomator`, `RuntimeStatus`, `GroupRecord`.
- Produces:
  - `src/messenger/group-discovery.ts`:
    ```ts
    export function parseMessengerGroupUrl(rawUrl: string): { threadId: string; threadUrl: string } | null;
    export class GroupDiscoveryService {
      constructor(db: AppDatabase);
      scanGroupsFromPage(page: import('playwright').Page): Promise<GroupRecord[]>;
      addManualGroupUrl(rawUrl: string, customName?: string): GroupRecord;
    }
    ```
  - `src/messenger/session-manager.ts`:
    ```ts
    export class SessionManager {
      constructor(profileDir: string, db: AppDatabase, onStatusChange?: (status: RuntimeStatus) => void);
      getStatus(): RuntimeStatus;
      getContext(): import('playwright').BrowserContext | null;
      openLoginWindow(): Promise<void>;       // closes headless context first, opens headed Chromium at messenger.com
      startHeadlessSession(): Promise<boolean>; // launches headless persistent context (locale: 'vi-VN'); sets AUTH_REQUIRED if redirected to /login or /checkpoint
      pauseMonitoring(): void;
      resumeMonitoring(): void;
      stop(): Promise<void>;
    }
    ```
  - `src/messenger/group-watcher-pool.ts`:
    ```ts
    export type TabStatus = 'listening' | 'loading' | 'error' | 'off';
    export class GroupWatcherPool {
      constructor(deps: {
        db: AppDatabase;
        sessionManager: SessionManager;
        harvester: MediaHarvester;
        composer: ComposerAutomator;
        onEvent?: (event: import('../shared/types.js').WsServerEvent) => void;
      });
      syncTabs(): Promise<void>;
      getTabStatuses(): Record<string, TabStatus>;
      stopAll(): Promise<void>;
    }
    ```

- [ ] **Step 1: Write failing tests in `tests/messenger/session-and-pool.test.ts` (including Review Focus #4)**

Test:
1. **URL normalization & validation (Review Focus #4):** `parseMessengerGroupUrl('https://www.messenger.com/e2ee/t/7890123456/?notif_id=99')` returns `{ threadId: '7890123456', threadUrl: 'https://www.messenger.com/e2ee/t/7890123456' }`; `/t/12345/` returns `{ threadId: '12345', threadUrl: 'https://www.messenger.com/t/12345' }`; non-Messenger or root URLs (`https://example.com/t/123`, `https://www.messenger.com/login`) return `null`.
2. **Auth/Checkpoint detection:** Navigating a monitored context to a mock `/checkpoint/1501092823525282/` route immediately transitions `SessionManager.getStatus()` to `'AUTH_REQUIRED'` and stops watcher tabs without interacting with checkpoint forms.
3. **End-to-end local group tab flow:** On a simulated Messenger chat page served locally, `GroupWatcherPool` opens 1 tab for a monitored group, caches a new message + image, ignores an unsent message from an ignored user (`actionTaken: 'IGNORED'`), resends a non-ignored unsent message exactly once (`actionTaken: 'RESENT'`), and closes the tab when `setGroupMonitored(threadId, false)` + `syncTabs()` is called.

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/messenger/session-and-pool.test.ts`
Expected: FAIL (missing modules)

- [ ] **Step 3: Implement `group-discovery.ts`, `session-manager.ts`, and `group-watcher-pool.ts`**

- `SessionManager`: ensure only one `chromium.launchPersistentContext(profileDir, { headless, locale: 'vi-VN', args: ['--mute-audio', '--disable-blink-features=AutomationControlled'] })` is active at any time (await `context.close()` before switching headed <-> headless). When authenticated Messenger UI loads, extract the logged-in account's display name and profile key/URL and persist via `db.updateSettings({ botName, botSenderKey })`. Attach URL frame listeners checking `/\/login|\/checkpoint/i`.
- `GroupWatcherPool`: inject compiled/serialized `attachDomProbe` into each monitored group tab via `page.exposeFunction` + `page.evaluate`, wire `onNewMessage` -> `harvester.harvestForMessage` -> `db.saveCachedMessage`, `onMessageEdited` -> `db.updateCachedMessageText`, `onMessageUnsent` -> `shouldIgnoreUnsend` -> `db.markUnsendHandled` -> `composer.enqueueResend` -> `db.recordUnsendLog`, and run a `60_000ms` watchdog timer scrolling `[role="main"]` bottom container and reloading crashed pages.

- [ ] **Step 4: Run test to verify it passes**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/messenger/session-and-pool.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```powershell
Set-Location D:\messenger-anti-unsend
git add src/messenger/session-manager.ts src/messenger/group-discovery.ts src/messenger/group-watcher-pool.ts tests/messenger/session-and-pool.test.ts
git commit -m "feat: add SessionManager, GroupDiscoveryService, and GroupWatcherPool"
```

---

### Task 8: Fastify REST + WebSocket Server, Remote VPS Auth & 4-Screen React UI

**Files:**
- Create: `D:\messenger-anti-unsend\src\server\auth-middleware.ts`
- Create: `D:\messenger-anti-unsend\src\server\app-server.ts`
- Create: `D:\messenger-anti-unsend\vite.config.ts`
- Create: `D:\messenger-anti-unsend\src\ui\index.html`
- Create: `D:\messenger-anti-unsend\src\ui\main.tsx`
- Create: `D:\messenger-anti-unsend\src\ui\api.ts`
- Create: `D:\messenger-anti-unsend\src\ui\App.tsx`
- Create: `D:\messenger-anti-unsend\src\ui\views\OverviewView.tsx`
- Create: `D:\messenger-anti-unsend\src\ui\views\GroupsView.tsx`
- Create: `D:\messenger-anti-unsend\src\ui\views\IgnoreListView.tsx`
- Create: `D:\messenger-anti-unsend\src\ui\views\LogsSettingsView.tsx`
- Test: `D:\messenger-anti-unsend\tests\server\app-server.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `CacheCleaner`, `SessionManager`, `GroupDiscoveryService`, `GroupWatcherPool`.
- Produces:
  - `src/server/auth-middleware.ts`: `export function isAuthorizedRequest(params: { remoteAddress: string; authHeader?: string; queryToken?: string; adminPassword: string }): boolean`
  - `src/server/app-server.ts`: `export async function createAppServer(deps: AppServerDeps & { onRunOnStartupChange?: (enabled: boolean) => Promise<void> }): Promise<{ fastify: FastifyInstance; listen(port: number, host?: string): Promise<string>; broadcastState(): Promise<void>; close(): Promise<void> }>`
  - REST endpoints:
    - `POST /api/auth/verify`
    - `GET /api/overview`, `POST /api/session/login-window`, `POST /api/session/start-headless`, `POST /api/session/toggle-pause`, `POST /api/cache/clear`
    - `GET /api/groups`, `POST /api/groups/scan`, `POST /api/groups/manual`, `PATCH /api/groups/:threadId`
    - `GET /api/ignore-list`, `POST /api/ignore-list`, `DELETE /api/ignore-list/:id`, `GET /api/recent-senders`
    - `GET /api/logs`, `GET /api/settings`, `PUT /api/settings`
    - `GET /ws` (WebSocket real-time state & log push)

- [ ] **Step 1: Write failing API & WebSocket security tests in `tests/server/app-server.test.ts` (including Review Focus #5)**

Test:
1. **Remote VPS Auth Guard (Review Focus #5):** When `adminPassword` is `'secret123'`, `isAuthorizedRequest` allows `127.0.0.1` and `::1` without a token, rejects `203.0.113.10` without/wrong token (`401` on `GET /api/overview` and `401` on `/ws` upgrade), and allows `203.0.113.10` with `Authorization: Bearer secret123` or `?token=secret123`.
2. Toggling `PATCH /api/groups/:threadId` (`{ isMonitored: true }`), adding/removing `/api/ignore-list` rules, and updating `/api/settings` persist in `AppDatabase` and trigger `syncTabs()`.

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/server/app-server.test.ts`
Expected: FAIL (missing server modules)

- [ ] **Step 3: Implement `auth-middleware.ts`, `app-server.ts`, and the 4-screen React + Tailwind UI (`src/ui/*`)**

Build the 4 Vietnamese UI tabs matching Section 7 of the spec:
1. **Tổng quan & Kết nối (`OverviewView.tsx`):** Status badge (`MONITORING` green, `AUTH_REQUIRED` red alert banner), *"Mở trình duyệt đăng nhập"*, *"Lưu & Chuyển sang chạy ngầm"*, *"Tạm dừng / Tiếp tục"*, live RAM (`process.memoryUsage().rss`), active group count, cache usage + *"Dọn Cache ngay"*.
2. **Quản lý Nhóm chat (`GroupsView.tsx`):** Search box, *"Quét lại danh sách nhóm"*, manual URL add input, monitoring checkboxes + per-tab status pill, and a yellow warning banner whenever `monitoredCount > 15`.
3. **Danh sách Bỏ qua (`IgnoreListView.tsx`):** Scope selector (*Tất cả các nhóm* / specific group), match type (`display_name` / `sender_key`), 1-click *"Thêm vào danh sách bỏ qua"* table populated from `/api/recent-senders`.
4. **Nhật ký & Cài đặt (`LogsSettingsView.tsx`):** Real-time `unsend_logs` table + form for `resendTemplate`, `cacheTtlHours`, `maxCacheSizeMb`, `runOnStartup`, and `adminPassword`.

- [ ] **Step 4: Run server tests and verify Vite production UI build succeeds**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/server/app-server.test.ts; npm run build:ui`
Expected: PASS and `dist/ui/index.html` generated cleanly

- [ ] **Step 5: Commit**

```powershell
Set-Location D:\messenger-anti-unsend
git add vite.config.ts package.json src/server/ src/ui/ tests/server/app-server.test.ts
git commit -m "feat: add Fastify REST/WS server, VPS auth guard, and 4-tab React dashboard"
```

---

### Task 9: Windows Desktop Window, System Tray Shell & Application Entrypoint

**Files:**
- Create: `D:\messenger-anti-unsend\src\desktop\windows-shell.ts`
- Create: `D:\messenger-anti-unsend\src\index.ts`
- Create: `D:\messenger-anti-unsend\scripts\start-windows.bat`
- Test: `D:\messenger-anti-unsend\tests\desktop\windows-shell.test.ts`

**Interfaces:**
- Consumes: `createAppServer`, `AppDatabase`, `CacheCleaner`, `SessionManager`, `GroupDiscoveryService`, `GroupWatcherPool`.
- Produces:
  - `src/desktop/windows-shell.ts`:
    ```ts
    export function findAppBrowserExecutable(candidates?: string[]): string | null;
    export function buildStartupRegistryArgs(enable: boolean, launcherPath: string): string[];
    export class WindowsShell {
      openDashboardWindow(url: string): void;
      startSystemTray(callbacks: {
        onOpenDashboard(): void;
        onTogglePause(): void;
        onQuit(): void;
      }): { stop(): void };
      setRunOnWindowsStartup(enable: boolean, launcherPath: string): Promise<void>;
    }
    ```
  - `src/index.ts`: CLI bootstrapper (`npm start` opens Desktop App Window + System Tray + auto-resumes headless session if profile exists; `npm start -- --headless-only` runs background service without popping window, binding `0.0.0.0` when `adminPassword` is configured).

- [ ] **Step 1: Write failing tests in `tests/desktop/windows-shell.test.ts`**

Test:
1. `findAppBrowserExecutable` resolves the first existing path among standard Windows Edge/Chrome paths (`msedge.exe`, `chrome.exe`) and returns `null` when none exist (falling back to `cmd /c start`).
2. `buildStartupRegistryArgs(true, 'D:\\messenger-anti-unsend\\scripts\\start-windows.bat')` builds exact `reg.exe` arguments for `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value `MessengerAntiUnsend` (`add ... /f` when `true`, `delete ... /f` when `false`).

- [ ] **Step 2: Run test to verify it fails**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/desktop/windows-shell.test.ts`
Expected: FAIL (`Cannot find module '../../src/desktop/windows-shell.js'`)

- [ ] **Step 3: Implement `src/desktop/windows-shell.ts`, `src/index.ts`, and `scripts/start-windows.bat`**

- `WindowsShell.startSystemTray`: spawn a lightweight background `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden` script loading `System.Windows.Forms.NotifyIcon` with context menu items (*"Mở bảng điều khiển"*, *"Tạm dừng / Tiếp tục"*, *"Thoát hẳn Messenger Anti-Unsend"*), communicating clicks over `stdout` lines so closing the `--app` window leaves the System Tray & background engine running continuously on Windows Desktop and Windows VPS.
- `src/index.ts`: wire `AppDatabase`, `CacheCleaner.start()`, `TabActionLock`, `MediaHarvester`, `ComposerAutomator`, `SessionManager`, `GroupDiscoveryService`, `GroupWatcherPool`, `createAppServer`, and `WindowsShell`, handling `SIGINT`/`SIGTERM`/Tray Quit gracefully.
- `scripts/start-windows.bat`: one-click launcher starting the built app from `D:\messenger-anti-unsend`.

- [ ] **Step 4: Run full test suite and full TypeScript + UI build**

Run: `Set-Location D:\messenger-anti-unsend; npm run build; npx vitest run`
Expected: `npm run build` exits 0 and all test suites PASS

- [ ] **Step 5: Commit**

```powershell
Set-Location D:\messenger-anti-unsend
git add src/desktop/windows-shell.ts src/index.ts scripts/start-windows.bat package.json tests/desktop/windows-shell.test.ts
git commit -m "feat: add Windows App-Mode shell, System Tray controller, and main entrypoint"
```
