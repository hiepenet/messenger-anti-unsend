# Phase 1: System Optimization & Extensible Bot Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce 24/7 VPS RAM/CPU overhead, eliminate long-running memory/disk leaks, wire structured file logging, introduce an extensible `BotCommandRouter`, and enable per-group feature toggles (`antiUnsendEnabled`, `botCommandsEnabled`).

**Architecture:** Preserve 100% backwards compatibility with existing SQLite databases (`data/app.db`), REST endpoints, and all 180 passing tests. Add non-destructive `ALTER TABLE` columns to `groups`, narrow Playwright route interception to avoid global IPC overhead, cache hot DOM/DB lookups, recycle idle long-lived tabs safely, and decouple chat commands into `src/bot/command-router.ts`.

**Tech Stack:** Node.js 22 ESM, TypeScript strict, Playwright Chromium, `better-sqlite3`, Fastify 5, React 19 + Tailwind CSS v4, Vitest.

## Global Constraints
- 100% backwards-compatible with existing `data/app.db` (non-destructive `ALTER TABLE` with default `1`).
- Never modify or pollute `D:\messenger-anti-unsend\data\` during tests.
- All existing 180 tests must continue passing; every new behavior requires a RED->GREEN TDD test.
- Production build (`npm run build`: `vite build` + `tsc -p tsconfig.server.json`) must exit 0.

## Review Focus
1. **Settings cache staleness / mutation safety:** `AppDatabase.getSettings()` must return a shallow copy so external mutation never corrupts the in-memory cache, and `updateSettings()` must refresh the cache atomically.
2. **WAL checkpoint safety on `:memory:` DBs:** `checkpointWal()` must no-op cleanly without error on in-memory SQLite databases used in tests.
3. **Rolling tab recycle safety:** Never recycle a tab while `activeHarvestCount > 0` or recently active (`now - lastActivityAt < tabIdleBeforeRecycleMs`), and recycle at most 1 tab per watchdog tick.
4. **Per-group feature toggle isolation:** Disabling `antiUnsendEnabled` on Group A must still cache messages and allow `/event` commands in Group A, while keeping anti-unsend active on Group B; disabling `botCommandsEnabled` on Group A must ignore `/event` in Group A while keeping anti-unsend active.
5. **Backward-compatible `PATCH /api/groups/:threadId`:** Calling `PATCH` with `{ isMonitored: true }` works identically to before, while `{ antiUnsendEnabled: false }` or `{ botCommandsEnabled: false }` updates flags without needlessly triggering `watcherPool.syncTabs()`.

---

### Task 1: SQLite Settings Cache, Per-Group Feature Flags, `event_deliveries` Pruning & WAL Checkpoint
**Files:**
- Modify: `src/shared/types.ts`
- Modify: `src/storage/database.ts`
- Modify: `src/storage/cache-cleaner.ts`
- Test: `tests/storage/database.test.ts`, `tests/storage/cache-cleaner.test.ts`

### Task 2: Chromium Headless RAM/CPU Optimization & DOM Probe Hot-Path Caching
**Files:**
- Modify: `src/messenger/session-manager.ts`
- Modify: `src/messenger/dom-probe.ts`
- Test: `tests/messenger/dom-probe.test.ts`, `tests/messenger/session-and-pool.test.ts`

### Task 3: Watchdog Scroll Container Cache, Rolling Tab Recycle, Per-Group `antiUnsendEnabled` & Logger Wiring
**Files:**
- Modify: `src/messenger/group-watcher-pool.ts`
- Modify: `src/messenger/group-discovery.ts`
- Modify: `src/core/event-scheduler.ts`
- Test: `tests/messenger/session-and-pool.test.ts`

### Task 4: Extensible `BotCommandRouter` & `/event` Plugin Handler
**Files:**
- Create: `src/bot/types.ts`
- Create: `src/bot/command-router.ts`
- Create: `src/bot/commands/event-command-handler.ts`
- Modify: `src/index.ts`
- Test: `tests/bot/command-router.test.ts`

### Task 5: Per-Group Feature Toggles REST API & Dashboard UI + Full Verification
**Files:**
- Modify: `src/server/app-server.ts`
- Modify: `src/ui/api.ts`
- Modify: `src/ui/App.tsx`
- Modify: `src/ui/views/GroupsView.tsx`
- Test: `tests/server/app-server.test.ts`
