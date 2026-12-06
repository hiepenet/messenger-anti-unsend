# Messenger MQTT + Turso SQLite Cloud + Render Free Design Specification

## 1. Intent & Why

Migrate `messenger-anti-unsend` from its heavy Playwright Chromium + local `better-sqlite3` architecture (~700 MB RAM, requires persistent disk and desktop/VPS) to a lightweight **Messenger MQTT (`ws3-fca`) + Turso SQLite Cloud (`@libsql/client`)** architecture (~40–70 MB RAM) designed to run 24/7 for $0 on **Render Free** (512 MB RAM, ephemeral filesystem, no credit card required) as well as local Windows/Linux/Android Termux.

The system must preserve existing anti-unsend and `@bot /event` announcement capabilities for standard Messenger group chats (`/t/<threadId>`), authenticate via exported Facebook `appState` cookies, expose a zero-cost `GET /health` endpoint for 10-minute keep-alive pings, and enforce strict **automatic SQLite Cloud data pruning** so Turso Free quotas (5 GB storage, 500M monthly row reads, 10M monthly row writes) never overflow.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. **Pure MQTT Messenger Engine:** Remove `playwright`, `gifenc`, and `better-sqlite3` completely. Implement an MQTT client built on `ws3-fca` behind an abstract `MessengerTransport` interface so unit/integration tests run 100% offline and deterministically.
2. **Unified Async libSQL Storage (`@libsql/client`):** Support `libsql://...` / `https://...` (Turso Cloud), `file:...` (local SQLite file), and `:memory:` (automated tests) with one async `AppDatabase` implementation.
3. **Automatic Turso Anti-Overflow Pruning:** Enforce both **time-based TTL** and **hard row-count / byte ceilings** directly in SQLite Cloud so tables never grow unboundedly.
4. **Turso Row-Read Quota Protection:** Cache `settings`, `groups`, `ignored_users`, and the earliest `nextRunAt` event timestamp in memory so incoming message checks and 5-second `EventSchedulerService` ticks issue **zero** SQL queries when nothing is due.
5. **Cookie / AppState Session Management:** Support loading Facebook `appState` cookies from `FB_APPSTATE_JSON` (raw JSON array or base64-encoded JSON) and updating/clearing `appState` directly from the Dashboard UI (persisted in Turso `settings`).
6. **Render Free Turnkey Deployment:** Provide public `GET /health`, respect `PORT` and `ADMIN_PASSWORD` environment variables, store transient media under `/tmp` within safe 512 MB RAM budgets, persist small scheduled-event attachments in Turso `BLOB`s across container restarts, and ship `render.yaml`.
7. **Feature Continuity:** Preserve full Facebook display name resolution, instant unsend resend (text + image/video/audio/file streams + native `sticker` ID + 👍 Like), per-group toggles (`isMonitored`, `antiUnsendEnabled`, `botCommandsEnabled`), ignore list, `BotCommandRouter`, `@bot /event` commands, and the 4-tab React Dashboard.

### Non-Goals
- Supporting E2EE-only threads (`/e2ee/t/...`) that do not travel over standard Messenger MQTT events.
- Retaining Windows-specific Chromium/Edge app-window or PowerShell system tray launchers in server/cloud mode (local Windows users access `http://127.0.0.1:3789` in any browser; `WindowsShell` remains optional for local Windows if desired, without any Chromium dependency).
- Persisting large multi-megabyte cached anti-unsend videos across Render container restarts (transient anti-unsend media lives in `<dataDir>/media-cache` on `/tmp` and is re-created cleanly after restart).

### Anti-Goals (Failure Conditions)
- Exceeding 512 MB RSS on Render Free under burst group media traffic.
- Allowing `cached_messages`, `unsend_logs`, `event_deliveries`, or `event_attachment_blobs` to grow without an upper bound in Turso Cloud.
- Polling `SELECT ... FROM scheduled_events` over HTTP to Turso every 5 seconds when no event is due (wasting row reads).
- Returning raw `fbAppStateJson` or `adminPassword` in any REST/WebSocket response (`GET /api/settings`, `GET /api/overview`).
- Requiring authentication on `GET /health` (which would block external keep-alive pings from `cron-job.org` or UptimeRobot).

---

## 3. Constraints

- **Runtime:** Node.js 22+ ESM, TypeScript strict (`tsc -p tsconfig.server.json` + `vite build`).
- **Render Free Limits:** 512 MB RAM, 0.1 CPU, ephemeral filesystem, spins down after 15 minutes without inbound HTTP requests, dynamically assigns `process.env.PORT` (default `10000`).
- **Turso Free Limits:** 5 GB storage, 500M row reads/month, 10M row writes/month, no credit card.
- **Attachment Guardrails (Builder Call for 512 MB RAM & Turso 5 GB safety):**
  - Transient anti-unsend media download cap: `MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024` (10 MB per file; larger files set `hasOversizedMedia = true` and append an oversized notice on resend without downloading). Default `maxCacheSizeMb = 80` MB (configurable 10–512 MB).
  - Concurrent media downloads globally capped at `2` streams so memory buffers never spike above ~25 MB.
  - Scheduled event upload cap: max `3` files per event, `<= 2 MB` per file, `<= 4 MB` total per event, persisted in Turso table `event_attachment_blobs` and materialized to `<dataDir>/event-attachments/<eventId>/` on demand before sending if missing on `/tmp`.

---

## 4. Approaches Considered

### Approach 1: Unified Async `@libsql/client` (Turso) + RAM Hot-Read Cache + `ws3-fca` MQTT *(Selected)*
- Replace `better-sqlite3` with `@libsql/client` across `AppDatabase` (async methods), caching hot tables (`settings`, `groups`, `ignored_users`, `nextWakeAtMs`) in memory, and running anti-overflow `DELETE` statements directly on Turso. Replace Playwright with `MqttMessengerClient` (`ws3-fca`).
- **Pros:** Single source of truth (zero split-brain sync bugs); anti-overflow deletes execute directly on Turso Cloud; no native C++ `node-gyp` build required; works identically on `:memory:`, `file:`, and `libsql://`.
- **Cons:** Requires updating `AppDatabase` callers (`CacheCleaner`, `EventSchedulerService`, `BotCommandRouter`, `createAppServer`, `MqttBotEngine`) to `await` DB methods.

### Approach 2: Local `better-sqlite3` + Background `TursoSyncEngine`
- Keep synchronous `better-sqlite3` on `/tmp/app.db`, hydrate all tables from Turso on boot, and push mutations asynchronously via a custom replication queue.
- **Pros:** Keeps synchronous `db.*` signatures.
- **Cons:** High complexity and bug surface (two-way sync across 9 tables, queue loss on container SIGKILL, native C++ build dependency on Render). Rejected by user in favor of Approach 1.

---

## 5. Architecture & Detailed Component Design

### 5.1 Environment Variables & Configuration Precedence
- `PORT`: HTTP listen port (overrides `settings.port` when set, e.g., Render sets `PORT=10000`).
- `TURSO_DATABASE_URL`: libSQL connection URL (e.g., `libsql://my-db-org.turso.io`). Defaults to `file:<dataDir>/app.db` when unset.
- `TURSO_AUTH_TOKEN`: Turso auth token (optional for `file:` / `:memory:`).
- `ADMIN_PASSWORD`: Initial/override remote admin password. On startup, if `process.env.ADMIN_PASSWORD` is non-empty and `settings.adminPassword` is empty, persist it into `settings.adminPassword` so a fresh Render deployment is immediately accessible and protected on `0.0.0.0`.
- `FB_APPSTATE_JSON`: Initial fallback Facebook `appState` cookie JSON (raw JSON array string or base64-encoded JSON string). If `settings.fbAppStateJson` in DB is non-empty (set via Dashboard), DB takes precedence; otherwise `FB_APPSTATE_JSON` is used.
- `DATA_DIR`: Optional override for local scratch directory; defaults to `/tmp/messenger-anti-unsend` when `process.env.RENDER === 'true'`, else `<projectRoot>/data`.

### 5.2 Database Schema & In-Memory Cache (`src/storage/database.ts`)
- Driver: `createClient({ url, authToken })` from `@libsql/client`.
- `await db.init()` runs schema creation (`CREATE TABLE IF NOT EXISTS ...`) and loads initial RAM caches:
  - `settingsCache: AppSettings` (extended with `fbAppStateJson: string` internal setting — **never** returned raw to API clients; `AppDatabase` exposes `getFbAppStateJson(): string` and `setFbAppStateJson(raw: string): Promise<void>`).
  - `groupsCache: Map<string, GroupRecord>`
  - `ignoredUsersCache: IgnoredUserRule[]`
  - `nextEventWakeAtMs: number | null` (minimum timestamp across `next_run_at` and `next_run_at - remind_before_minutes * 60000` for all `enabled = 1` scheduled events; recomputed whenever scheduled events are created/updated/deleted/advanced).
- **Tables:**
  1. `settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`
  2. `groups (thread_id TEXT PRIMARY KEY, thread_url TEXT NOT NULL, name TEXT NOT NULL, avatar_url TEXT, is_monitored INTEGER NOT NULL DEFAULT 0, is_group INTEGER NOT NULL DEFAULT 1, anti_unsend_enabled INTEGER NOT NULL DEFAULT 1, bot_commands_enabled INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL)`
  3. `ignored_users` (unchanged)
  4. `cached_messages` (unchanged: `local_msg_id` stores MQTT `messageID`)
  5. `cached_attachments` (unchanged)
  6. `unsend_logs` (unchanged)
  7. `scheduled_events` (unchanged)
  8. `event_deliveries` (unchanged)
  9. `event_attachment_blobs (event_id INTEGER NOT NULL REFERENCES scheduled_events(id) ON DELETE CASCADE, file_name TEXT NOT NULL, data BLOB NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (event_id, file_name))`

### 5.3 Automatic Turso Anti-Overflow Pruning (`src/storage/cache-cleaner.ts`)
`CacheCleaner` runs:
1. **Once 10 seconds after startup**,
2. **Every 15 minutes** on a background timer, and
3. **Opportunistically** (debounced, max once per 2 minutes) whenever > 200 messages have been inserted since the last cleanup.

Each `runCleanupNow(nowMs)` executes directly on libSQL/Turso:
1. **TTL + Hard Row Cap on `cached_messages`:**
   - Delete messages where `created_at < nowMs - cacheTtlHours * 3600_000`.
   - Enforce hard ceiling `MAX_CACHED_MESSAGES_ROWS = 3000`: if `COUNT(*) > 3000`, delete oldest rows beyond 3,000 (`ON DELETE CASCADE` removes `cached_attachments` rows automatically).
   - Enforce attachment disk quota (`maxCacheSizeMb`, default `80` MB): evict oldest messages with attachments down to 80% watermark and unlink corresponding `/tmp` files + empty directories.
2. **TTL + Hard Row Cap on `unsend_logs`:**
   - Delete rows older than **7 days** AND cap table at newest **`1000` rows**.
3. **TTL + Hard Row Cap on `event_deliveries`:**
   - Delete rows older than **30 days** AND cap table at newest **`2000` rows**.
4. **Completed One-Time Event Blob Cleanup (`event_attachment_blobs`):**
   - Delete blobs belonging to `scheduled_events` where `recurrence = 'once' AND status IN ('completed', 'failed') AND updated_at < nowMs - 7 * 24 * 3600_000` (and clear their `attachment_paths_json` if aged out).

*(Estimated worst-case Turso storage footprint with all caps saturated: < 35 MB out of 5,000 MB free limit = **< 0.7% of Turso Free capacity**!)*

### 5.4 Messenger MQTT Transport & Bot Engine (`src/messenger/`)
- **`MessengerTransport` (`src/messenger/mqtt-types.ts`):**
  - Abstracts `ws3-fca` behind a clean TypeScript interface:
    - `connect(appState: CookieEntry[]): Promise<MessengerApiClient>`
  - **`Ws3FcaTransport` (`src/messenger/ws3-transport.ts`):**
    - Wraps `ws3-fca` `login({ appState }, options, cb)` with `{ listenEvents: true, selfListen: false, updatePresence: false, autoMarkDelivery: false, autoMarkRead: false, online: false }` (minimizes footprint & checkpoint risk).
    - Wraps `listenMqtt`, `sendMessage`, `getThreadList`, `getUserInfo`, and `getCurrentUserID`.
- **`MqttSessionManager` (`src/messenger/session-manager.ts`):**
  - States: `'STOPPED' | 'MONITORING' | 'PAUSED' | 'AUTH_REQUIRED'` (`LOGIN_OPEN` kept in union type for UI compatibility if needed, unused in MQTT).
  - Parses & validates `appState` JSON (supports standard Cookie-Editor `[ { name/key, value, domain, ... } ]` and C3C `fbstate` `[ { key, value, domain, ... } ]` formats — normalizes `name -> key` automatically so users can paste مستقیم from **Cookie-Editor** OR **C3C FbState** without manual editing!).
  - Auto-populates `botSenderKey` (`c_user` cookie value or `api.getCurrentUserID()`) and `botName` (via `api.getUserInfo([uid])`), clearing stale `groups` if `botSenderKey` switches to a different Facebook UID.
  - Handles MQTT disconnects:
    - Auth/checkpoint errors -> transition immediately to `'AUTH_REQUIRED'`, stop reconnect loop.
    - Transient network drops -> exponential backoff reconnect (`5s`, `15s`, `30s`, `60s` max) while status remains active.
  - Periodically persists refreshed `api.getAppState()` back to DB (at most once per 30 minutes) if cookies rotate.
- **`MqttGroupService` & `MqttBotEngine` (`src/messenger/group-discovery.ts`, `src/messenger/mqtt-bot-engine.ts`):**
  - **Group Scan (`scanGroups`):** Calls `api.getThreadList(50, null, ['INBOX'])` -> maps `threadID`, `name`, `isGroup`, `imageSrc`, `https://www.messenger.com/t/${threadID}` -> `db.upsertGroups(...)` in < 1 second! Manual URL addition (`addManualGroupUrl`) continues to work identically.
  - **Incoming `message` / `message_reply`:**
    - Ignore if `senderID === botUid`.
    - Lookup `group = db.getGroup(threadID)`: if `!group || !group.isMonitored`, ignore (zero work for unmonitored chats).
    - Resolve full Facebook display name via LRU `userNameCache` (`max 1000` UIDs) populated via `api.getUserInfo([senderID])`.
    - Extract text, native `stickerId` (when attachment `type === 'sticker'`), `specialIcon: 'like'` (when sticker ID is Facebook's standard thumbs-up sticker `369239263222822` / `369239343222814` / `369239383222810` or body is 👍 icon), and media URLs (`photo`, `animated_image`, `video`, `audio`, `file`).
    - Save `cached_messages` immediately; download non-sticker media URLs (`<= 10 MB`) in a bounded background queue (`max 2` concurrent HTTP downloads) into `<dataDir>/media-cache/<threadId>/<msgId>/` and attach via `db.addCachedAttachments`.
    - If `status === 'MONITORING'` and `settings.listeningEnabled`, dispatch to `BotCommandRouter` on a non-blocking command queue!
  - **Incoming `message_unsend`:**
    - Wait up to `4s` if media download for `event.messageID` is still in-flight.
    - Check `status === 'MONITORING'`, `settings.listeningEnabled`, `group?.isMonitored`, `group?.antiUnsendEnabled !== false`, atomic `db.markUnsendHandled(messageID)`, and `shouldIgnoreUnsend`.
    - **Resend formatting (preserving exact user requirement `[Toàn bộ tên người dùng] vừa thu hồi` with zero 5–10s delay):**
      - Serialize per `threadId` via `TabActionLock` + `1000ms` pacing between distinct sends:
      - If message has cached file attachments (`image`/`video`/`audio`/`file`): send **one single `api.sendMessage({ body: formattedText, attachment: readStreams }, threadId)`** so header + text + media arrive in one atomic message!
      - If message has native `stickerId` (or `specialIcon === 'like'`): send `api.sendMessage({ body: formattedText }, threadId)` followed immediately by `api.sendMessage({ sticker: stickerId || '369239263222822' }, threadId)`!
      - Record `RESENT` / `IGNORED` / `FAILED` in `unsend_logs` and broadcast `unsend_logged` over WebSocket.
  - **`sendMessageToGroup` (for `EventSchedulerService`):**
    - If event has attachments whose `/tmp` file was wiped by a Render restart, re-materialize them from `db.getEventAttachmentBlobs(eventId)` before creating `fs.createReadStream`s, then send via `api.sendMessage` under `TabActionLock`!

### 5.5 REST API, `/health` & Dashboard UI Updates
- **`GET /health`** (`src/server/app-server.ts`):
  - Public (exempt from `adminPassword` guard alongside `POST /api/auth/verify` and static UI assets).
  - Returns `200 OK`: `{ ok: true, status: sessionManager.getStatus(), storageMode, uptimeSec }`.
- **Session Cookie Endpoints (`src/server/app-server.ts`):**
  - `POST /api/session/appstate` (`{ appStateJson: string }`): validates cookie array (supports both Cookie-Editor & C3C FbState formats!), saves to DB, connects MQTT immediately, returns `{ ok, status, botName, botSenderKey }`.
  - `DELETE /api/session/appstate`: disconnects MQTT, clears saved `appState` from DB, sets status `'STOPPED'`.
  - `POST /api/session/start-headless`: reconnects MQTT using existing saved/env `appState`.
  - `GET /api/overview`: adds `hasAppState: boolean`, `storageMode: 'turso' | 'local'`, and `dbCounts: { cachedMessages: number; unsendLogs: number; eventDeliveries: number }` (never exposes cookie contents!).
- **Dashboard UI (`src/ui/views/OverviewView.tsx`):**
  - Replace `"Mở trình duyệt đăng nhập"` with **"Cập nhật Cookie (AppState)"** modal (with clear 3-step instructions for exporting JSON from **Cookie-Editor** or **C3C FbState**, plus **"Đăng xuất / Đổi tài khoản"** button).
  - Display **Cloud Storage Health** badge (`Turso SQLite Cloud` vs `Local SQLite`) and current row counts vs auto-prune caps (`Tin đệm: X / 3.000`, `Nhật ký: Y / 1.000`).
  - In `GroupsView.tsx`: replace "Trạng thái Tab nền" label with "Trạng thái Lắng nghe MQTT" (`listening` when session is `MONITORING` & group `isMonitored`, `off` otherwise — no per-group Chromium RAM warning needed since MQTT uses a single shared connection!).

### 5.6 Render Free Deployment Blueprint (`render.yaml`)
- Configure a `web` service (`plan: free`, `env: node`, `buildCommand: npm ci && npm run build`, `startCommand: npm start`, `healthCheckPath: /health`) with documented `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `ADMIN_PASSWORD`, and optional `FB_APPSTATE_JSON` environment variables.

---

## 6. Builder Calls & Open Details Left to Implementation
- **Builder Call 1 — Dual Cookie Format Normalization:** Users frequently install *Cookie-Editor* (exports `name`/`value`) rather than *C3C FbState* (exports `key`/`value`). Normalizing `name -> key` automatically avoids 90% of user login errors.
- **Builder Call 2 — Event Attachment Blob Persistence:** Capping event uploads at `<= 2 MB/file` (`<= 4 MB/event`, max 3 files) and storing them in `event_attachment_blobs` ensures recurring/scheduled events with images keep working even after Render wipes `/tmp`.
- **Builder Call 3 — Local Windows Dev Compatibility:** When `TURSO_DATABASE_URL` is omitted, `@libsql/client` automatically uses `file:<dataDir>/app.db`, so `npm start` and `npm test` continue working locally with zero cloud setup.
