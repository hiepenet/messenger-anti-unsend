# Messenger Event Announcement & Reminder Bot — Design Specification

**Date:** 2026-12-05
**Project:** `D:\messenger-anti-unsend` (branch `feat/messenger-anti-unsend`)
**Chosen Architecture:** Approach 1 — Tab-Native Dispatcher sharing `GroupWatcherPool`, `ComposerAutomator`, and `TabActionLock`

---

## 1. Intent & Why

Extend **Messenger Anti-Unsend** so the logged-in Facebook account also acts as a 24/7 **Event Announcement & Reminder Bot** across Messenger groups on Windows Desktop and Windows VPS.

Events can be created and managed from **two places**:
1. **Web Dashboard (`http://127.0.0.1:3789/`)** via a new **"Sự kiện / Thông báo"** tab.
2. **Directly inside any monitored Messenger group** by mentioning the bot account with `/event` (`@<Tên tài khoản> /event ...`).

Two core product rules from the user:
- **Open group participation:** **Any member** inside a monitored group can invoke `@<Tên tài khoản> /event` to schedule or broadcast an event to **the current group** OR to **all monitored groups (`--all`)**.
- **Mandatory creator attribution:** Every event announcement sent by the bot **must include the creator's name** (automatically resolved to the sender's full Facebook display name when created in chat, or entered/defaulted on the Dashboard).

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Create, edit, enable/disable, delete, and trigger **"Gửi ngay" (Send Now)** for one-time and recurring events on the Web Dashboard, with optional image/file attachments (`<= 25 MB`) and optional advance reminders (`remindBeforeMinutes`).
- Parse `@<Tên tài khoản> /event` commands in monitored groups (`create`, `list`, `cancel <id>`, `help`), automatically capturing the creator's full Facebook display name and replying with an in-group confirmation message.
- Format every outgoing announcement and advance reminder with the creator's name (`Người tạo`), event time, title/content, and optional scope/reminder header.
- Persist schedules and per-group delivery logs in SQLite (`data/app.db`) with automatic schema migration, crash/restart recovery, idempotent occurrence tracking, and real-time WebSocket updates to the Dashboard.
- Serialize all outgoing event messages through the existing per-thread `TabActionLock` and `ComposerAutomator` so event broadcasts and anti-unsend resends never collide in a group's composer.

### Non-Goals
- RSVP tracking, poll creation, or external calendar (Google/Outlook) synchronization.
- Listening for `/event` chat commands inside unmonitored groups (chat commands are only observed on open monitored group tabs).

### Anti-Goals (Failure Conditions Even If Technically Working)
- **Self-looping:** Outgoing bot confirmations or event announcements (`isSelf === true`) must **never** be parsed as `/event` commands and must **never** trigger anti-unsend caching/resending.
- **Composer collision:** An event firing at the exact moment someone unsends a message in the same group must **never** corrupt or drop either message's text or attachments.
- **Account checkpoint risk:** Never send events when `SessionManager` is in `AUTH_REQUIRED`, `LOGIN_OPEN`, or `STOPPED`; never blast 15 groups in the same millisecond (enforce sequential inter-group pacing); never touch login/CAPTCHA/checkpoint forms.
- **Restart flood:** Restarting the app after hours of downtime must **never** spam dozens of stale historical occurrences into groups.

---

## 3. Constraints

- **Runtime & Stack:** Node.js 22 ESM (TypeScript strict), Playwright persistent Chromium context, `better-sqlite3` (`data/app.db`), Fastify REST + `@fastify/websocket`, React 19 + Tailwind CSS v4 Dashboard.
- **Live Data Isolation:** Automated tests must use isolated temp directories/`os.tmpdir()` and `:memory:` or temp SQLite DBs — never touching `D:\messenger-anti-unsend\data\`.
- **Attachment Limit:** Maximum `25 MB` (`MAX_ATTACHMENT_BYTES = 26_214_400`) per attachment file, matching Messenger Web limits.
- **Time Zone Consistency (Builder Call):** All date/time parsing for chat commands and recurring schedule calculations uses Vietnam time **`Asia/Ho_Chi_Minh` (`UTC+7`)** explicitly via `Intl`/offset math so behavior is identical whether run on a local Windows PC (`UTC+7`) or a cloud Windows VPS configured in `UTC`.

---

## 4. Approaches Considered

### Approach 1 (Selected): Tab-Native Dispatcher Sharing `GroupWatcherPool` & `TabActionLock`
- **Mechanism:** Reuse already-open monitored group tabs in `GroupWatcherPool` and dispatch both chat command replies and scheduled event announcements through `ComposerAutomator` guarded by the shared `TabActionLock`. If a Dashboard-created event targets an explicitly selected group that is not currently monitored (`isMonitored === false`), open a short-lived temporary page in `SessionManager.getContext()`, send, and close it immediately.
- **Pros:** Zero extra idle RAM on VPS, instant `< 1s` chat command confirmations, zero composer race conditions with anti-unsend, natural human-like DOM typing/file attachment.
- **Trade-offs:** Requires adding a generic message/attachment send method on `ComposerAutomator` and a thread dispatch helper on `GroupWatcherPool`.

### Approach 2 (Rejected): Dedicated Hidden Sender Tab Navigating Between Threads
- **Trade-offs:** Wastes ~150–250 MB RAM, adds 4–6s page-reload latency per group on `--all` broadcasts, increases Meta navigation rate-limit risk, and risks E2EE state contention when two tabs open the same thread.

### Approach 3 (Rejected): Direct Internal React Fiber `onSendMessage` RPC Injection
- **Trade-offs:** Brittle for multiline text + arbitrary file attachments across Messenger bundle updates compared to `ComposerAutomator`'s standard composer automation.

**Why Approach 1 was chosen:** Selected by the user for minimal VPS RAM usage, long-term reliability, and conflict-free coexistence with anti-unsend.

---

## 5. Detailed Design

### 5.1 Data Model & SQLite Schema (`src/shared/types.ts`, `src/storage/database.ts`)

#### Settings Additions (`AppSettings`)
- `eventCommandsEnabled: boolean` (default `true`): Master toggle allowing Dashboard admin to enable/disable in-chat `@TênBot /event` commands without stopping anti-unsend.
- `eventTemplate: string` (default:
  `"📢 [THÔNG BÁO SỰ KIỆN]\n👤 Người tạo: {{creator}}\n🕒 Thời gian: {{time}}\n📌 {{content}}"`).
- `eventInterGroupDelayMs: number` (default `2500`, clamped `1000..15000`): Delay between consecutive groups during multi-group broadcasts.

> **Mandatory Creator Enforcement (Builder Call):** Even if an admin customizes `eventTemplate` and omits `{{creator}}`, `formatEventAnnouncement()` automatically appends `\n👤 Người tạo: <creatorName>` so the user's requirement (*"Thông báo sự kiện phải kèm tên người tạo sự kiện"*) is guaranteed 100% of the time.

#### Table `scheduled_events`
```sql
CREATE TABLE IF NOT EXISTS scheduled_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  creator_name TEXT NOT NULL,
  creator_key TEXT NULL,
  created_source TEXT NOT NULL,         -- 'dashboard' | 'chat'
  origin_thread_id TEXT NULL,           -- group threadId where /event was invoked (if 'chat')
  target_scope TEXT NOT NULL,           -- 'all_monitored' | 'specific'
  target_thread_ids_json TEXT NOT NULL DEFAULT '[]', -- JSON string[] when target_scope = 'specific'
  recurrence TEXT NOT NULL DEFAULT 'once',           -- 'once' | 'daily' | 'weekly' | 'monthly'
  event_at INTEGER NOT NULL,            -- epoch ms of anchor/first event time
  next_run_at INTEGER NULL,             -- epoch ms of next main occurrence (NULL when completed)
  remind_before_minutes INTEGER NULL,   -- NULL or positive int (e.g. 15, 30, 60)
  last_reminder_for_run_at INTEGER NULL,-- tracks reminder already fired for current next_run_at
  attachment_paths_json TEXT NOT NULL DEFAULT '[]',  -- JSON Array<{ filePath, originalName, fileSize }>
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'scheduled',          -- 'scheduled' | 'running' | 'completed' | 'paused' | 'failed'
  last_run_at INTEGER NULL,
  last_error TEXT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scheduled_events_next_run ON scheduled_events(enabled, next_run_at);
```

#### Table `event_deliveries`
```sql
CREATE TABLE IF NOT EXISTS event_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES scheduled_events(id) ON DELETE CASCADE,
  occurrence_key TEXT NOT NULL,         -- e.g. 'main:1796472000000', 'reminder:1796472000000', 'manual:1796468000123'
  kind TEXT NOT NULL,                   -- 'main' | 'reminder' | 'manual'
  thread_id TEXT NOT NULL,
  group_name TEXT NOT NULL,
  status TEXT NOT NULL,                 -- 'SENT' | 'FAILED' | 'SKIPPED_MISSED'
  error_message TEXT NULL,
  delivered_at INTEGER NOT NULL,
  UNIQUE(event_id, occurrence_key, thread_id)
);
CREATE INDEX IF NOT EXISTS idx_event_deliveries_time ON event_deliveries(delivered_at DESC);
```

- `UNIQUE(event_id, occurrence_key, thread_id)` guarantees **at-most-once delivery** per occurrence per group even across restarts or overlapping ticks.
- Dashboard attachment uploads are stored under `<dataDir>/event-attachments/<eventId>/<sanitizedName>` (separate from `media-cache` so `CacheCleaner.clearAllNow()` NEVER deletes active event attachments!). Deleting an event removes its `<dataDir>/event-attachments/<eventId>` folder on disk.

---

### 5.2 Chat Command Grammar & Parser (`src/core/event-command-parser.ts`)

#### Bot Mention Trigger Detection
A non-self incoming message triggers command handling when:
1. `settings.eventCommandsEnabled === true`.
2. The normalized text begins with an `@mention` (or bare name prefix) matching `settings.botName` followed by `/event` (case-insensitive, NFC-normalized):
   - Matches `@<full botName> /event ...` (e.g. `@Nguyễn Hoàng Hiệp /event ...`)
   - Matches shortened Messenger mention tokens where the user backspaced part of the name (`@Nguyễn /event ...`, `@Hiệp /event ...`, i.e. `@` + at least one full word of `botName`, or exact full `botName` without `@` followed by `/event`)
   - Fallback when `botName` is null: `@bot /event ...`
   - Casual mid-sentence text like `"hôm qua gõ /event bị sai"` does **not** trigger.

#### Supported Commands
1. **Help:** `@TênBot /event` or `@TênBot /event help`
   - Replies concisely with syntax & 3 copy-pasteable examples.
2. **List upcoming events:** `@TênBot /event list`
   - Lists up to 10 active upcoming events targeting the current group (or `all_monitored`), showing `#ID`, time (`HH:mm DD/MM/YYYY`), recurrence, scope, creator name, and title/summary.
3. **Cancel event:** `@TênBot /event cancel <ID>` (or `delete <ID>` / `xoa <ID>`)
   - Deletes/cancels event `#ID` if it exists and is active (applicable to events targeting this group or `all_monitored`), replying `🗑️ [Người hủy] đã hủy sự kiện #<ID>: ...` and broadcasting update to Dashboard.
4. **Create / Broadcast event:**
   `@TênBot /event [flags...] <timeSpec> | <content>`
   - **Flags (in any order before `<timeSpec>`):**
     - `--all` or `all`: Sets `targetScope = 'all_monitored'` (all groups currently toggled `isMonitored = true`). Without `--all`, sets `targetScope = 'specific'`, `targetThreadIds = [currentThreadId]`.
     - `--daily` / `--weekly` / `--monthly`: Sets `recurrence`. Default `'once'`.
     - `--remind <15m|30m|1h|...>` (optional): Sets `remindBeforeMinutes`.
   - **Supported `<timeSpec>` formats (interpreted in `UTC+7`):**
     - Immediate broadcast: `now`, `ngay`, `0m` -> fires immediately (`eventAt = now`, triggers immediate dispatch!).
     - Relative offset: `<N>m` / `<N>p` (minutes), `<N>h` (hours), `<N>d` (days), e.g. `30m`, `45p`, `2h` -> `now + offset`.
     - Time + Date: `HH:mm DD/MM/YYYY` or `HH:mm DD/MM` or `DD/MM/YYYY HH:mm` or `DD/MM HH:mm` (also supports `h` separator like `20h30 10/12`). If year is omitted, uses current year in `UTC+7`; if resulting timestamp is more than 1 minute in the past, returns a friendly validation error instead of silently scheduling next year.
     - Natural day keywords: `HH:mm hôm nay`, `HH:mm ngày mai` / `HH:mm mai`.
     - Time-only: `HH:mm` -> today at `HH:mm` (`UTC+7`) if in the future, else tomorrow at `HH:mm` (`UTC+7`).
   - **Content (`<content>`):**
     - Supports single-line or multiline (`Shift+Enter`). If `<content>` has multiple lines, line 1 can serve as summary in `list`/Dashboard if `title` is empty, while full `<content>` is sent in the announcement.
   - **Confirmation Reply in Group:**
     - For future scheduled events:
       `✅ Đã tạo sự kiện #12 (Người tạo: Nguyễn Hoàng Hiệp) — Sẽ thông báo lúc 20:00 10/12/2026 tới [Tất cả nhóm theo dõi (3 nhóm) | Nhóm này].`
     - For `now` / `ngay` immediate broadcast to `--all`:
       Dispatches immediately to all monitored groups (and if `--all` includes the current group, sends the announcement itself in the current group plus a brief summary if sent to other groups, avoiding double-posting the full body twice in the origin group — *Builder Call*: for `now` on current-group-only, send the formatted announcement once; for `now --all`, send the formatted announcement to every monitored group including the current group!).

#### Chat Command Cooldown (Anti-Spam)
- Per `(threadId, senderKey || normalizedSenderName)`: enforce a `3000ms` cooldown between `/event` commands so rapid paste/spam cannot queue mass broadcasts.

---

### 5.3 Scheduler & Dispatcher (`src/core/event-scheduler.ts`, `src/messenger/composer-automator.ts`, `src/messenger/group-watcher-pool.ts`)

#### `ComposerAutomator.sendThreadMessage(page, payload)`
- Extract shared composer typing + file-attaching logic in `ComposerAutomator` so both `enqueueResend()` and `sendThreadMessage()` run inside `this.actionLock.runExclusive(threadId, ...)`:
  - Dismisses blocking overlays (`dismissBlockingOverlays`).
  - Attaches any existing files (`<= 25 MB`) via `resolveFileInput` + `waitForAttachmentsReady`.
  - Focuses textbox, clears stale draft, inserts multiline text (`insertText` + `Shift+Enter`), presses `Enter`.
  - Respects `minDelayMs` spacing per `threadId`.

#### `GroupWatcherPool.sendMessageToGroup(threadId, payload)`
1. Requires `sessionManager.getStatus() === 'MONITORING'` (or for manual Dashboard "Send Now" when `PAUSED`, if headless browser context is alive and authenticated, allow manual send; scheduled background ticks require `MONITORING`). Never runs when `STOPPED`, `LOGIN_OPEN`, or `AUTH_REQUIRED`.
2. **Fast path (monitored group):** Uses the open `WatchedTabEntry.page` (`status === 'listening'`) and calls `composer.sendThreadMessage(...)`.
3. **Fallback path (unmonitored group selected on Dashboard):** Look up `group.threadUrl` in `db.listGroups()`, open a temporary page in `sessionManager.getContext()`, wait for `[role="main"]`, dismiss overlays, send via `composer.sendThreadMessage(...)`, wait `600ms` for network flush, and close the temporary page in `finally`.

#### `EventSchedulerService` Lifecycle & Missed-Run Handling
- Runs a `5000ms` check interval (`unref()`-safe) plus an immediate wakeup whenever an event is created, edited, toggled, or `sendNow` is called.
- Guarded by an internal `tickRunning` mutex so ticks never overlap.
- **Stale / Missed Occurrence Policy (`GRACE_WINDOW_MS = 15 * 60 * 1000` — Builder Call):**
  - On each tick (including first tick after app/VPS restart) when `sessionManager.getStatus() === 'MONITORING'`:
  - **Main occurrence (`now >= event.nextRunAt`):**
    - If `now - event.nextRunAt > GRACE_WINDOW_MS`:
      - Do **not** spam groups with stale notifications.
      - Record a `SKIPPED_MISSED` log entry, then if `recurrence === 'once'` mark `status = 'completed', nextRunAt = null, enabled = false`; if recurring, advance `nextRunAt` forward until `nextRunAt > now`.
    - If within `GRACE_WINDOW_MS`:
      - Resolve target groups (`all_monitored` -> `db.listGroups().filter(g => g.isMonitored)`; `specific` -> matching groups in `db.listGroups()`).
      - Format message with `formatEventAnnouncement()` (including `creatorName`, formatted event time, optional `title`, `content`).
      - Loop sequentially over target groups: skip if `(eventId, occurrenceKey, threadId)` already exists in `event_deliveries`; send via `watcherPool.sendMessageToGroup`; record `'SENT'` or `'FAILED'` in `event_deliveries`; emit WebSocket `event_delivery_logged`; sleep `settings.eventInterGroupDelayMs` (`2500ms`) before the next group.
      - Advance `nextRunAt` (for recurring) or mark `'completed'` (for `'once'`). Emit `events_updated`.
  - **Advance Reminder (`remindBeforeMinutes > 0`):**
    - `reminderAt = nextRunAt - remindBeforeMinutes * 60_000`.
    - If `lastReminderForRunAt !== nextRunAt` and `now >= reminderAt` and `now < nextRunAt`:
      - If `now - reminderAt <= GRACE_WINDOW_MS`, dispatch reminder message (`⏰ [NHẮC SỰ KIỆN TRƯỚC <X> PHÚT]\n👤 Người tạo: <creator>\n🕒 Diễn ra lúc: <time>\n📌 <content>`) to target groups with `occurrenceKey = reminder:<nextRunAt>`, then set `lastReminderForRunAt = nextRunAt`.
      - Else mark `lastReminderForRunAt = nextRunAt` without sending so it won't re-check.

---

### 5.4 Fastify REST & WebSocket API (`src/server/app-server.ts`)

All endpoints sit behind the existing `onRequest` `adminPassword` guard:
- `GET /api/events` -> `{ events: ScheduledEvent[], deliveries: EventDeliveryLog[] }`
- `POST /api/events` -> Create event (supports JSON payload including optional base64 attachment upload `{ fileName, mimeType, base64Data }` validated `<= 25 MB` and saved into `<dataDir>/event-attachments/<eventId>/`).
- `PUT /api/events/:id` -> Update event fields (title, content, creatorName, schedule, target groups, reminder, enabled, attachments) and recompute `nextRunAt`.
- `PATCH /api/events/:id/toggle` -> `{ enabled: boolean }` quick toggle (`status = enabled ? 'scheduled' : 'paused'`).
- `POST /api/events/:id/send-now` -> Immediately dispatches the event (`occurrenceKey = manual:<Date.now()>`) without altering its scheduled `nextRunAt` (unless it was a one-time event? *Builder Call*: "Gửi ngay / Test" sends an immediate broadcast and leaves future scheduled occurrences intact; if the user created an event on Dashboard with "Gửi ngay lập tức" mode, `POST /api/events` with `sendImmediately: true` creates & dispatches it once).
- `DELETE /api/events/:id` -> Deletes event from SQLite + removes `<dataDir>/event-attachments/<id>` directory.
- `PUT /api/settings` -> Extended to accept `eventCommandsEnabled`, `eventTemplate`, and `eventInterGroupDelayMs`.

#### WebSocket Events (`WsServerEvent`)
- `{ type: 'events_updated'; events: ScheduledEvent[] }`
- `{ type: 'event_delivery_logged'; entry: EventDeliveryLog }`

---

### 5.5 Dashboard UI (`src/ui/views/EventsView.tsx`, `src/ui/App.tsx`, `src/ui/views/LogsSettingsView.tsx`)

- Add navigation tab **"Sự kiện & Thông báo"** (badge showing count of active scheduled events) in `App.tsx`.
- `EventsView.tsx` includes:
  1. **Create / Edit Event Card:**
     - `Người tạo sự kiện` (defaults to `overview.botName || 'Quản trị viên'`, editable, required).
     - `Tiêu đề` (optional) & `Nội dung thông báo` (multiline textarea, required) + optional file/image picker (`<= 25 MB`).
     - `Chế độ gửi`: **Hẹn giờ 1 lần**, **Lặp định kỳ** (`Hằng ngày` / `Hằng tuần` / `Hằng tháng`), hoặc **Gửi thông báo ngay lập tức**.
     - `Thời gian diễn ra` (`datetime-local` input) + `Nhắc trước` (`Không nhắc`, `15 phút`, `30 phút`, `1 giờ`).
     - `Nhóm nhận thông báo`: radio toggle **Tất cả nhóm đang theo dõi (`all_monitored`)** vs **Chọn nhóm cụ thể** (checkbox list of groups).
     - Quick syntax cheat-sheet box showing team members how to use `@TênBot /event ...` directly in Messenger chat.
  2. **Scheduled Events Table / List:**
     - Shows `#ID`, title/content preview, `Người tạo`, source badge (`Dashboard` vs `Chat`), target groups, schedule/next run time, status badge, and action buttons: **Gửi ngay**, **Sửa**, **Bật/Tắt**, **Xóa**.
  3. **Recent Event Delivery History:**
     - Real-time table showing timestamp, `#eventId`, kind (`Thông báo chính` / `Nhắc trước` / `Gửi ngay`), target group name, status (`SENT` / `FAILED` / `SKIPPED_MISSED`), and error details if any.
- `LogsSettingsView.tsx` (Settings section):
  - Toggle `Cho phép thành viên tạo sự kiện bằng lệnh @TênBot /event trong nhóm` (`eventCommandsEnabled`).
  - Editable `Mẫu tin nhắn thông báo sự kiện` (`eventTemplate`) with hint variables `{{creator}}`, `{{time}}`, `{{title}}`, `{{content}}`.

---

## 6. What Is Left to the Builder

- Exact Tailwind styling details in `EventsView.tsx` (matching existing `GroupsView` / `IgnoreListView` card & badge palette).
- Internal helper decomposition for `UTC+7` calendar arithmetic (`addDaysUtc7`, `addMonthsUtc7`) as long as unit tests verify edge cases (midnight rollover, month-end clamping Jan 31 -> Feb 28/29, leap years).
- Exact wording of Vietnamese help/error replies as long as they remain concise, polite, and include syntax examples.
