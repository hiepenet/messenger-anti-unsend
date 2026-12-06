import type { AppLogger, GroupRecord } from '../shared/types.js';
import type { AppDatabase } from '../storage/database.js';
import type { MessengerApiClient } from './mqtt-types.js';

const MESSENGER_HOSTS = new Set([
  'messenger.com',
  'www.messenger.com',
  'm.messenger.com',
  'web.messenger.com'
]);

const FACEBOOK_HOSTS = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'web.facebook.com',
  'mbasic.facebook.com'
]);

const NUMERIC_THREAD_ID_RE = /^\d+$/;

export function parseMessengerGroupUrl(
  rawUrl: string
): { threadId: string; threadUrl: string } | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }

  let candidateUrl = trimmed;
  if (/^(?:www\.|m\.|web\.|mbasic\.)?(?:messenger|facebook)\.com\//i.test(trimmed)) {
    candidateUrl = `https://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);

  let isE2ee = false;
  let threadId = '';

  if (MESSENGER_HOSTS.has(host)) {
    if (segments.length === 2 && segments[0].toLowerCase() === 't') {
      isE2ee = false;
      threadId = segments[1];
    } else if (
      segments.length === 3 &&
      segments[0].toLowerCase() === 'e2ee' &&
      segments[1].toLowerCase() === 't'
    ) {
      isE2ee = true;
      threadId = segments[2];
    } else if (
      segments.length === 3 &&
      segments[0].toLowerCase() === 'messages' &&
      segments[1].toLowerCase() === 't'
    ) {
      isE2ee = false;
      threadId = segments[2];
    } else if (
      segments.length === 4 &&
      segments[0].toLowerCase() === 'messages' &&
      segments[1].toLowerCase() === 'e2ee' &&
      segments[2].toLowerCase() === 't'
    ) {
      isE2ee = true;
      threadId = segments[3];
    } else {
      return null;
    }
  } else if (FACEBOOK_HOSTS.has(host)) {
    if (
      segments.length === 3 &&
      segments[0].toLowerCase() === 'messages' &&
      segments[1].toLowerCase() === 't'
    ) {
      isE2ee = false;
      threadId = segments[2];
    } else if (
      segments.length === 4 &&
      segments[0].toLowerCase() === 'messages' &&
      segments[1].toLowerCase() === 'e2ee' &&
      segments[2].toLowerCase() === 't'
    ) {
      isE2ee = true;
      threadId = segments[3];
    } else {
      return null;
    }
  } else {
    return null;
  }

  if (!NUMERIC_THREAD_ID_RE.test(threadId)) {
    return null;
  }

  return {
    threadId,
    threadUrl: isE2ee
      ? `https://www.messenger.com/e2ee/t/${threadId}`
      : `https://www.messenger.com/t/${threadId}`
  };
}

export interface GroupScanSummary {
  discoveredCount: number;
  groupCount: number;
}

export class GroupDiscoveryService {
  private lastScanSummary: GroupScanSummary = {
    discoveredCount: 0,
    groupCount: 0
  };

  constructor(
    private readonly db: AppDatabase,
    private readonly logger?: AppLogger
  ) {}

  getLastScanSummary(): GroupScanSummary {
    return { ...this.lastScanSummary };
  }

  async addManualGroupUrl(rawUrl: string, customName?: string): Promise<GroupRecord> {
    const parsed = parseMessengerGroupUrl(rawUrl);
    if (!parsed) {
      throw new Error(`Invalid Messenger group URL: ${rawUrl}`);
    }

    const existing = this.db.getGroup(parsed.threadId);
    const trimmedName = customName?.trim() ?? '';
    const resolvedName = trimmedName || existing?.name || `Nhóm ${parsed.threadId}`;

    const allGroups = await this.db.upsertGroups([
      {
        threadId: parsed.threadId,
        threadUrl: parsed.threadUrl,
        name: resolvedName,
        avatarUrl: existing?.avatarUrl ?? null,
        isGroup: existing?.isGroup
      }
    ]);

    const saved = allGroups.find((g) => g.threadId === parsed.threadId);
    if (!saved) {
      throw new Error(`Failed to persist group ${parsed.threadId}`);
    }
    return saved;
  }

  async scanGroups(client: MessengerApiClient): Promise<GroupRecord[]> {
    const threads = await client.getThreadList(50);

    const byThreadId = new Map<
      string,
      Pick<GroupRecord, 'threadId' | 'threadUrl' | 'name' | 'avatarUrl' | 'isGroup'>
    >();

    for (const thread of threads) {
      const threadId = thread.threadId.trim();
      if (!threadId) {
        continue;
      }

      const fallbackName = `Nhóm ${threadId}`;
      const cleanName = thread.name.trim() || fallbackName;
      const existing = byThreadId.get(threadId);
      if (!existing) {
        byThreadId.set(threadId, {
          threadId,
          threadUrl: `https://www.messenger.com/t/${threadId}`,
          name: cleanName,
          avatarUrl: thread.avatarUrl ?? null,
          isGroup: thread.isGroup
        });
      } else {
        if (existing.name === fallbackName && cleanName !== fallbackName) {
          existing.name = cleanName;
        }
        if (!existing.avatarUrl && thread.avatarUrl) {
          existing.avatarUrl = thread.avatarUrl;
        }
        if (thread.isGroup) {
          existing.isGroup = true;
        }
      }
    }

    const discovered = Array.from(byThreadId.values());
    this.lastScanSummary = {
      discoveredCount: discovered.length,
      groupCount: discovered.filter((g) => g.isGroup !== false).length
    };
    this.logger?.info('Completed Messenger group scan', this.lastScanSummary);

    if (discovered.length === 0) {
      return this.db.listGroups();
    }

    return this.db.upsertGroups(discovered);
  }
}
