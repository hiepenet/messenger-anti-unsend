# Messenger MQTT + Turso SQLite Cloud + Render Free Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Migrate `messenger-anti-unsend` completely from Playwright Chromium + `better-sqlite3` to `ws3-fca` Messenger MQTT + `@libsql/client` Turso SQLite Cloud with automatic anti-overflow pruning and turnkey Render Free (`512 MB` RAM) deployment.

**Architecture:** Replace local synchronous SQLite with a unified async `@libsql/client` `AppDatabase` backed by in-memory caches for hot reads (`settings`, `groups`, `ignored_users`, `nextEventWakeAtMs`) and direct SQL anti-overflow pruning on Turso. Replace Playwright DOM automation with an abstract `MessengerTransport` implemented by `Ws3FcaTransport`, paired with `MqttSessionManager` (Cookie-Editor & C3C FbState `appState` auth + auto-reconnect) and `MqttBotEngine` (streaming `<= 10 MB` transient media cache + Turso `BLOB` persistence for scheduled event attachments).

**Tech Stack:** Node.js 22+ ESM, TypeScript 5.7 strict, `ws3-fca@^3.5.2`, `@libsql/client@^0.18.0`, Fastify 5 + `@fastify/websocket`, React 19 + Tailwind CSS v4, Vitest 3.

**Spec:** `docs/superpowers/specs/2026-12-06-mqtt-turso-render-design.md`

## Global Constraints
- Remove `playwright`, `gifenc`, `better-sqlite3`, and `@types/better-sqlite3` from `package.json`; zero imports of `playwright` or `better-sqlite3` may remain in `src/` or `tests/`.
- Support `libsql://...` / `https://...` (Turso Cloud), `file:...` (local SQLite), and `:memory:` (tests) via `@libsql/client`.
- Automatic Turso anti-overflow ceilings: `cached_messages <= 3000` rows (default TTL `24h`), `unsend_logs <= 1000` rows (`7d`), `event_deliveries <= 2000` rows (`30d`), `event_attachment_blobs` cleaned for completed/failed `once` events older than `7d`, transient `/tmp` media `<= 10 MB/file` and `80 MB` default total cap (`maxCacheSizeMb`).
- Event attachment uploads capped at max `3` files per event, `<= 2 MB` per file, `<= 4 MB` total per event.
- `GET /health` must be unauthenticated and perform zero SQL queries.
- Never return raw `fbAppStateJson` or `adminPassword` in any REST or WebSocket payload.
- Never touch `D:\messenger-anti-unsend\data\` during automated tests.

## Review Focus
1. **Cookie-Editor vs C3C FbState + Base64 Env Input:** `normalizeAppStateInput()` must accept raw JSON arrays using `{ name, value }` (Cookie-Editor), `{ key, value }` (C3C FbState), `{ cookies: [...] }` wrapper objects, and base64-encoded JSON strings, while rejecting payloads missing `c_user` or `xs`.
2. **Secret Leakage Prevention:** `GET /api/overview` and `GET /api/settings` must never serialize `fbAppStateJson` or `adminPassword` — only `hasAppState: boolean` and `hasAdminPassword: boolean`.
3. **Zero-Query Idle Scheduler:** `EventSchedulerService.runTickNow()` must skip calling `db.listDueScheduledEvents()` when `now < db.getNextEventWakeAtMs()` so 5-second ticks consume zero Turso row reads while idle, and recompute `nextEventWakeAtMs` immediately on create/update/toggle/delete.
4. **Auth Error vs Transient Disconnect:** `MqttSessionManager` must enter `'AUTH_REQUIRED'` and halt reconnect loops on authentication/checkpoint errors (`Not logged in`, `checkpoint`, `1357001`, `1357004`), while reconnecting with exponential backoff (`5s -> 15s -> 30s -> 60s`) on network errors.
5. **Ephemeral `/tmp` Restart Recovery for Event Attachments:** When Render wipes `/tmp` and a scheduled/recurring event fires, `MqttBotEngine.sendMessageToGroup` (or `EventSchedulerService`) must re-materialize missing attachment files from `event_attachment_blobs` in Turso before sending.

---

### Task 1: Swap Dependencies & Implement Unified Async `@libsql/client` `AppDatabase` + Anti-Overflow `CacheCleaner`

**Files:**
- Modify: `package.json`
- Modify: `src/shared/types.ts`
- Modify: `src/storage/database.ts`
- Modify: `src/storage/cache-cleaner.ts`
- Delete: `src/messenger/composer-automator.ts`, `src/messenger/dom-probe.ts`, `src/messenger/group-watcher-pool.ts`, `src/messenger/in-page-media-hooks.ts`, `src/messenger/media-harvester.ts`, `src/messenger/webp-transcoder.ts`, `src/types/gifenc.d.ts`
- Delete: `tests/messenger/composer-automator.test.ts`, `tests/messenger/dom-probe.test.ts`, `tests/messenger/media-harvester.test.ts`, `tests/messenger/webp-transcoder.test.ts`, `tests/messenger/session-and-pool.test.ts`
- Test: `tests/storage/database.test.ts`, `tests/storage/cache-cleaner.test.ts`

**Interfaces:**
- Produces in `src/shared/types.ts`:
  - `export type StorageMode = 'turso' | 'local';`
  - `export interface DbRowCounts { cachedMessages: number; unsendLogs: number; eventDeliveries: number; }`
  - Default `AppSettings.maxCacheSizeMb = 80`.
- Produces in `src/storage/database.ts` (`AppDatabase`):
  - `static async open(target: string | { url: string; authToken?: string }): Promise<AppDatabase>` (accepts `':memory:'`, filesystem path -> converted to `file:...`, `file:...`, or `libsql://...` / `https://...`)
  - Synchronous RAM-cached getters: `getStorageMode(): StorageMode`, `getSettings(): AppSettings`, `getFbAppStateJson(): string`, `listGroups(): GroupRecord[]`, `getGroup(threadId: string): GroupRecord | null`, `listIgnoredUsers(): IgnoredUserRule[]`, `getNextEventWakeAtMs(): number | null`
  - Async mutations & queries: `updateSettings(patch)`, `setFbAppStateJson(raw: string)`, `upsertGroups(groups)`, `setGroupMonitored(threadId, isMonitored)`, `updateGroupSettings(threadId, patch)`, `clearGroups()`, `deleteUnmonitoredGroups()`, `addIgnoredUser(rule)`, `setIgnoredUserResolvedKey(id, key)`, `removeIgnoredUser(id)`, `saveCachedMessage(msg, attachments)`, `addCachedAttachments(localMsgId, attachments, hasOversizedMedia)`, `updateCachedMessageText(localMsgId, text)`, `getCachedMessage(localMsgId)`, `getBestSenderNameForKey(threadId, senderKey)`, `markUnsendHandled(localMsgId)`, `listRecentSenders(limit?)`, `listExpiredMessageIds(cutoffMs)`, `listCachedMessagesOldestFirst()`, `getCacheAggregateStats()`, `deleteCachedMessages(ids)`, `pruneExcessCachedMessages(maxRows: number): Promise<string[]>` (returns deleted attachment `file_path`s), `recordUnsendLog(entry)`, `listUnsendLogs(limit?)`, `pruneUnsendLogs(cutoffMs: number, maxRows: number): Promise<number>`, `createScheduledEvent(input)`, `getScheduledEvent(id)`, `listScheduledEvents()`, `listDueScheduledEvents(nowMs)`, `listActiveScheduledEventsForThread(threadId, limit?)`, `updateScheduledEvent(id, patch)`, `deleteScheduledEvent(id)`, `hasEventDelivery(eventId, key, threadId)`, `recordEventDelivery(entry)`, `listEventDeliveries(limit?)`, `pruneEventDeliveries(cutoffMs: number, maxRows: number): Promise<number>`, `saveEventAttachmentBlobs(eventId: number, blobs: Array<{ fileName: string; data: Buffer }>): Promise<void>`, `getEventAttachmentBlobs(eventId: number): Promise<Array<{ fileName: string; data: Buffer }>>`, `pruneCompletedOnceEventBlobs(cutoffMs: number): Promise<number>`, `getTableRowCounts(): Promise<DbRowCounts>`, `close(): void`
- Produces in `src/storage/cache-cleaner.ts` (`CacheCleaner`):
  - Constants: `MAX_CACHED_MESSAGES_ROWS = 3000`, `MAX_UNSEND_LOGS_ROWS = 1000`, `MAX_EVENT_DELIVERIES_ROWS = 2000`, `DEFAULT_CLEANUP_INTERVAL_MS = 15 * 60 * 1000`, `OPPORTUNISTIC_INSERT_THRESHOLD = 200`
  - `notifyMessageCached(): void` (triggers debounced background cleanup when inserts since last run >= 200)
  - `runCleanupNow(nowMs?: number): Promise<{ deletedMessages: number; freedBytes: number; prunedLogs: number; prunedEventDeliveries: number; prunedEventBlobs: number }>`

- [ ] **Step 1: Update `package.json`, install `@libsql/client` + `ws3-fca`, and remove obsolete Playwright files**
  - Update `package.json` dependencies: remove `playwright`, `gifenc`, `better-sqlite3`, and `@types/better-sqlite3`; add `"@libsql/client": "^0.18.0"` and `"ws3-fca": "^3.5.2"`.
  - Delete obsolete Playwright source & test files listed above; run `npm install`.

- [ ] **Step 2: Write failing async libSQL & anti-overflow tests in `tests/storage/database.test.ts` and `tests/storage/cache-cleaner.test.ts`**
  - Update existing storage tests to `await AppDatabase.open(':memory:')` and `await` async DB calls.
  - Add tests asserting:
    1. `getStorageMode()` returns `'local'` for `:memory:` / `file:` and `'turso'` for `libsql://` URLs.
    2. `setFbAppStateJson()` persists to `settings` without appearing in `getSettings()`.
    3. `getNextEventWakeAtMs()` reflects the earliest `nextRunAt` or `nextRunAt - remindBeforeMinutes * 60_000` across enabled events and updates on CRUD.
    4. `saveEventAttachmentBlobs()` / `getEventAttachmentBlobs()` round-trips binary `Buffer`s and `ON DELETE CASCADE` removes them when the event is deleted.
    5. `CacheCleaner` enforces hard row ceilings (`3000` cached messages, `1000` unsend logs, `2000` event deliveries — testable via configurable constructor options `{ maxCachedMessagesRows, maxUnsendLogsRows, maxEventDeliveriesRows }`) and prunes `event_attachment_blobs` of `once` events completed > 7 days ago while keeping recurring event blobs!

- [ ] **Step 3: Run storage tests to verify RED**
  - Run: `npx vitest run tests/storage/database.test.ts tests/storage/cache-cleaner.test.ts`
  - Expected: FAIL (`AppDatabase.open is not a function`).

- [ ] **Step 4: Implement `src/shared/types.ts`, `src/storage/database.ts`, and `src/storage/cache-cleaner.ts`**
  - Convert local file paths in `AppDatabase.open` via `pathToFileURL(path.resolve(target)).href` when `target !== ':memory:'` and lacks a URI scheme (`file:`, `libsql:`, `https:`, `http:`).
  - Maintain RAM caches for `settings`, `fbAppStateJson`, `groups`, `ignoredUsers`, and `nextEventWakeAtMs` synchronized on every write.

- [ ] **Step 5: Run storage tests to verify GREEN and commit**
  - Run: `npx vitest run tests/storage/database.test.ts tests/storage/cache-cleaner.test.ts`
  - Expected: PASS (0 failures).
  - Commit: `feat(storage): migrate AppDatabase to @libsql/client with RAM cache and Turso anti-overflow pruning`

---

### Task 2: Upgrade `EventSchedulerService` for Async DB, Zero-Query Idle Ticks & Blob Re-Materialization

**Files:**
- Modify: `src/core/event-scheduler.ts`
- Modify: `tests/core/event-scheduler.test.ts`
- Test: `tests/core/event-scheduler.test.ts`, `tests/bot/command-router.test.ts`

**Interfaces:**
- Consumes: `AppDatabase` from Task 1 (`getNextEventWakeAtMs()`, `getEventAttachmentBlobs(eventId)`, async event/delivery methods).
- Produces: Updated `EventSchedulerService` where:
  - `runTickNow()` returns immediately with **0 SQL queries** when `db.getNextEventWakeAtMs() === null` or `now < db.getNextEventWakeAtMs()`.
  - Before dispatching an event with `event.attachments.length > 0`, `ensureAttachmentsOnDisk(event)` checks `fs.existsSync(att.filePath)` and, if missing (e.g. after Render `/tmp` wipe), restores the file from `await db.getEventAttachmentBlobs(event.id)` into `<eventAttachmentsDir>/<event.id>/<fileName>`!

- [ ] **Step 1: Update `tests/core/event-scheduler.test.ts` & `tests/bot/command-router.test.ts` for async `AppDatabase.open` and add 2 new failing tests**
  - Test A (`skips listDueScheduledEvents SQL query when now < getNextEventWakeAtMs`): spy on `db.listDueScheduledEvents`, run 5 ticks before `remindAt` -> expect `0` calls; advance `now` to `remindAt` -> expect `1` call.
  - Test B (`re-materializes missing /tmp event attachment files from Turso event_attachment_blobs before sending`): save blob via `db.saveEventAttachmentBlobs`, delete the disk file in `eventAttachmentsDir`, trigger `runTickNow()`, assert restored disk file exists and `sender.sendMessageToGroup` receives the restored `attachmentPaths`.

- [ ] **Step 2: Run scheduler & router tests to verify RED**
  - Run: `npx vitest run tests/core/event-scheduler.test.ts tests/bot/command-router.test.ts`
  - Expected: FAIL on new assertions and un-awaited async DB calls.

- [ ] **Step 3: Implement async updates, watermark fast-path, and `ensureAttachmentsOnDisk` in `src/core/event-scheduler.ts`**

- [ ] **Step 4: Run scheduler & router tests to verify GREEN and commit**
  - Run: `npx vitest run tests/core/event-scheduler.test.ts tests/bot/command-router.test.ts`
  - Expected: PASS.
  - Commit: `feat(scheduler): support async libSQL, zero-query idle ticks, and Turso blob restoration`

---

### Task 3: Implement `MessengerTransport`, AppState Normalizer, `Ws3FcaTransport`, `MqttSessionManager` & `GroupDiscoveryService`

**Files:**
- Create: `src/messenger/mqtt-types.ts`
- Create: `src/messenger/ws3-transport.ts`
- Create: `src/types/ws3-fca.d.ts`
- Modify: `src/messenger/session-manager.ts`
- Modify: `src/messenger/group-discovery.ts`
- Test: `tests/messenger/mqtt-session-and-discovery.test.ts`

**Interfaces:**
- Produces in `src/messenger/mqtt-types.ts`:
  ```ts
  export interface FcaCookieEntry {
    key: string;
    value: string;
    domain: string;
    path: string;
    hostOnly?: boolean;
    creation?: string;
    lastAccessed?: string;
  }
  export type MqttAttachmentKind = 'photo' | 'animated_image' | 'sticker' | 'video' | 'audio' | 'file';
  export interface MqttIncomingAttachment {
    type: MqttAttachmentKind;
    id: string | null;
    url: string | null;
    filename: string | null;
    fileSize: number | null;
  }
  export type MqttIncomingEvent =
    | {
        type: 'message';
        threadId: string;
        messageId: string;
        senderId: string;
        body: string;
        attachments: MqttIncomingAttachment[];
        timestampMs: number;
      }
    | {
        type: 'message_unsend';
        threadId: string;
        messageId: string;
        senderId: string;
        deletionTimestampMs: number;
      };
  export interface MqttThreadSummary {
    threadId: string;
    name: string;
    isGroup: boolean;
    avatarUrl: string | null;
  }
  export interface MessengerApiClient {
    getCurrentUserId(): string;
    getUserInfo(ids: string[]): Promise<Record<string, { name: string }>>;
    getThreadList(limit?: number): Promise<MqttThreadSummary[]>;
    sendMessage(
      threadId: string,
      payload: { body?: string; sticker?: string; attachmentPaths?: string[] }
    ): Promise<{ messageId?: string }>;
    getAppState(): FcaCookieEntry[];
    listen(
      onEvent: (event: MqttIncomingEvent) => void,
      onError: (err: Error) => void
    ): () => void;
    disconnect(): Promise<void>;
  }
  export interface MessengerTransport {
    connect(appState: FcaCookieEntry[]): Promise<MessengerApiClient>;
  }
  export function normalizeAppStateInput(rawInput: string): { cookies: FcaCookieEntry[]; cUserId: string };
  export function isFatalFacebookAuthError(err: unknown): boolean;
  ```
- Produces in `src/messenger/session-manager.ts` (`SessionManager`):
  - `constructor(deps: { db: AppDatabase; transport: MessengerTransport; envAppState?: string; onStatusChange?: (s: RuntimeStatus) => void; logger?: AppLogger; reconnectDelaysMs?: number[] })`
  - `getStatus(): RuntimeStatus`, `getClient(): MessengerApiClient | null`, `hasConfiguredAppState(): boolean`
  - `addStatusListener(listener: (s: RuntimeStatus) => void): () => void`
  - `addClientListener(listener: (client: MessengerApiClient | null) => void): () => void`
  - `connectWithAppState(rawAppState: string): Promise<boolean>` (validates, saves via `db.setFbAppStateJson`, connects, resolves `botSenderKey` + `botName`, clears old groups if `botSenderKey` switched)
  - `startHeadlessSession(): Promise<boolean>` (connects using `db.getFbAppStateJson() || envAppState`)
  - `clearAppStateAndStop(): Promise<void>` (disconnects, clears `db.setFbAppStateJson('')`, sets `'STOPPED'`)
  - `pauseMonitoring(): Promise<void>`, `resumeMonitoring(): Promise<void>`, `stop(): Promise<void>`
  - `handleStreamError(err: Error): void` (enters `'AUTH_REQUIRED'` if `isFatalFacebookAuthError(err)`, else schedules exponential backoff reconnect `5s -> 15s -> 30s -> 60s`)
- Produces in `src/messenger/group-discovery.ts` (`GroupDiscoveryService`):
  - `parseMessengerGroupUrl(rawUrl: string): { threadId: string; threadUrl: string } | null`
  - `addManualGroupUrl(rawUrl: string, customName?: string): Promise<GroupRecord>`
  - `scanGroups(client: MessengerApiClient): Promise<GroupRecord[]>`
  - `getLastScanSummary(): { discoveredCount: number; groupCount: number }`

- [ ] **Step 1: Write failing tests in `tests/messenger/mqtt-session-and-discovery.test.ts`**
  - Test 1: `normalizeAppStateInput` parses Cookie-Editor `{ name, value }`, C3C `{ key, value }`, `{ cookies: [...] }`, and base64-encoded JSON; throws clear Vietnamese error when `c_user` or `xs` is missing.
  - Test 2: `SessionManager` connects via fake `MessengerTransport`, sets `botSenderKey` + `botName`, clears previous account groups when `c_user` changes, halts in `'AUTH_REQUIRED'` on fatal auth error, and auto-reconnects on transient network error.
  - Test 3: `GroupDiscoveryService.scanGroups` maps `getThreadList` threads into `https://www.messenger.com/t/<id>`, preserves `isMonitored` & feature flags, and reports accurate `discoveredCount` & `groupCount`.

- [ ] **Step 2: Run test to verify RED**
  - Run: `npx vitest run tests/messenger/mqtt-session-and-discovery.test.ts`
  - Expected: FAIL (`Cannot find module '../../src/messenger/mqtt-types.js'`).

- [ ] **Step 3: Implement `mqtt-types.ts`, `ws3-fca.d.ts`, `ws3-transport.ts`, `session-manager.ts`, and `group-discovery.ts`**

- [ ] **Step 4: Run test to verify GREEN and commit**
  - Run: `npx vitest run tests/messenger/mqtt-session-and-discovery.test.ts`
  - Expected: PASS.
  - Commit: `feat(mqtt): add ws3-fca transport, appState cookie normalizer, session manager, and group discovery`

---

### Task 4: Implement `MediaDownloader` (`<= 10 MB`, Max 2 Concurrent) & `MqttBotEngine`

**Files:**
- Create: `src/messenger/media-downloader.ts`
- Create: `src/messenger/mqtt-bot-engine.ts`
- Test: `tests/messenger/mqtt-bot-engine.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `CacheCleaner`, `SessionManager`, `MessengerApiClient`, `TabActionLock`, `BotCommandRouter` / `IncomingChatMessageHandler`.
- Produces in `src/messenger/media-downloader.ts`:
  - `export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;`
  - `export class MediaDownloader`: downloads non-sticker attachment URLs with max `2` concurrent `fetch` streams, aborts streams exceeding `MAX_ATTACHMENT_BYTES` (`hasOversizedMedia: true`), sniffs file extension from magic bytes / `Content-Type`, writes to `<mediaCacheDir>/<threadId>/<messageId>/`.
- Produces in `src/messenger/mqtt-bot-engine.ts` (`MqttBotEngine` implementing `EventMessageSender`):
  - `constructor(deps: { db: AppDatabase; sessionManager: SessionManager; downloader: MediaDownloader; actionLock: TabActionLock; cacheCleaner?: CacheCleaner; onEvent?: (ev: WsServerEvent) => void; onIncomingChatMessage?: IncomingChatMessageHandler; logger?: AppLogger; minSendDelayMs?: number })`
  - `start(): void`, `stop(): Promise<void>`
  - `setIncomingChatMessageHandler(handler: IncomingChatMessageHandler | undefined): void`
  - `getTabStatuses(): Record<string, 'listening' | 'loading' | 'error' | 'off'>` (returns `'listening'` for monitored groups when session status is `'MONITORING'`, `'off'` otherwise)
  - `syncTabs(): Promise<void>` (no-op state broadcast helper for compatibility with `AppServer`)
  - `sendMessageToGroup(threadId: string, payload: { text: string; attachmentPaths?: string[]; allowWhenPaused?: boolean }): Promise<{ sent: boolean; error?: string }>`

- [ ] **Step 1: Write failing tests in `tests/messenger/mqtt-bot-engine.test.ts`**
  - Test 1: Caches incoming group text + image attachment via local HTTP test server, resolves full Facebook name via `getUserInfo` (cached in LRU), and resends `[Phạm Minh] vừa thu hồi: ...` + attachment in **one single `sendMessage` call** when `message_unsend` fires.
  - Test 2: Resends native sticker (`stickerId`) and 👍 Like sticker (`369239263222822` -> `specialIcon: 'like'`) via header text + `{ sticker: stickerId }` back-to-back under `TabActionLock`.
  - Test 3: Aborts downloads `> 10 MB`, flags `hasOversizedMedia: true`, and appends the oversized notice on unsend.
  - Test 4: Enforces `group.isMonitored`, `group.antiUnsendEnabled`, `shouldIgnoreUnsend`, self-message ignore, and forwards live `@bot /event` messages on a separate non-blocking command queue.

- [ ] **Step 2: Run test to verify RED**
  - Run: `npx vitest run tests/messenger/mqtt-bot-engine.test.ts`
  - Expected: FAIL (`Cannot find module '../../src/messenger/mqtt-bot-engine.js'`).

- [ ] **Step 3: Implement `src/messenger/media-downloader.ts` and `src/messenger/mqtt-bot-engine.ts`**

- [ ] **Step 4: Run test to verify GREEN and commit**
  - Run: `npx vitest run tests/messenger/mqtt-bot-engine.test.ts`
  - Expected: PASS.
  - Commit: `feat(mqtt): add bounded MediaDownloader and MqttBotEngine for anti-unsend and event dispatch`

---

### Task 5: Update Fastify REST/WS Server (`GET /health`, AppState Auth, Turso Event Blobs) & React Dashboard UI

**Files:**
- Modify: `src/server/app-server.ts`
- Modify: `src/ui/api.ts`
- Modify: `src/ui/App.tsx`
- Modify: `src/ui/views/OverviewView.tsx`
- Modify: `src/ui/views/GroupsView.tsx`
- Modify: `src/ui/views/EventsView.tsx`
- Test: `tests/server/app-server.test.ts`

**Interfaces:**
- Produces in `src/server/app-server.ts`:
  - Public `GET /health` -> `200 { ok: true, status, storageMode, uptimeSec }` (exempt from remote `adminPassword` check).
  - `POST /api/session/appstate` (`{ appStateJson: string }`, `bodyLimit: 256 * 1024`) -> calls `sessionManager.connectWithAppState(appStateJson)`, returns `{ ok, status, botName, botSenderKey }`.
  - `DELETE /api/session/appstate` -> calls `sessionManager.clearAppStateAndStop()`, returns `{ ok: true, status }`.
  - `GET /api/overview` -> includes `hasAppState: boolean`, `storageMode: 'turso' | 'local'`, `dbCounts: { cachedMessages, unsendLogs, eventDeliveries }` (never returns `fbAppStateJson` or `adminPassword`).
  - `POST /api/events` & `PUT /api/events/:id`: enforces max `3` attachments, `<= 2 MB` per file, `<= 4 MB` total per event (`bodyLimit: 8 * 1024 * 1024`), writes both `/tmp` file and `await db.saveEventAttachmentBlobs(eventId, blobs)`.

- [ ] **Step 1: Update `tests/server/app-server.test.ts` for async DB and add failing tests**
  - Test A: `GET /health` returns `200` from external IP `203.0.113.10` without token even when `adminPassword` is configured, while `/api/overview` still returns `401`.
  - Test B: `POST /api/session/appstate` & `DELETE /api/session/appstate` manage MQTT session and `GET /api/overview` + `GET /api/settings` never leak `fbAppStateJson` or `adminPassword`.
  - Test C: `POST /api/events` saves binary blobs to `db.getEventAttachmentBlobs(id)` and rejects `> 2 MB` single file or `> 3` attachments with `400`.

- [ ] **Step 2: Run server tests to verify RED**
  - Run: `npx vitest run tests/server/app-server.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement updates in `app-server.ts` and React UI (`api.ts`, `App.tsx`, `OverviewView.tsx`, `GroupsView.tsx`, `EventsView.tsx`)**
  - In `OverviewView.tsx`: add **"Nhập / Đổi Cookie (AppState)"** modal (textarea + 3-step Cookie-Editor / C3C FbState guide + **"Lưu & Kết nối MQTT"**), **"Đăng xuất"** button, and **Turso / SQLite Cloud Health** card showing `storageMode` and row counts (`X / 3.000 tin đệm`, `Y / 1.000 nhật ký`).
  - In `GroupsView.tsx`: remove obsolete Chromium RAM warning banner and label status column `"Trạng thái MQTT"`.
  - In `EventsView.tsx`: update attachment hint to `"Tối đa 3 tệp, ≤ 2 MB/tệp (tổng ≤ 4 MB, lưu bền trên SQLite Cloud)"`.

- [ ] **Step 4: Run server tests and UI build to verify GREEN and commit**
  - Run: `npx vitest run tests/server/app-server.test.ts` and `npm run build:ui`
  - Expected: PASS and `vite build` exits 0.
  - Commit: `feat(server,ui): add /health, AppState cookie management, Turso blob uploads, and cloud health UI`

---

### Task 6: Bootstrap Wiring (`src/index.ts`), `render.yaml`, End-to-End MQTT+libSQL Suite & Full Verification

**Files:**
- Modify: `src/index.ts`
- Create: `render.yaml`
- Modify: `tests/desktop/windows-shell.test.ts`
- Modify: `tests/e2e/event-bot.e2e.test.ts`
- Modify: `tests/e2e/qa-test-plan.e2e.test.ts`

**Interfaces:**
- Consumes: All modules from Tasks 1–5.
- Produces in `src/index.ts` (`startApplication`):
  - Reads `process.env.TURSO_DATABASE_URL`, `process.env.TURSO_AUTH_TOKEN`, `process.env.PORT`, `process.env.ADMIN_PASSWORD`, `process.env.FB_APPSTATE_JSON`, `process.env.DATA_DIR`, `process.env.RENDER`.
  - Uses `/tmp/messenger-anti-unsend` as default `dataDir` when `process.env.RENDER === 'true'`.
  - Seeds `adminPassword` from `process.env.ADMIN_PASSWORD` if DB `adminPassword` is empty; binds `0.0.0.0` when `process.env.RENDER === 'true'`, `process.env.PORT` is set, or `adminPassword` is non-empty.
  - Allows injecting optional `transport?: MessengerTransport` in `StartApplicationOptions` for full-stack E2E testing!

- [ ] **Step 1: Update `tests/desktop/windows-shell.test.ts`, `tests/e2e/event-bot.e2e.test.ts`, and `tests/e2e/qa-test-plan.e2e.test.ts` to test the full MQTT + libSQL stack**
  - Exercise end-to-end flows through `startApplication({ transport: fakeMqttTransport, ... })`: AppState login, group scan, text + image + native sticker + Like anti-unsend, ignore list, per-group toggles, `@bot /event` chat commands, scheduled reminders, Turso blob re-materialization after `/tmp` wipe, anti-overflow cleanup, and `GET /health`.

- [ ] **Step 2: Run E2E tests to verify RED**
  - Run: `npx vitest run tests/desktop/windows-shell.test.ts tests/e2e/event-bot.e2e.test.ts tests/e2e/qa-test-plan.e2e.test.ts`
  - Expected: FAIL (`src/index.ts` still imports deleted Playwright modules).

- [ ] **Step 3: Implement `src/index.ts` and `render.yaml`**

- [ ] **Step 4: Run full build, full test suite, and zero-Playwright audit**
  - Run: `npm run build`
  - Run: `npm test`
  - Audit: verify `Select-String -Path src\**\*, tests\**\*, package.json -Pattern "playwright|better-sqlite3|gifenc"` returns empty.
  - Expected: `npm run build` exits 0, all test files pass, audit returns empty.

- [ ] **Step 5: Commit**
  - Commit: `feat(deploy): wire MQTT + Turso bootstrap, add render.yaml, and complete E2E suite`
