# Part 1 Optimizations & Native Like Icon Resend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement all 9 Part 1 performance, reliability, security, and maintainability optimizations for Windows Desktop/VPS 24/7 operation, and upgrade Messenger Like/quick-emoji unsend handling so unsent Like icons resend Messenger's native Like button (or emoji) instead of PNG images.

**Architecture:** Preserve the existing layered Node.js + Playwright + SQLite + Fastify + React architecture while decoupling text caching from media downloads, converting in-page harvester scripts into typed TypeScript, debouncing/pruning DOM probing, downloading HTTP media directly in Node, and clicking Messenger's native Like composer button after the header line when resending an unsent Like icon.

**Tech Stack:** TypeScript, Node.js 22, Playwright Chromium, `better-sqlite3`, Fastify 5, React 19, Tailwind CSS, Vitest.

**Spec:** User-approved Part 1 optimization review (items 1–9) + native Like icon resend requirement.

## Global Constraints
- Must preserve full backward compatibility with existing `D:\messenger-anti-unsend\data\app.db` (safe additive SQLite `ALTER TABLE` migrations only).
- Never touch or pollute `D:\messenger-anti-unsend\data\` during automated tests (all tests use `os.tmpdir()`).
- Follow strict TDD (write failing tests first, watch RED, implement minimal GREEN, verify full `npm run build && npm test`).
- Maintain 100% browser-serializable `.toString()` contracts for `attachDomProbe` and `installInPageMediaHooks`.

## Review Focus
1. Unsent Like icon (`Like, thumbs up` `<svg>`) must resend native Like button (after `[Sender] vừa thu hồi:`) or fallback `👍` text, NEVER upload a `.png` image or avatar.
2. Fast unsend of a message with a large media file still downloading must wait briefly for that specific message's harvest while NEVER blocking other messages in the same group tab.
3. Debounced `MutationObserver` must never miss a rapid unsend mutation even if bubble is inserted and unsent within milliseconds, and `trackedRows` must prune detached historical rows without losing active visible rows.
4. Direct Node `page.request.get()` for `http(s)://` media must still enforce `MAX_ATTACHMENT_BYTES` (25 MB) and still fall back cleanly to in-page `readMediaUrl` for `blob:` / MSE / auth-gated edge cases.
5. Masking `adminPassword` in `GET /api/settings` must not accidentally wipe an existing password when the user saves unrelated settings (such as `resendTemplate` or `cacheTtlHours`).

---

### Task 1: Storage, Cache Stats, Clean Clear & Rotating Logger
**Files:**
- Create: `src/core/logger.ts`
- Modify: `src/shared/types.ts`, `src/storage/database.ts`, `src/storage/cache-cleaner.ts`, `src/index.ts`
- Test: `tests/storage/database.test.ts`, `tests/storage/cache-cleaner.test.ts`

- [x] Add `specialIcon?: 'like' | null` to `CachedMessage`, `isGroup?: boolean` to `GroupRecord`, `hasAdminPassword?: boolean` on settings responses.
- [x] Auto-migrate `cached_messages.special_icon` and `groups.is_group` in `AppDatabase.initSchema()`.
- [x] Add `AppDatabase.getCacheAggregateStats()`, `AppDatabase.addCachedAttachments()`, and `CacheCleaner.clearAllNow()` (removing files + empty `<threadId>/<msgId>` & `<threadId>` dirs).
- [x] Add `src/core/logger.ts` rotating file logger (`data/logs/app.log`, 2 MB rotation) and wire to `src/index.ts`.

### Task 2: Debounced & Leak-Free DOM Probe + Native Like & Standalone Emoji Capture
**Files:**
- Modify: `src/messenger/dom-probe.ts`
- Test: `tests/messenger/dom-probe.test.ts`

- [x] Classify Like/thumbs-up `<svg>` as `specialIcon: 'like'` (zero `sticker` image candidates) and capture standalone emoji `<img>` outside `[dir="auto"]` into `textContent`.
- [x] Coalesce `MutationObserver` bursts with 40ms micro-debounce (with `scanExisting()` remaining synchronous) and cap/prune `trackedRows` (max 400, evicting detached rows first).

### Task 3: Typed In-Page Media Hooks & Direct Node HTTP Download
**Files:**
- Create: `src/messenger/in-page-media-hooks.ts`
- Modify: `src/messenger/media-harvester.ts`
- Test: `tests/messenger/media-harvester.test.ts`

- [x] Move in-page hook code out of the raw string template into typed TypeScript `src/messenger/in-page-media-hooks.ts` serialized via `.toString()`.
- [x] Download `http(s)://` media directly via `page.request.get()` before falling back to in-page `readMediaUrl` (eliminating base64+CDP peak RAM overhead on HTTP videos/images).

### Task 4: Native Like Button Resend & Condition-Based Attachment Preview Wait
**Files:**
- Modify: `src/messenger/composer-automator.ts`
- Test: `tests/messenger/composer-automator.test.ts`

- [x] Add `specialIcon?: 'like' | null` to `ResendJob`: detect native Like button (`Gửi lượt thích` / `Send a like`), send header text, wait for Like button to reappear, and click it (or fall back to `👍` text if absent).
- [x] Replace fixed `waitForTimeout(80)` after `setInputFiles` with a condition-based check for attachment preview readiness before pressing `Enter`.

### Task 5: VPS Headless Optimization, Decoupled Harvest Queue & Dynamic Group Discovery
**Files:**
- Modify: `src/messenger/session-manager.ts`, `src/messenger/group-watcher-pool.ts`, `src/messenger/group-discovery.ts`
- Test: `tests/messenger/session-and-pool.test.ts`

- [x] Add lightweight headless Chromium flags, route blocking for non-essential webfonts/analytics, and park idle bootstrap tab on `about:blank` when monitored tabs open.
- [x] Decouple `handleNewMessage` text persistence from background concurrency-limited media harvesting (`inFlightHarvests` map per `localMsgId` so unsending a message awaits only its own harvest up to 3s).
- [x] Upgrade `GroupDiscoveryService` to dynamic sidebar scrolling (up to 12 passes, stopping after 2 empty passes) and `isGroup` tagging.

### Task 6: Masked Admin Password API, Clean Cache Clear & UI Upgrades
**Files:**
- Modify: `src/server/app-server.ts`, `src/ui/api.ts`, `src/ui/views/LogsSettingsView.tsx`, `src/ui/views/GroupsView.tsx`
- Test: `tests/server/app-server.test.ts`, `tests/e2e/qa-test-plan.e2e.test.ts`

- [x] Use `cacheCleaner.clearAllNow()` in `POST /api/cache/clear`.
- [x] Mask `adminPassword` in `GET /api/settings`, support `clearAdminPassword` / partial updates without wiping existing password, and report `requiresRestartForRemoteBind` when setting a password while bound to `127.0.0.1`.
- [x] Add **"Chỉ Nhóm chat"** filter on `GroupsView.tsx` and masked password / restart hint UX on `LogsSettingsView.tsx`.
- [x] Run full `npm run build && npm test`, commit cleanly, and restart live background daemon on `http://127.0.0.1:3789`.
