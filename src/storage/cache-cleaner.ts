import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppLogger } from '../shared/types.js';
import type { AppDatabase } from './database.js';

export const DEFAULT_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
export const MAX_CACHED_MESSAGES_ROWS = 3000;
export const MAX_UNSEND_LOGS_ROWS = 1000;
export const MAX_EVENT_DELIVERIES_ROWS = 2000;
export const OPPORTUNISTIC_INSERT_THRESHOLD = 200;

const STARTUP_CLEANUP_DELAY_MS = 10_000;
const DEFAULT_OPPORTUNISTIC_DEBOUNCE_MS = 2 * 60 * 1000;
const UNSEND_LOG_RETENTION_MS = 7 * 24 * 3600_000;
const EVENT_DELIVERY_RETENTION_MS = 30 * 24 * 3600_000;
const COMPLETED_ONCE_EVENT_BLOB_RETENTION_MS = 7 * 24 * 3600_000;
const QUOTA_WATERMARK_RATIO = 0.8;

export interface CacheCleanerOptions {
  maxCachedMessagesRows?: number;
  maxUnsendLogsRows?: number;
  maxEventDeliveriesRows?: number;
  opportunisticThreshold?: number;
  opportunisticDebounceMs?: number;
  logger?: AppLogger;
}

export interface CleanupResult {
  deletedMessages: number;
  freedBytes: number;
  prunedLogs: number;
  prunedEventDeliveries: number;
  prunedEventBlobs: number;
}

export class CacheCleaner {
  private readonly db: AppDatabase;
  private readonly mediaCacheDir: string;
  private readonly maxCachedMessagesRows: number;
  private readonly maxUnsendLogsRows: number;
  private readonly maxEventDeliveriesRows: number;
  private readonly opportunisticThreshold: number;
  private readonly opportunisticDebounceMs: number;
  private readonly logger?: AppLogger;

  private timer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private opportunisticTimer: ReturnType<typeof setTimeout> | null = null;
  private insertsSinceCleanup = 0;
  private hasRunCleanup = false;
  private lastCleanupAtMs = 0;
  private activeCleanup: Promise<CleanupResult> | null = null;
  private readonly pendingRuns = new Set<Promise<unknown>>();

  constructor(db: AppDatabase, mediaCacheDir: string, options: CacheCleanerOptions = {}) {
    this.db = db;
    this.mediaCacheDir = path.resolve(mediaCacheDir);
    this.maxCachedMessagesRows = options.maxCachedMessagesRows ?? MAX_CACHED_MESSAGES_ROWS;
    this.maxUnsendLogsRows = options.maxUnsendLogsRows ?? MAX_UNSEND_LOGS_ROWS;
    this.maxEventDeliveriesRows = options.maxEventDeliveriesRows ?? MAX_EVENT_DELIVERIES_ROWS;
    this.opportunisticThreshold = options.opportunisticThreshold ?? OPPORTUNISTIC_INSERT_THRESHOLD;
    this.opportunisticDebounceMs = options.opportunisticDebounceMs ?? DEFAULT_OPPORTUNISTIC_DEBOUNCE_MS;
    this.logger = options.logger;
  }

  notifyMessageCached(): void {
    this.insertsSinceCleanup += 1;
    if (this.insertsSinceCleanup < this.opportunisticThreshold) {
      return;
    }
    if (this.opportunisticTimer !== null) {
      return;
    }

    const elapsedMs = this.hasRunCleanup
      ? Math.max(0, Date.now() - this.lastCleanupAtMs)
      : this.opportunisticDebounceMs;
    const delayMs = Math.max(0, this.opportunisticDebounceMs - elapsedMs);

    this.opportunisticTimer = setTimeout(() => {
      this.opportunisticTimer = null;
      void this.runCleanupNow().catch((err) => {
        this.logger?.warn('Opportunistic cache cleanup failed', err);
      });
    }, delayMs);
    this.opportunisticTimer.unref?.();
  }

  async runCleanupNow(nowMs = Date.now()): Promise<CleanupResult> {
    return this.serializedRun(() => this.executeCleanup(nowMs));
  }

  async clearAllNow(nowMs = Date.now()): Promise<CleanupResult> {
    return this.serializedRun(async () => {
      this.insertsSinceCleanup = 0;
      const remaining = await this.db.listCachedMessagesOldestFirst();
      const allIds = remaining.map((item) => item.localMsgId);
      const allFilePaths = await this.db.deleteCachedMessages(allIds);
      const freedBytes = await this.removeFilesAndEmptyDirs(allFilePaths);

      await this.pruneEmptyTreeUnderRoot();

      const maintenance = await this.runRetentionAndMaintenance(nowMs);
      this.hasRunCleanup = true;
      this.lastCleanupAtMs = Date.now();

      return {
        deletedMessages: allIds.length,
        freedBytes,
        ...maintenance
      };
    });
  }

  async getCacheStats(): Promise<{ totalBytes: number; messageCount: number }> {
    return this.db.getCacheAggregateStats();
  }

  start(intervalMs = DEFAULT_CLEANUP_INTERVAL_MS): void {
    this.stop();

    if (intervalMs >= STARTUP_CLEANUP_DELAY_MS) {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null;
        void this.runCleanupNow().catch((err) => {
          this.logger?.warn('Startup cache cleanup failed', err);
        });
      }, STARTUP_CLEANUP_DELAY_MS);
      this.startupTimer.unref?.();
    }

    this.timer = setInterval(() => {
      void this.runCleanupNow().catch((err) => {
        this.logger?.warn('Periodic cache cleanup failed', err);
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.startupTimer !== null) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.opportunisticTimer !== null) {
      clearTimeout(this.opportunisticTimer);
      this.opportunisticTimer = null;
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.pendingRuns.size > 0) {
      await Promise.allSettled([...this.pendingRuns]);
    }
  }

  private serializedRun(fn: () => Promise<CleanupResult>): Promise<CleanupResult> {
    const runPromise = (async () => {
      while (this.activeCleanup !== null) {
        try {
          await this.activeCleanup;
        } catch {
          // Previous run failed; proceed cleanly with next cleanup run
        }
      }

      const promise = fn();
      this.activeCleanup = promise;
      try {
        return await promise;
      } finally {
        if (this.activeCleanup === promise) {
          this.activeCleanup = null;
        }
      }
    })();

    this.pendingRuns.add(runPromise);
    return runPromise.finally(() => {
      this.pendingRuns.delete(runPromise);
    });
  }

  private async executeCleanup(nowMs: number): Promise<CleanupResult> {
    this.insertsSinceCleanup = 0;

    const settings = this.db.getSettings();
    const ttlMs = Math.max(0, settings.cacheTtlHours) * 3600_000;
    const ttlCutoffMs = nowMs - ttlMs;

    const expiredIds = await this.db.listExpiredMessageIds(ttlCutoffMs);
    const expiredFilePaths = await this.db.deleteCachedMessages(expiredIds);

    const excessResult = await this.db.pruneExcessCachedMessages(this.maxCachedMessagesRows);

    const maxBytes = Math.max(0, settings.maxCacheSizeMb) * 1024 * 1024;
    const stats = await this.db.getCacheAggregateStats();

    const evictedIds: string[] = [];
    if (stats.totalBytes > maxBytes) {
      const remaining = await this.db.listCachedMessagesOldestFirst();
      let currentBytes = remaining.reduce((sum, item) => sum + item.totalBytes, 0);
      if (currentBytes > maxBytes) {
        const targetBytes = Math.floor(maxBytes * QUOTA_WATERMARK_RATIO);
        for (const item of remaining) {
          if (currentBytes <= targetBytes) break;
          if (item.totalBytes === 0 && maxBytes > 0) continue;
          evictedIds.push(item.localMsgId);
          currentBytes -= item.totalBytes;
        }
      }
    }

    const evictedFilePaths = await this.db.deleteCachedMessages(evictedIds);

    const deletedMessages = expiredIds.length + excessResult.deletedCount + evictedIds.length;
    const allFilePaths = [...expiredFilePaths, ...excessResult.filePaths, ...evictedFilePaths];
    const freedBytes = await this.removeFilesAndEmptyDirs(allFilePaths);

    const maintenance = await this.runRetentionAndMaintenance(nowMs);
    this.hasRunCleanup = true;
    this.lastCleanupAtMs = Date.now();

    return {
      deletedMessages,
      freedBytes,
      ...maintenance
    };
  }

  private async runRetentionAndMaintenance(
    nowMs: number
  ): Promise<Pick<CleanupResult, 'prunedLogs' | 'prunedEventDeliveries' | 'prunedEventBlobs'>> {
    const prunedLogs = await this.db.pruneUnsendLogs(
      nowMs - UNSEND_LOG_RETENTION_MS,
      this.maxUnsendLogsRows
    );
    const prunedEventDeliveries = await this.db.pruneEventDeliveries(
      nowMs - EVENT_DELIVERY_RETENTION_MS,
      this.maxEventDeliveriesRows
    );
    const prunedEventBlobs = await this.db.pruneCompletedOnceEventBlobs(
      nowMs - COMPLETED_ONCE_EVENT_BLOB_RETENTION_MS
    );

    await this.db.checkpointWal();

    return {
      prunedLogs,
      prunedEventDeliveries,
      prunedEventBlobs
    };
  }

  private async removeFilesAndEmptyDirs(filePaths: string[]): Promise<number> {
    let freedBytes = 0;
    const candidateDirs = new Set<string>();

    for (const rawPath of new Set(filePaths)) {
      const absFile = path.resolve(rawPath);
      candidateDirs.add(path.dirname(absFile));
      try {
        const st = await fs.stat(absFile);
        await fs.unlink(absFile);
        freedBytes += st.size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          // Best-effort file removal if file is temporarily inaccessible
        }
      }
    }

    for (const startDir of candidateDirs) {
      await this.pruneEmptyParentDirs(startDir);
    }

    return freedBytes;
  }

  private async pruneEmptyTreeUnderRoot(dirPath: string = this.mediaCacheDir): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const childPath = path.join(dirPath, entry.name);
        await this.pruneEmptyTreeUnderRoot(childPath);
        await this.pruneEmptyParentDirs(childPath);
      }
    }
  }

  private async pruneEmptyParentDirs(startDir: string): Promise<void> {
    let current = path.resolve(startDir);
    while (this.isStrictSubPath(current)) {
      try {
        const entries = await fs.readdir(current);
        if (entries.length > 0) {
          break;
        }
        await fs.rmdir(current);
        current = path.dirname(current);
      } catch {
        break;
      }
    }
  }

  private isStrictSubPath(candidateDir: string): boolean {
    const rel = path.relative(this.mediaCacheDir, candidateDir);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  }
}
