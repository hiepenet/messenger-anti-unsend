import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppDatabase } from './database.js';

const DEFAULT_CLEANUP_INTERVAL_MS = 30 * 60 * 1000;
const UNSEND_LOG_RETENTION_MS = 7 * 24 * 3600_000;
const EVENT_DELIVERY_RETENTION_MS = 30 * 24 * 3600_000;
const QUOTA_WATERMARK_RATIO = 0.8;

export class CacheCleaner {
  private readonly db: AppDatabase;
  private readonly mediaCacheDir: string;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(db: AppDatabase, mediaCacheDir: string) {
    this.db = db;
    this.mediaCacheDir = path.resolve(mediaCacheDir);
  }

  async runCleanupNow(
    nowMs = Date.now()
  ): Promise<{
    deletedMessages: number;
    freedBytes: number;
    prunedLogs: number;
    prunedEventDeliveries: number;
  }> {
    const settings = this.db.getSettings();
    const ttlMs = Math.max(0, settings.cacheTtlHours) * 3600_000;
    const ttlCutoffMs = nowMs - ttlMs;

    const expiredIds = this.db.listExpiredMessageIds(ttlCutoffMs);
    const expiredFilePaths = this.db.deleteCachedMessages(expiredIds);

    const maxBytes = Math.max(0, settings.maxCacheSizeMb) * 1024 * 1024;
    const remaining = this.db.listCachedMessagesOldestFirst();
    let currentBytes = remaining.reduce((sum, item) => sum + item.totalBytes, 0);

    const evictedIds: string[] = [];
    if (currentBytes > maxBytes) {
      const targetBytes = Math.floor(maxBytes * QUOTA_WATERMARK_RATIO);
      for (const item of remaining) {
        if (currentBytes <= targetBytes) break;
        if (item.totalBytes === 0 && maxBytes > 0) continue;
        evictedIds.push(item.localMsgId);
        currentBytes -= item.totalBytes;
      }
    }

    const evictedFilePaths = this.db.deleteCachedMessages(evictedIds);

    const allDeletedIds = [...expiredIds, ...evictedIds];
    const allFilePaths = [...expiredFilePaths, ...evictedFilePaths];
    const freedBytes = await this.removeFilesAndEmptyDirs(allFilePaths);

    const logCutoffMs = nowMs - UNSEND_LOG_RETENTION_MS;
    const prunedLogs = this.db.pruneUnsendLogsOlderThan(logCutoffMs);

    const deliveryCutoffMs = nowMs - EVENT_DELIVERY_RETENTION_MS;
    const prunedEventDeliveries = this.db.pruneEventDeliveriesOlderThan(deliveryCutoffMs);

    this.db.checkpointWal();

    return {
      deletedMessages: allDeletedIds.length,
      freedBytes,
      prunedLogs,
      prunedEventDeliveries
    };
  }

  async clearAllNow(
    nowMs = Date.now()
  ): Promise<{
    deletedMessages: number;
    freedBytes: number;
    prunedLogs: number;
    prunedEventDeliveries: number;
  }> {
    const remaining = this.db.listCachedMessagesOldestFirst();
    const allIds = remaining.map((item) => item.localMsgId);
    const allFilePaths = this.db.deleteCachedMessages(allIds);
    const freedBytes = await this.removeFilesAndEmptyDirs(allFilePaths);

    await this.pruneEmptyTreeUnderRoot();

    const logCutoffMs = nowMs - UNSEND_LOG_RETENTION_MS;
    const prunedLogs = this.db.pruneUnsendLogsOlderThan(logCutoffMs);

    const deliveryCutoffMs = nowMs - EVENT_DELIVERY_RETENTION_MS;
    const prunedEventDeliveries = this.db.pruneEventDeliveriesOlderThan(deliveryCutoffMs);

    this.db.checkpointWal();

    return {
      deletedMessages: allIds.length,
      freedBytes,
      prunedLogs,
      prunedEventDeliveries
    };
  }

  async getCacheStats(): Promise<{ totalBytes: number; messageCount: number }> {
    return this.db.getCacheAggregateStats();
  }

  start(intervalMs = DEFAULT_CLEANUP_INTERVAL_MS): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.runCleanupNow().catch(() => {
        // Prevent unhandled background cleanup errors
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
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
