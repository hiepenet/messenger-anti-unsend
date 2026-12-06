import type { BrowserContext, Page } from 'playwright';
import type { AppLogger, GroupRecord } from '../shared/types.js';
import type { AppDatabase } from '../storage/database.js';
import { isAuthOrCheckpointUrl } from './session-manager.js';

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

interface RawDiscoveredLink {
  href: string;
  name: string;
  avatarUrl: string | null;
  isGroup?: boolean;
}

export interface GroupScanSummary {
  discoveredCount: number;
  groupCount: number;
  pageUrl: string;
}

export class GroupDiscoveryService {
  private lastScanSummary: GroupScanSummary = {
    discoveredCount: 0,
    groupCount: 0,
    pageUrl: ''
  };

  constructor(
    private readonly db: AppDatabase,
    private readonly logger?: AppLogger
  ) {}

  getLastScanSummary(): GroupScanSummary {
    return { ...this.lastScanSummary };
  }

  addManualGroupUrl(rawUrl: string, customName?: string): GroupRecord {
    const parsed = parseMessengerGroupUrl(rawUrl);
    if (!parsed) {
      throw new Error(`Invalid Messenger group URL: ${rawUrl}`);
    }

    const existing = this.db.listGroups().find((g) => g.threadId === parsed.threadId);
    const trimmedName = customName?.trim() ?? '';
    const resolvedName = trimmedName || existing?.name || `Nhóm ${parsed.threadId}`;

    const allGroups = this.db.upsertGroups([
      {
        threadId: parsed.threadId,
        threadUrl: parsed.threadUrl,
        name: resolvedName,
        avatarUrl: existing?.avatarUrl ?? null
      }
    ]);

    const saved = allGroups.find((g) => g.threadId === parsed.threadId);
    if (!saved) {
      throw new Error(`Failed to persist group ${parsed.threadId}`);
    }
    return saved;
  }

  async scanGroupsFromPage(page: Page): Promise<GroupRecord[]> {
    const initialUrl = page.url();
    if (isAuthOrCheckpointUrl(initialUrl)) {
      throw new Error(
        'Phiên Facebook chưa đăng nhập hoặc bị yêu cầu xác minh (login/checkpoint). Hãy mở trình duyệt đăng nhập lại trước khi quét nhóm.'
      );
    }

    const collected: RawDiscoveredLink[] = [];

    // Pass 1: Always scan the active sidebar first so we never lose threads if a filter tab fails or shows a subset
    await this.scrollSidebarAndCollect(page, collected, false);

    // Pass 2: Safely click an in-sidebar "Nhóm"/"Groups" filter chip (never top Facebook banner links)
    // to tag group chats explicitly and catch additional groups filtered further down
    const clickedGroupsTab = await this.trySwitchToGroupsFilter(page);
    if (clickedGroupsTab) {
      const postClickUrl = page.url();
      const navigatedAwayToFbGroups = /\/groups(?:\/|$)/i.test(
        (() => {
          try {
            return new URL(postClickUrl).pathname;
          } catch {
            return postClickUrl;
          }
        })()
      );
      if (!isAuthOrCheckpointUrl(postClickUrl) && !navigatedAwayToFbGroups) {
        await this.scrollSidebarAndCollect(page, collected, true);
      }
    }

    // Pass 3: Merge inbox threads from Messenger's SSR ScheduledServerJS deleteThenInsertThread payload
    // so scanning succeeds reliably even if LightSpeed's DOM sidebar stalls on loading glimmer
    const ssrThreads = await this.extractSsrThreadsFromPage(page);
    if (ssrThreads.length > 0) {
      collected.push(...ssrThreads);
    }

    const pageOrigin = (() => {
      try {
        return new URL(initialUrl || page.url()).origin;
      } catch {
        return '';
      }
    })();

    const byThreadId = new Map<
      string,
      Pick<GroupRecord, 'threadId' | 'threadUrl' | 'name' | 'avatarUrl' | 'isGroup'>
    >();

    for (const item of collected) {
      const normalizedCandidate = this.resolveLinkForParsing(item.href, pageOrigin);
      const parsed = normalizedCandidate ? parseMessengerGroupUrl(normalizedCandidate) : null;
      if (!parsed) {
        continue;
      }

      const cleanName = item.name.trim() || `Nhóm ${parsed.threadId}`;
      const existing = byThreadId.get(parsed.threadId);
      if (!existing) {
        byThreadId.set(parsed.threadId, {
          threadId: parsed.threadId,
          threadUrl: parsed.threadUrl,
          name: cleanName,
          avatarUrl: item.avatarUrl,
          isGroup: item.isGroup
        });
      } else {
        if (parsed.threadUrl.includes('/e2ee/t/')) {
          existing.threadUrl = parsed.threadUrl;
        }
        if (existing.name === `Nhóm ${parsed.threadId}` && cleanName !== existing.name) {
          existing.name = cleanName;
        }
        if (!existing.avatarUrl && item.avatarUrl) {
          existing.avatarUrl = item.avatarUrl;
        }
        if (item.isGroup === true) {
          existing.isGroup = true;
        } else if (item.isGroup === false && existing.isGroup === undefined) {
          existing.isGroup = false;
        }
      }
    }

    const discoveredValues = Array.from(byThreadId.values());
    this.lastScanSummary = {
      discoveredCount: discoveredValues.length,
      groupCount: discoveredValues.filter((g) => g.isGroup !== false).length,
      pageUrl: initialUrl || page.url()
    };
    this.logger?.info('Completed Messenger group scan', this.lastScanSummary);

    if (byThreadId.size === 0) {
      return this.db.listGroups();
    }

    return this.db.upsertGroups(discoveredValues);
  }

  async scanGroups(
    context: BrowserContext,
    messengerUrl: string = 'https://www.messenger.com/'
  ): Promise<GroupRecord[]> {
    const page = await context.newPage();
    try {
      await page.bringToFront().catch(() => {});
      await page.goto(messengerUrl, { waitUntil: 'domcontentloaded' });
      if (isAuthOrCheckpointUrl(page.url())) {
        throw new Error(
          'Phiên Facebook chưa đăng nhập hoặc bị yêu cầu xác minh (login/checkpoint). Hãy mở trình duyệt đăng nhập lại trước khi quét nhóm.'
        );
      }

      await page
        .waitForFunction(
          () =>
            Array.from(document.querySelectorAll('a[href*="/t/"]')).some(
              (a) =>
                /\/t\/\d+/.test((a.getAttribute('href') ?? '').trim()) &&
                a.closest('[role="main"], [role="banner"], header') === null
            ),
          undefined,
          { timeout: 10_000 }
        )
        .catch(() => {});

      if (isAuthOrCheckpointUrl(page.url())) {
        throw new Error(
          'Phiên Facebook chưa đăng nhập hoặc bị yêu cầu xác minh (login/checkpoint). Hãy mở trình duyệt đăng nhập lại trước khi quét nhóm.'
        );
      }

      // Give React/Relay sidebar a brief window after the first real thread link mounts so the full list renders
      await page
        .waitForFunction(
          () => {
            const links = Array.from(document.querySelectorAll('a[href*="/t/"]')).filter(
              (a) =>
                /\/t\/\d+/.test((a.getAttribute('href') ?? '').trim()) &&
                a.closest('[role="main"], [role="banner"], header') === null
            );
            const uniq = new Set(links.map((a) => (a.getAttribute('href') ?? '').trim()).filter(Boolean));
            return uniq.size >= 2;
          },
          undefined,
          { timeout: 1_500 }
        )
        .catch(() => {});

      return await this.scanGroupsFromPage(page);
    } finally {
      await page.close().catch(() => {});
    }
  }

  private resolveLinkForParsing(rawHref: string, pageOrigin: string): string | null {
    const trimmed = rawHref.trim();
    if (!trimmed) {
      return null;
    }
    if (trimmed.startsWith('/')) {
      if (/^\/messages\//i.test(trimmed)) {
        return `https://www.facebook.com${trimmed}`;
      }
      return `https://www.messenger.com${trimmed}`;
    }
    if (pageOrigin && trimmed.startsWith(pageOrigin)) {
      try {
        const u = new URL(trimmed);
        const host = u.hostname.toLowerCase();
        if (FACEBOOK_HOSTS.has(host) || MESSENGER_HOSTS.has(host)) {
          return trimmed;
        }
        if (/^\/messages\//i.test(u.pathname)) {
          return `https://www.facebook.com${u.pathname}${u.search}`;
        }
        return `https://www.messenger.com${u.pathname}${u.search}`;
      } catch {
        return null;
      }
    }
    return trimmed;
  }

  private async trySwitchToGroupsFilter(page: Page): Promise<boolean> {
    try {
      const switched = await page.evaluate(() => {
        const groupsTabRe = /^(?:nhóm|groups|đoạn chat nhóm|group chats)$/i;
        const disallowedHrefRe = /\/(?:groups|communities|marketplace|watch|gaming|friends|home|feed|pages|events|reel|reels|stories|notifications|bookmarks|login|checkpoint)(?:\/|\?|$)/i;

        const candidates = Array.from(
          document.querySelectorAll('[role="tab"], [role="radio"], [role="button"], button')
        ).filter((el) => {
          if (el.closest('[role="main"], [role="banner"], header') !== null) {
            return false;
          }
          // Never click navigation links that leave the chat sidebar (e.g., Facebook Groups or Communities links)
          const anchor = el.tagName === 'A' ? el : el.closest('a[href]');
          if (anchor) {
            const href = (anchor.getAttribute('href') ?? '').trim();
            if (href && href !== '#' && (!href.startsWith('#') || disallowedHrefRe.test(href))) {
              return false;
            }
          }
          return true;
        });

        for (const el of candidates) {
          const text = (el.textContent ?? '').trim();
          const aria = (el.getAttribute('aria-label') ?? '').trim();
          if (groupsTabRe.test(text) || groupsTabRe.test(aria)) {
            (el as HTMLElement).click();
            return true;
          }
        }
        return false;
      });
      if (switched) {
        await page.waitForTimeout(700);
      }
      return switched;
    } catch {
      return false;
    }
  }

  private async scrollSidebarAndCollect(
    page: Page,
    sink: RawDiscoveredLink[],
    fromGroupsTab: boolean
  ): Promise<void> {
    const maxPasses = 15;
    const seenHrefs = new Set<string>();
    let stalePasses = 0;

    for (let pass = 0; pass < maxPasses; pass++) {
      const batch = await page
        .evaluate((forceGroupFlag) => {
          const isValidSidebarAnchor = (a: Element): boolean =>
            /\/t\/\d+/.test((a.getAttribute('href') ?? '').trim()) &&
            a.closest('[role="main"], [role="banner"], header') === null;
          const groupAriaPrefixRe = /^(?:nhóm chat|group chat)\s*:/i;

          const pickBestThreadScope = (): Element => {
            const containers = Array.from(
              document.querySelectorAll('[role="grid"], [role="navigation"], [role="list"]')
            ).filter(
              (c) =>
                !c.matches('[role="banner"], header, [role="main"]') &&
                c.closest('[role="main"], [role="banner"], header') === null
            );

            let best: Element | null = null;
            let bestUniqueCount = 0;
            let bestIsGrid = false;
            let bestSize = Number.POSITIVE_INFINITY;

            for (const c of containers) {
              const links = Array.from(c.querySelectorAll('a[href*="/t/"]')).filter(isValidSidebarAnchor);
              const uniq = new Set(links.map((a) => (a.getAttribute('href') ?? '').trim()).filter(Boolean));
              if (uniq.size === 0) continue;
              const isGrid = c.getAttribute('role') === 'grid';
              const size = c.querySelectorAll('*').length;
              if (
                uniq.size > bestUniqueCount ||
                (uniq.size === bestUniqueCount && isGrid && !bestIsGrid) ||
                (uniq.size === bestUniqueCount && isGrid === bestIsGrid && size < bestSize)
              ) {
                best = c;
                bestUniqueCount = uniq.size;
                bestIsGrid = isGrid;
                bestSize = size;
              }
            }

            if (best && bestUniqueCount >= 2) {
              return best;
            }
            const bodyLinks = Array.from(document.querySelectorAll('a[href*="/t/"]')).filter(
              isValidSidebarAnchor
            );
            const bodyUniq = new Set(
              bodyLinks.map((a) => (a.getAttribute('href') ?? '').trim()).filter(Boolean)
            );
            if (bodyUniq.size > bestUniqueCount) {
              return document.body;
            }
            return best ?? document.body;
          };

          const scope = pickBestThreadScope();
          const anchors = Array.from(scope.querySelectorAll('a[href*="/t/"]')).filter(
            isValidSidebarAnchor
          );
          const results: Array<{
            href: string;
            name: string;
            avatarUrl: string | null;
            isGroup?: boolean;
          }> = [];

          const detectFiberIsGroup = (el: Element): boolean | undefined => {
            const ownKeys = Object.keys(el);
            const fk = ownKeys.find(
              (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
            );
            if (!fk) return undefined;
            let cur = (el as unknown as Record<string, unknown>)[fk] as
              | { memoizedProps?: Record<string, unknown>; return?: unknown }
              | null
              | undefined;
            let depth = 0;
            while (cur && typeof cur === 'object' && depth < 24) {
              const props = cur.memoizedProps;
              const thread = (props?.thread ??
                props?.threadSummary ??
                props?.item ??
                props?.rowData ??
                props?.threadData) as Record<string, unknown> | undefined;

              const boolFlag =
                thread?.isGroupThread ??
                thread?.is_group_thread ??
                props?.isGroupThread ??
                props?.isGroup;
              if (typeof boolFlag === 'boolean') {
                return boolFlag;
              }

              const tt =
                thread?.threadType ??
                thread?.thread_type ??
                props?.threadType ??
                props?.thread_type;
              if (tt !== undefined && tt !== null) {
                if (typeof tt === 'number') {
                  if (tt === 1) return false;
                  if (tt === 2 || tt === 16 || tt === 18) return true;
                } else if (Array.isArray(tt) && tt.length === 2 && typeof tt[1] === 'number') {
                  if (tt[1] === 1) return false;
                  if (tt[1] === 2 || tt[1] === 16 || tt[1] === 18) return true;
                } else if (typeof tt === 'string') {
                  if (/one_to_one|single/i.test(tt)) return false;
                  if (/group|community/i.test(tt)) return true;
                }
              }

              const participantsEdges = (
                thread?.participants as { edges?: unknown[]; nodes?: unknown[] } | undefined
              )?.edges;
              const participantsNodes = (
                thread?.all_participants as { nodes?: unknown[] } | undefined
              )?.nodes;
              const pLen = Array.isArray(participantsEdges)
                ? participantsEdges.length
                : Array.isArray(participantsNodes)
                  ? participantsNodes.length
                  : null;
              if (typeof pLen === 'number' && pLen > 0) {
                if (pLen > 2) return true;
                if (pLen === 2) return false;
              }

              cur = cur.return as typeof cur;
              depth++;
            }
            return undefined;
          };

          const hasGroupAriaConvention = anchors.some((a) =>
            groupAriaPrefixRe.test((a.getAttribute('aria-label') ?? '').trim())
          );

          for (const a of anchors) {
            if (
              a.getAttribute('data-is-group') === 'false' ||
              a.getAttribute('data-group-thread') === 'false' ||
              a.getAttribute('data-thread-type') === 'one_to_one'
            ) {
              continue;
            }

            const href = (a.getAttribute('href') ?? '').trim();
            if (!href) {
              continue;
            }

            let name = (a.getAttribute('data-group-name') ?? '').trim();
            if (!name) {
              const dirAutoEls = Array.from(a.querySelectorAll('[dir="auto"]'));
              for (const el of dirAutoEls) {
                const txt = (el.textContent ?? '').trim();
                if (txt) {
                  name = txt;
                  break;
                }
              }
            }
            if (!name) {
              const aria = (a.getAttribute('aria-label') ?? '').trim();
              if (aria && !/^(?:đoạn chat|chats?)$/i.test(aria)) {
                name = aria;
              }
            }
            if (!name) {
              const firstLine = (a.textContent ?? '')
                .split('\n')
                .map((s) => s.trim())
                .find(Boolean);
              name = firstLine ?? '';
            }

            let avatarUrl: string | null = null;
            const nonEmojiImgs = Array.from(a.querySelectorAll('img:not([data-emoji])'));
            const svgImgs = Array.from(a.querySelectorAll('svg image'));
            const img = nonEmojiImgs[0];
            if (img) {
              const rawSrc = (img.getAttribute('src') ?? '').trim();
              if (rawSrc) {
                try {
                  avatarUrl = new URL(rawSrc, window.location.href).href;
                } catch {
                  avatarUrl = rawSrc;
                }
              }
            }
            if (!avatarUrl && svgImgs[0]) {
              const svgImg = svgImgs[0];
              const svgHref =
                svgImg.getAttribute('href')?.trim() ||
                svgImg.getAttribute('xlink:href')?.trim() ||
                '';
              if (svgHref) {
                try {
                  avatarUrl = new URL(svgHref, window.location.href).href;
                } catch {
                  avatarUrl = svgHref;
                }
              }
            }

            const rawAria = (a.getAttribute('aria-label') ?? '').trim();
            let isGroup: boolean | undefined = forceGroupFlag ? true : undefined;
            if (isGroup === undefined) {
              if (
                a.getAttribute('data-is-group') === 'true' ||
                a.getAttribute('data-group-thread') === 'true' ||
                groupAriaPrefixRe.test(rawAria)
              ) {
                isGroup = true;
              } else {
                const fiberGroup = detectFiberIsGroup(a);
                if (fiberGroup !== undefined) {
                  isGroup = fiberGroup;
                } else if (nonEmojiImgs.length >= 2 || svgImgs.length >= 2 || name.includes(',')) {
                  isGroup = true;
                } else if (hasGroupAriaConvention) {
                  isGroup = false;
                }
              }
            }

            results.push({ href, name, avatarUrl, isGroup });
          }

          return results;
        }, fromGroupsTab)
        .catch(() => [] as RawDiscoveredLink[]);

      let addedThisPass = 0;
      for (const item of batch) {
        if (!seenHrefs.has(item.href)) {
          seenHrefs.add(item.href);
          addedThisPass++;
        }
      }
      sink.push(...batch);

      if (addedThisPass === 0) {
        stalePasses++;
        if (stalePasses >= 2) {
          break;
        }
      } else {
        stalePasses = 0;
      }

      const scrolled = await page
        .evaluate(() => {
          const isValidSidebarAnchor = (a: Element): boolean =>
            /\/t\/\d+/.test((a.getAttribute('href') ?? '').trim()) &&
            a.closest('[role="main"], [role="banner"], header') === null;

          const containers = Array.from(
            document.querySelectorAll('[role="grid"], [role="navigation"], [role="list"]')
          ).filter(
            (c) =>
              !c.matches('[role="banner"], header, [role="main"]') &&
              c.closest('[role="main"], [role="banner"], header') === null
          );

          let scope: Element | null = null;
          let bestUniqueCount = 0;
          for (const c of containers) {
            const links = Array.from(c.querySelectorAll('a[href*="/t/"]')).filter(isValidSidebarAnchor);
            const uniq = new Set(links.map((a) => (a.getAttribute('href') ?? '').trim()).filter(Boolean));
            if (uniq.size > bestUniqueCount) {
              bestUniqueCount = uniq.size;
              scope = c;
            }
          }
          if (!scope) return false;

          const candidates: Element[] = [];
          const seen = new Set<Element>();
          const pushUnique = (el: Element | null) => {
            if (el && el !== document.body && el !== document.documentElement && !seen.has(el)) {
              seen.add(el);
              candidates.push(el);
            }
          };

          // 1. Walk UP from the first thread anchor inside scope (in FB/Messenger Comet, scrollable div often wraps role="grid")
          const firstAnchor = Array.from(scope.querySelectorAll('a[href*="/t/"]')).find(
            isValidSidebarAnchor
          );
          let cur: Element | null = firstAnchor?.parentElement ?? scope;
          while (cur && cur !== document.body && cur !== document.documentElement) {
            pushUnique(cur);
            cur = cur.parentElement;
          }

          // 2. Also inspect scope itself and descendant divs
          pushUnique(scope);
          for (const div of Array.from(scope.querySelectorAll('div'))) {
            pushUnique(div);
          }

          for (const el of candidates) {
            if (el.scrollHeight > el.clientHeight + 20) {
              const before = el.scrollTop;
              const step = Math.max(Math.round(el.clientHeight * 0.85), 400);
              el.scrollTop = Math.min(el.scrollHeight, before + step);
              if (el.scrollTop > before) {
                return true;
              }
            }
          }
          return false;
        })
        .catch(() => false);

      if (!scrolled) {
        break;
      }
      await page.waitForTimeout(400);
    }
  }

  private async extractSsrThreadsFromPage(page: Page): Promise<RawDiscoveredLink[]> {
    try {
      return await page.evaluate(() => {
        const unwrapI64 = (v: unknown): string | null => {
          if (typeof v === 'string' || typeof v === 'number') {
            return String(v);
          }
          if (Array.isArray(v) && v.length === 2 && v[0] === 19) {
            return String(v[1]);
          }
          return null;
        };

        const results: Array<{
          href: string;
          name: string;
          avatarUrl: string | null;
          isGroup?: boolean;
        }> = [];
        const seen = new Set<string>();

        const parseTuplesFromSource = (src: string) => {
          const needle = '[5,"deleteThenInsertThread",';
          let pos = 0;
          while (true) {
            const idx = src.indexOf(needle, pos);
            if (idx === -1) break;
            let depth = 0;
            let inStr = false;
            let esc = false;
            let end = -1;
            const limit = Math.min(src.length, idx + 12_000);
            for (let i = idx; i < limit; i++) {
              const ch = src[i];
              if (inStr) {
                if (esc) {
                  esc = false;
                } else if (ch === '\\') {
                  esc = true;
                } else if (ch === '"') {
                  inStr = false;
                }
              } else {
                if (ch === '"') {
                  inStr = true;
                } else if (ch === '[') {
                  depth++;
                } else if (ch === ']') {
                  depth--;
                  if (depth === 0) {
                    end = i + 1;
                    break;
                  }
                }
              }
            }

            if (end !== -1) {
              try {
                const arr = JSON.parse(src.slice(idx, end)) as unknown[];
                const folderName = typeof arr[12] === 'string' ? arr[12].toLowerCase() : '';
                const threadKey = unwrapI64(arr[9]);
                const threadTypeStr = unwrapI64(arr[11]);
                const threadType = threadTypeStr !== null ? Number(threadTypeStr) : NaN;

                if (
                  folderName === 'inbox' &&
                  threadKey &&
                  /^\d{5,}$/.test(threadKey) &&
                  !seen.has(threadKey)
                ) {
                  seen.add(threadKey);
                  const isE2ee = threadType === 15 || threadType === 16;
                  let isGroup: boolean | undefined;
                  if (threadType === 1 || threadType === 15) {
                    isGroup = false;
                  } else if (threadType === 2 || threadType === 16 || threadType === 18) {
                    isGroup = true;
                  }

                  const name = typeof arr[5] === 'string' ? arr[5].trim() : '';
                  const rawPic = typeof arr[6] === 'string' ? arr[6].trim() : '';
                  const avatarUrl = /^https?:\/\//i.test(rawPic) ? rawPic : null;

                  results.push({
                    href: isE2ee ? `/e2ee/t/${threadKey}/` : `/t/${threadKey}/`,
                    name,
                    avatarUrl,
                    isGroup
                  });
                }
              } catch {
                // Ignore malformed tuple snippets
              }
            }
            pos = idx + needle.length;
          }
        };

        for (const s of Array.from(document.querySelectorAll('script'))) {
          const txt = s.textContent ?? '';
          if (!txt.includes('deleteThenInsertThread')) {
            continue;
          }
          try {
            const root = JSON.parse(txt) as unknown;
            const walk = (node: unknown) => {
              if (typeof node === 'string') {
                if (node.includes('[5,"deleteThenInsertThread",')) {
                  parseTuplesFromSource(node);
                }
              } else if (Array.isArray(node)) {
                for (const item of node) walk(item);
              } else if (node && typeof node === 'object') {
                for (const val of Object.values(node as Record<string, unknown>)) walk(val);
              }
            };
            walk(root);
          } catch {
            parseTuplesFromSource(txt);
          }
        }

        return results;
      });
    } catch {
      return [];
    }
  }
}
