# Messenger Event Announcement & Reminder Bot — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend Messenger Anti-Unsend (`D:\messenger-anti-unsend`) so the logged-in Facebook account functions 24/7 as an Event Announcement & Reminder Bot controllable from both the Web Dashboard (`http://127.0.0.1:3789/`) and in-group Messenger commands (`@TênBot /event ...`).

**Architecture:** Reuse already-open group tabs in `GroupWatcherPool` and the existing per-thread `TabActionLock` + `ComposerAutomator` so event broadcasts, command confirmations, and anti-unsend resends serialize cleanly without composer collisions. Separate pure domain logic (`event-formatter.ts`, `event-command-parser.ts`, `event-scheduler.ts`) from Playwright DOM automation and Fastify/React layers, persisting schedules and idempotent delivery logs in SQLite (`data/app.db`).

**Tech Stack:** Node.js 22 ESM (TypeScript strict), `better-sqlite3`, Playwright Chromium, Fastify v5 + `@fastify/websocket`, React 19 + Tailwind CSS v4, Vitest.

**Spec:** [2026-12-05-event-announcement-bot-design.md](file:///D:/messenger-anti-unsend/docs/superpowers/specs/2026-12-05-event-announcement-bot-design.md)

## Global Constraints

- **Node/TS:** Node.js 22 ESM (`"type": "module"`, `.js` relative imports in `src/`), strict TypeScript (`npm run build` compiles both Vite UI and `tsc -p tsconfig.server.json` with 0 errors).
- **Mandatory Creator Attribution:** Every event announcement and advance reminder MUST display the creator's name (`Người tạo`). If a customized `eventTemplate` omits `{{creator}}`, `formatEventAnnouncement` MUST still append `\n👤 Người tạo: <creatorName>`.
- **Open Participation:** Any member in any monitored group may invoke `@TênBot /event` for the current group OR `--all` (all monitored groups), gated only by the Dashboard master switch `eventCommandsEnabled` and a 3-second per-sender per-group cooldown.
- **Timezone:** All chat time parsing and recurring calendar arithmetic MUST use explicit `Asia/Ho_Chi_Minh` (`UTC+7`) math, independent of host OS timezone.
- **Attachment Safety:** Event attachments are capped at `25 MB` (`26_214_400` bytes) and stored under `<dataDir>/event-attachments/<eventId>/` (never inside `media-cache/`, so `CacheCleaner` cannot wipe active event files).
- **Account Safety:** Never dispatch scheduled events when `SessionManager` status is `AUTH_REQUIRED`, `LOGIN_OPEN`, or `STOPPED`. Space multi-group broadcasts by `eventInterGroupDelayMs` (default `2500ms`, range `1000..15000ms`). Never parse or anti-unsend `isSelf === true` messages.
- **Test Isolation:** All tests MUST use `:memory:` SQLite and `os.tmpdir()` — never touch `D:\messenger-anti-unsend\data\`.

## Review Focus

1. **Bot mention variants in Messenger DOM:** Messenger often renders mentions as `@Nguyễn Hoàng Hiệp /event`, shortened `@Hiệp /event`, or bare `Nguyễn Hoàng Hiệp /event` without `@`, while casual text like `"gõ /event bị lỗi"` must NOT trigger. -> Pinned in Task 2 tests.
2. **Creator name enforcement even with stripped custom template:** Admin sets `eventTemplate = "🔔 {{content}}"` (removing `{{creator}}`); formatter must STILL include `👤 Người tạo: <creatorName>`. -> Pinned in Task 2 tests.
3. **Month-end recurring clamping & VPS restart grace window:** Monthly event anchored on Jan 31 (`UTC+7`) must advance to Feb 28 (or Feb 29 on leap year) instead of overflowing to March 3; restart after 3 hours downtime must mark missed runs `SKIPPED_MISSED` and jump recurring `nextRunAt` forward to the next future slot without spamming. -> Pinned in Task 2 & Task 3 tests.
4. **Concurrent anti-unsend + event broadcast on same thread:** An unsend event and a scheduled event firing at the exact same millisecond on the same group must serialize cleanly via `TabActionLock` with neither message corrupted or dropped. -> Pinned in Task 4 & Task 6 E2E tests.
5. **Path traversal & size guard on Dashboard event attachment upload:** Uploaded attachment filenames like `../../evil.exe` must be sanitized and payloads > 25 MB rejected with HTTP `400` before writing to disk; deleting an event must remove its `<dataDir>/event-attachments/<id>` folder. -> Pinned in Task 5 tests.

---

### Task 1: Shared Types & SQLite Event Persistence (`scheduled_events`, `event_deliveries`)

**Files:**
- Modify: `D:\messenger-anti-unsend\src\shared\types.ts`
- Modify: `D:\messenger-anti-unsend\src\storage\database.ts`
- Test: `D:\messenger-anti-unsend\tests\storage\database.test.ts`

**Interfaces:**
- Consumes: existing `AppDatabase` (`better-sqlite3`), `AppSettings`, `WsServerEvent`.
- Produces:
  - Types in `src/shared/types.ts`:
    - `EventCreatedSource = 'dashboard' | 'chat'`
    - `EventTargetScope = 'all_monitored' | 'specific'`
    - `EventRecurrence = 'once' | 'daily' | 'weekly' | 'monthly'`
    - `EventStatus = 'scheduled' | 'running' | 'completed' | 'paused' | 'failed'`
    - `EventDeliveryKind = 'main' | 'reminder' | 'manual'`
    - `EventDeliveryStatus = 'SENT' | 'FAILED' | 'SKIPPED_MISSED'`
    - `EventAttachment = { filePath: string; originalName: string; fileSize: number }`
    - `ScheduledEvent = { id: number; title: string; content: string; creatorName: string; creatorKey: string | null; createdSource: EventCreatedSource; originThreadId: string | null; targetScope: EventTargetScope; targetThreadIds: string[]; recurrence: EventRecurrence; eventAt: number; nextRunAt: number | null; remindBeforeMinutes: number | null; lastReminderForRunAt: number | null; attachments: EventAttachment[]; enabled: boolean; status: EventStatus; lastRunAt: number | null; lastError: string | null; createdAt: number; updatedAt: number }`
    - `EventDeliveryLog = { id: number; eventId: number; occurrenceKey: string; kind: EventDeliveryKind; threadId: string; groupName: string; status: EventDeliveryStatus; errorMessage: string | null; deliveredAt: number }`
    - Extended `AppSettings`: `eventCommandsEnabled: boolean`, `eventTemplate: string`, `eventInterGroupDelayMs: number`
    - Extended `WsServerEvent`: `{ type: 'events_updated'; events: ScheduledEvent[] } | { type: 'event_delivery_logged'; entry: EventDeliveryLog }`
  - `AppDatabase` methods in `src/storage/database.ts`:
    - `createScheduledEvent(input: CreateScheduledEventInput): ScheduledEvent`
    - `getScheduledEvent(id: number): ScheduledEvent | null`
    - `listScheduledEvents(): ScheduledEvent[]`
    - `listActiveUpcomingEventsForThread(threadId: string, limit?: number): ScheduledEvent[]`
    - `updateScheduledEvent(id: number, patch: UpdateScheduledEventPatch): ScheduledEvent | null`
    - `deleteScheduledEvent(id: number): ScheduledEvent | null` (returns deleted event so caller can remove disk attachments)
    - `hasEventDelivery(eventId: number, occurrenceKey: string, threadId: string): boolean`
    - `recordEventDelivery(entry: Omit<EventDeliveryLog, 'id' | 'deliveredAt'>): EventDeliveryLog | null` (uses `INSERT OR IGNORE` honoring `UNIQUE(event_id, occurrence_key, thread_id)`, returning `null` if duplicate)
    - `listEventDeliveries(limit?: number): EventDeliveryLog[]`

- [ ] **Step 1: Write failing unit tests in `tests/storage/database.test.ts`**
  - Verify default `AppSettings` includes `eventCommandsEnabled: true`, `eventTemplate` containing `{{creator}}` and `{{content}}`, and `eventInterGroupDelayMs: 2500`.
  - Verify `createScheduledEvent`, `getScheduledEvent`, `listScheduledEvents`, `listActiveUpcomingEventsForThread` (includes `all_monitored` and `specific` matching `threadId`, excludes paused/completed/other-group events), `updateScheduledEvent`, and `deleteScheduledEvent` (cascade-deletes deliveries).
  - Verify `recordEventDelivery` + `hasEventDelivery` enforce idempotency on `(eventId, occurrenceKey, threadId)` (second insert returns `null` without throwing).
- [ ] **Step 2: Run test to verify RED**
  - Run: `npx vitest run tests/storage/database.test.ts`
  - Expected: FAIL (missing methods/settings keys).
- [ ] **Step 3: Update `src/shared/types.ts` and `src/storage/database.ts`**
  - Add types, `DEFAULT_SETTINGS` defaults, `scheduled_events` & `event_deliveries` DDL in `initSchema()`, and all CRUD/delivery methods cleanly using parameterized SQLite statements.
- [ ] **Step 4: Run test to verify GREEN**
  - Run: `npx vitest run tests/storage/database.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/shared/types.ts src/storage/database.ts tests/storage/database.test.ts`
  - `git commit -m "feat(storage): add scheduled_events and event_deliveries schema & CRUD"`

---

### Task 2: Event Formatter, UTC+7 Schedule Arithmetic, & `@TênBot /event` Command Parser

**Files:**
- Create: `D:\messenger-anti-unsend\src\core\event-formatter.ts`
- Create: `D:\messenger-anti-unsend\src\core\event-command-parser.ts`
- Create: `D:\messenger-anti-unsend\tests\core\event-command-parser.test.ts`

**Interfaces:**
- Consumes: `EventRecurrence`, `EventTargetScope`, `ScheduledEvent` from `src/shared/types.ts`.
- Produces:
  - In `src/core/event-formatter.ts`:
    - `UTC7_OFFSET_MS = 7 * 60 * 60 * 1000`
    - `DEFAULT_EVENT_TEMPLATE = '📢 [THÔNG BÁO SỰ KIỆN]\n👤 Người tạo: {{creator}}\n🕒 Thời gian: {{time}}\n📌 {{content}}'`
    - `formatDateTimeUtc7(epochMs: number): string` -> `'HH:mm DD/MM/YYYY'`
    - `computeNextRunAtUtc7(currentRunAt: number, recurrence: EventRecurrence, afterMs?: number): number | null` (handles `once -> null`, `daily`, `weekly`, `monthly` with month-end clamping e.g. Jan 31 -> Feb 28/29; advances until `> afterMs` if provided)
    - `formatEventAnnouncement(input: { template: string; creatorName: string; title?: string; content: string; eventAt: number }): string` (MUST guarantee creatorName appears even if template omits `{{creator}}`)
    - `formatEventReminder(input: { creatorName: string; title?: string; content: string; eventAt: number; remindBeforeMinutes: number }): string`
  - In `src/core/event-command-parser.ts`:
    - `ParsedEventCommand`:
      - `{ kind: 'help' }`
      - `{ kind: 'list' }`
      - `{ kind: 'cancel'; eventId: number }`
      - `{ kind: 'create'; targetScope: EventTargetScope; recurrence: EventRecurrence; remindBeforeMinutes: number | null; sendImmediately: boolean; eventAt: number; title: string; content: string }`
      - `{ kind: 'error'; message: string }`
    - `extractEventCommandBody(rawText: string, botName: string | null): string | null` (matches `@<full botName> /event`, shortened `@<token of botName> /event`, bare `<full botName> /event`, or `@bot /event` fallback; returns trimmed remainder after `/event`, or `null` if not a bot command)
    - `parseEventCommand(rawText: string, options: { botName: string | null; nowMs?: number }): ParsedEventCommand | null`

- [ ] **Step 1: Write failing unit tests in `tests/core/event-command-parser.test.ts`**
  - Cover all Review Focus #1, #2, #3 cases:
    - Mention triggers (`@Nguyễn Hoàng Hiệp /event ...`, `@Hiệp /event ...`, `Nguyễn Hoàng Hiệp /event ...`, `@bot /event ...`, and non-trigger casual text `"hôm qua gõ /event bị sai"`).
    - `help`, `list`, `cancel 12` / `xoa 12` / `delete 12`, invalid cancel ID.
    - `create` with current group vs `--all`/`all`, `--daily`/`--weekly`/`--monthly`, `--remind 15m`/`1h`.
    - Time formats in `UTC+7`: `now`/`ngay`, `30m`/`45p`/`2h`/`1d`, `20:00 10/12`, `20h30 10/12/2026`, `10/12 20:00`, `20:00 hôm nay`, `09:00 ngày mai`, `21:00` (today future vs tomorrow rollover), past explicit date rejected with friendly error, missing `|` or empty content rejected.
    - Multiline content preserved cleanly.
    - `formatEventAnnouncement` with default template, with `title`, AND with custom template missing `{{creator}}` (still outputs `👤 Người tạo: Nguyễn Hoàng Hiệp`).
    - `computeNextRunAtUtc7` monthly clamping (`2026-01-31 09:00 +07:00` -> `2026-02-28 09:00 +07:00`, leap year `2028-01-31` -> `2028-02-29`).
- [ ] **Step 2: Run test to verify RED**
  - Run: `npx vitest run tests/core/event-command-parser.test.ts`
  - Expected: FAIL (modules do not exist).
- [ ] **Step 3: Implement `src/core/event-formatter.ts` and `src/core/event-command-parser.ts`**
- [ ] **Step 4: Run test to verify GREEN**
  - Run: `npx vitest run tests/core/event-command-parser.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/core/event-formatter.ts src/core/event-command-parser.ts tests/core/event-command-parser.test.ts`
  - `git commit -m "feat(events): add UTC+7 formatter, recurrence math, and /event command parser"`

---

### Task 3: `EventSchedulerService` (Lifecycle, Advance Reminders, Stale Policy, Chat Command Execution)

**Files:**
- Create: `D:\messenger-anti-unsend\src\core\event-scheduler.ts`
- Create: `D:\messenger-anti-unsend\tests\core\event-scheduler.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `event-formatter.ts`, `event-command-parser.ts`, `RuntimeStatus`, `WsServerEvent`.
- Produces:
  - `EventMessageSender` interface:
    `sendMessageToGroup(threadId: string, payload: { text: string; attachmentPaths?: string[]; allowWhenPaused?: boolean }): Promise<{ sent: boolean; error?: string }>`
  - `EventSchedulerService` class:
    - Constructor deps: `{ db, getSessionStatus: () => RuntimeStatus, sender: EventMessageSender, eventAttachmentsDir: string, onEvent?: (evt: WsServerEvent) => void, pollIntervalMs?: number, graceWindowMs?: number, nowFn?: () => number, sleepFn?: (ms: number) => Promise<void> }`
    - `start(): void` / `stop(): void`
    - `runTickNow(): Promise<void>` (mutex-guarded)
    - `sendEventNow(eventId: number): Promise<{ ok: boolean; sentCount: number; failedCount: number; error?: string }>`
    - `deleteEventWithFiles(eventId: number): Promise<boolean>`
    - `handleIncomingChatMessage(input: { threadId: string; senderName: string; senderKey: string | null; isSelf: boolean; textContent: string }): Promise<boolean>` (returns `true` if message was handled as a `/event` command; enforces `isSelf === false`, `eventCommandsEnabled`, 3s per-sender cooldown; replies in origin group with confirmation/list/cancel/help/error; immediately dispatches if `sendImmediately === true`)

- [ ] **Step 1: Write failing unit tests in `tests/core/event-scheduler.test.ts`**
  - Scheduled `once` event fires within grace window to `all_monitored` groups sequentially respecting `eventInterGroupDelayMs`, includes creator name, writes `SENT` deliveries, marks `completed` + `nextRunAt = null`, emits `event_delivery_logged` & `events_updated`.
  - Advance reminder (`remindBeforeMinutes: 15`) fires once before `nextRunAt`, sets `lastReminderForRunAt = nextRunAt`, never duplicates on subsequent ticks, then main occurrence fires at `nextRunAt`.
  - Stale missed occurrence (`now - nextRunAt > 15m` — Review Focus #3): records `SKIPPED_MISSED`, sends 0 messages; `once` becomes `completed`; `daily` advances `nextRunAt` to next future day.
  - Does NOT dispatch scheduled ticks when `getSessionStatus()` is `AUTH_REQUIRED`, `STOPPED`, `LOGIN_OPEN`, or `PAUSED`.
  - `sendEventNow(id)` sends immediately with `manual:<ts>` key without corrupting future `nextRunAt`.
  - `handleIncomingChatMessage`:
    - Ignores `isSelf === true` and ignores when `eventCommandsEnabled === false`.
    - Creates event for current group and replies with `#ID`, creator full name, time.
    - Creates `--all now | Khẩn cấp` and broadcasts immediately to all monitored groups (sending formatted announcement once per monitored group including origin group, with creator name).
    - Handles `list`, `cancel <ID>`, `help`, and enforces 3-second cooldown against spam from same sender.
    - `deleteEventWithFiles` removes both DB row and `<eventAttachmentsDir>/<id>` folder on disk.
- [ ] **Step 2: Run test to verify RED**
  - Run: `npx vitest run tests/core/event-scheduler.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement `src/core/event-scheduler.ts`**
- [ ] **Step 4: Run test to verify GREEN**
  - Run: `npx vitest run tests/core/event-scheduler.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/core/event-scheduler.ts tests/core/event-scheduler.test.ts`
  - `git commit -m "feat(events): implement EventSchedulerService with reminders, pacing, and chat commands"`

---

### Task 4: `ComposerAutomator.sendThreadMessage` & `GroupWatcherPool` Event Bridge

**Files:**
- Modify: `D:\messenger-anti-unsend\src\messenger\composer-automator.ts`
- Modify: `D:\messenger-anti-unsend\src\messenger\group-watcher-pool.ts`
- Test: `D:\messenger-anti-unsend\tests\messenger\composer-automator.test.ts`
- Test: `D:\messenger-anti-unsend\tests\messenger\session-and-pool.test.ts`

**Interfaces:**
- Consumes: `TabActionLock`, `EventMessageSender` shape from Task 3.
- Produces:
  - `ComposerAutomator.sendThreadMessage(page: Page, payload: { threadId: string; text: string; attachmentPaths?: string[] }): Promise<{ sent: boolean; attachedCount: number; error?: string }>` (shares `actionLock.runExclusive(threadId, ...)` and `minDelayMs` with `enqueueResend`).
  - `GroupWatcherPool` constructor optional dep: `onIncomingChatMessage?: (msg: { threadId: string; senderName: string; senderKey: string | null; isSelf: boolean; textContent: string }) => Promise<boolean | void>`.
  - `GroupWatcherPool.sendMessageToGroup(threadId: string, payload: { text: string; attachmentPaths?: string[]; allowWhenPaused?: boolean }): Promise<{ sent: boolean; error?: string }>` (uses open watched tab if listening; falls back to short-lived temporary page for unmonitored group in `db.listGroups()`, closing it in `finally`).
  - Also invokes `onIncomingChatMessage` inside `handleNewMessage` (when `!msg.isSelf && msg.textContent.trim().length > 0`, using resolved best full `senderName` from `db.getBestSenderNameForKey`!).

- [ ] **Step 1: Write failing tests in `tests/messenger/composer-automator.test.ts` and `tests/messenger/session-and-pool.test.ts`**
  - In `composer-automator.test.ts`: test `sendThreadMessage` with multiline text + attachment AND test concurrent `enqueueResend` + `sendThreadMessage` on the same `threadId` serialize cleanly via `TabActionLock` with zero garbled text (Review Focus #4).
  - In `session-and-pool.test.ts`:
    - Test `sendMessageToGroup` sends on an already-open monitored tab AND opens-sends-closes a temporary tab when targeting an unmonitored group in `db.listGroups()`, leaving `context.pages()` clean afterwards.
    - Test `handleNewMessage` invokes `onIncomingChatMessage` with the resolved full Facebook display name (never invoking it for `isSelf: true`).
- [ ] **Step 2: Run tests to verify RED**
  - Run: `npx vitest run tests/messenger/composer-automator.test.ts tests/messenger/session-and-pool.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement changes in `src/messenger/composer-automator.ts` and `src/messenger/group-watcher-pool.ts`**
- [ ] **Step 4: Run tests to verify GREEN**
  - Run: `npx vitest run tests/messenger/composer-automator.test.ts tests/messenger/session-and-pool.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/messenger/composer-automator.ts src/messenger/group-watcher-pool.ts tests/messenger/composer-automator.test.ts tests/messenger/session-and-pool.test.ts`
  - `git commit -m "feat(messenger): add ComposerAutomator.sendThreadMessage and GroupWatcherPool event dispatch bridge"`

---

### Task 5: Fastify REST + WebSocket Event APIs & Safe Attachment Storage

**Files:**
- Modify: `D:\messenger-anti-unsend\src\server\app-server.ts`
- Test: `D:\messenger-anti-unsend\tests\server\app-server.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `EventSchedulerService` (via optional `eventScheduler?: EventSchedulerController` and `eventAttachmentsDir?: string` in `AppServerDeps` so existing tests that don't pass `eventScheduler` keep working seamlessly!).
- Produces:
  - `EventSchedulerController`: `{ runTickNow(): Promise<void>; sendEventNow(id: number): Promise<{ ok: boolean; sentCount: number; failedCount: number; error?: string }>; deleteEventWithFiles(id: number): Promise<boolean> }`
  - REST routes (all protected by existing `adminPassword` hook):
    - `GET /api/events` -> `{ events, deliveries }`
    - `POST /api/events` (supports `bodyLimit: 40 * 1024 * 1024` for base64 attachments up to 25 MB binary; sanitizes filename against path traversal; enforces `bytes.byteLength <= 26_214_400`; optional `sendImmediately: boolean`; broadcasts `events_updated`; triggers immediate send or scheduler wakeup)
    - `PUT /api/events/:id` (updates fields + optional new/kept attachments, broadcasts `events_updated`)
    - `PATCH /api/events/:id/toggle` (`{ enabled: boolean }`, updates status, broadcasts `events_updated`)
    - `POST /api/events/:id/send-now` (invokes `eventScheduler.sendEventNow(id)`)
    - `DELETE /api/events/:id` (deletes DB row + disk attachment dir, broadcasts `events_updated`)
    - `PUT /api/settings`: validates & persists `eventCommandsEnabled`, `eventTemplate`, `eventInterGroupDelayMs` (clamped `1000..15000`).

- [ ] **Step 1: Write failing tests in `tests/server/app-server.test.ts`**
  - Full REST lifecycle: `POST /api/events` (with valid base64 PNG attachment + `creatorName`), `GET /api/events`, `PUT /api/events/:id`, `PATCH /api/events/:id/toggle`, `POST /api/events/:id/send-now`, `DELETE /api/events/:id` (assert attachment directory on disk is deleted!).
  - Security & validation (Review Focus #5): filename `../../evil.txt` sanitized inside `<eventAttachmentsDir>/<id>/`; attachment > 25 MB returns `400`; missing `content` or `creatorName` returns `400`; remote request without `adminPassword` returns `401`.
  - `PUT /api/settings` persists `eventCommandsEnabled`, `eventTemplate`, `eventInterGroupDelayMs`.
- [ ] **Step 2: Run test to verify RED**
  - Run: `npx vitest run tests/server/app-server.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement event routes and settings support in `src/server/app-server.ts`**
- [ ] **Step 4: Run test to verify GREEN**
  - Run: `npx vitest run tests/server/app-server.test.ts`
  - Expected: PASS.
- [ ] **Step 5: Commit**
  - `git add src/server/app-server.ts tests/server/app-server.test.ts`
  - `git commit -m "feat(server): add /api/events REST/WS endpoints and safe attachment storage"`

---

### Task 6: Dashboard UI (`EventsView.tsx`), Settings Controls, App Bootstrap (`src/index.ts`), & Full E2E Test

**Files:**
- Create: `D:\messenger-anti-unsend\src\ui\views\EventsView.tsx`
- Modify: `D:\messenger-anti-unsend\src\ui\api.ts`
- Modify: `D:\messenger-anti-unsend\src\ui\App.tsx`
- Modify: `D:\messenger-anti-unsend\src\ui\views\LogsSettingsView.tsx`
- Modify: `D:\messenger-anti-unsend\src\index.ts`
- Create: `D:\messenger-anti-unsend\tests\e2e\event-bot.e2e.test.ts`

**Interfaces:**
- Consumes: All REST/WS endpoints from Task 5, `EventSchedulerService` from Task 3, `GroupWatcherPool` from Task 4.
- Produces:
  - New Dashboard tab **"Sự kiện & Thông báo"** in `App.tsx` backed by `EventsView.tsx` (create/edit form with creator name, title, multiline content, optional attachment upload `<= 25MB`, one-time/recurring/immediate modes, reminder selector, all-monitored vs specific groups picker, chat command cheat-sheet, scheduled events table with Send Now / Edit / Toggle / Delete, and realtime delivery log table).
  - Updated `LogsSettingsView.tsx` with `eventCommandsEnabled` checkbox, `eventTemplate` editor + live preview (showing `Người tạo`), and `eventInterGroupDelayMs` input.
  - Wired `EventSchedulerService` lifecycle inside `src/index.ts` (`startApplication` starts scheduler, connects `GroupWatcherPool.onIncomingChatMessage` -> `eventScheduler.handleIncomingChatMessage`, stops scheduler in `shutdown()`).

- [ ] **Step 1: Write failing E2E integration test in `tests/e2e/event-bot.e2e.test.ts`**
  - Spins up isolated HTTP mock Messenger server (2 monitored groups `5001` & `5002`, 1 unmonitored group `5003`), `:memory:` SQLite, `SessionManager`, `GroupWatcherPool`, `EventSchedulerService`, and `createAppServer`:
    1. Member in group `5001` sends `@Nick Phụ Bot /event --all now | Họp gấp 18h` -> verifies BOTH `5001` and `5002` receive the announcement containing `Người tạo: Nguyễn Hoàng Hiệp` and `Họp gấp 18h`, with ZERO self-trigger loop!
    2. Member sends `@Nick Phụ Bot /event 20:00 10/12/2027 | Tổng kết dự án` -> bot replies confirmation with `#ID` in `5001`, event appears in `GET /api/events`, then `@Nick Phụ Bot /event list` lists it, and `@Nick Phụ Bot /event cancel <id>` cancels it.
    3. Dashboard `POST /api/events` creates an event with an uploaded PNG attachment targeting unmonitored group `5003` + `POST /api/events/:id/send-now` -> opens temp tab for `5003`, sends announcement with creator name + PNG attachment, closes temp tab, logs `SENT` in `event_deliveries`.
    4. Parallel anti-unsend test: while a scheduled event fires in group `5001`, another member unsends a message in `5001` -> BOTH the event announcement AND `[Tên] vừa thu hồi: ...` deliver cleanly with zero corruption!
- [ ] **Step 2: Run E2E test to verify RED**
  - Run: `npx vitest run tests/e2e/event-bot.e2e.test.ts`
  - Expected: FAIL.
- [ ] **Step 3: Implement `src/ui/api.ts`, `src/ui/views/EventsView.tsx`, `src/ui/App.tsx`, `src/ui/views/LogsSettingsView.tsx`, and wire `src/index.ts`**
- [ ] **Step 4: Run build (`npm run build`) and full test suite (`npm test`) to verify GREEN**
  - Run: `npm run build` and `npm test`
  - Expected: 0 build errors, 100% of test files & tests PASS.
- [ ] **Step 5: Commit**
  - `git add src/index.ts src/ui/ tests/e2e/event-bot.e2e.test.ts`
  - `git commit -m "feat(ui,app): add EventsView dashboard tab, wire EventSchedulerService, and add E2E tests"`
