import fs from 'node:fs';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { normalizeSenderKey, parseProfileUidFromFacebookHtml } from '../core/ignore-filter.js';
import type { AppLogger, RuntimeStatus } from '../shared/types.js';
import type { AppDatabase } from '../storage/database.js';

const AUTH_OR_CHECKPOINT_PATH_RE = /(?:^|\/)(?:login(?:\.php)?|checkpoint)(?:\/|$)/i;
const MAX_RESOLVED_PROFILE_CACHE = 500;
const HEADLESS_BLOCKED_URL_PATTERNS: ReadonlyArray<string | RegExp> = [
  /\.woff2?(?:\?|$)/i,
  /\/ajax\/bz(?:\?|$)/i,
  /\/logging_client_events/i,
  /^https?:\/\/pixel\.facebook\.com\//i
];

export function isAuthOrCheckpointUrl(rawUrl: string): boolean {
  if (!rawUrl) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return AUTH_OR_CHECKPOINT_PATH_RE.test(parsed.pathname);
  } catch {
    return AUTH_OR_CHECKPOINT_PATH_RE.test(rawUrl);
  }
}

export class SessionManager {
  private context: BrowserContext | null = null;
  private status: RuntimeStatus = 'STOPPED';
  private transitionChain: Promise<void> = Promise.resolve();
  private readonly statusListeners = new Set<(status: RuntimeStatus) => void>();
  private readonly resolvedProfileCache = new Map<string, string>();
  private closingContextIntentionally = false;

  constructor(
    private readonly profileDir: string,
    private readonly db: AppDatabase,
    onStatusChange?: (status: RuntimeStatus) => void,
    private readonly logger?: AppLogger
  ) {
    if (onStatusChange) {
      this.statusListeners.add(onStatusChange);
    }
  }

  getStatus(): RuntimeStatus {
    return this.status;
  }

  getContext(): BrowserContext | null {
    return this.context;
  }

  addStatusListener(listener: (status: RuntimeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  async openLoginWindow(targetUrl: string = 'https://www.messenger.com/'): Promise<void> {
    await this.runExclusiveTransition(async () => {
      await this.closeContextOnly();
      fs.mkdirSync(this.profileDir, { recursive: true });

      const context = await chromium.launchPersistentContext(this.profileDir, {
        headless: false,
        locale: 'vi-VN',
        acceptDownloads: true,
        args: ['--mute-audio', '--disable-blink-features=AutomationControlled']
      });

      this.context = context;
      this.setStatus('LOGIN_OPEN');
      this.logger?.info('Opened Chromium login window', { targetUrl });

      context.on('close', () => {
        if (!this.closingContextIntentionally && this.context === context) {
          this.context = null;
          if (this.status === 'LOGIN_OPEN') {
            this.setStatus('STOPPED');
          }
        }
      });

      const page = context.pages()[0] ?? (await context.newPage());
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame() && !isAuthOrCheckpointUrl(frame.url())) {
          void this.captureAndPersistBotIdentity(page);
        }
      });

      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
      if (!isAuthOrCheckpointUrl(page.url())) {
        await this.captureAndPersistBotIdentity(page);
      }
    });
  }

  async startHeadlessSession(targetUrl: string = 'https://www.messenger.com/'): Promise<boolean> {
    return this.runExclusiveTransition(async () => {
      await this.closeContextOnly();
      fs.mkdirSync(this.profileDir, { recursive: true });

      const context = await chromium.launchPersistentContext(this.profileDir, {
        headless: true,
        locale: 'vi-VN',
        viewport: { width: 900, height: 640 },
        acceptDownloads: true,
        args: [
          '--mute-audio',
          '--disable-blink-features=AutomationControlled',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          '--disable-extensions',
          '--disable-background-networking',
          '--disable-component-update',
          '--disable-features=Translate',
          '--js-flags=--max-old-space-size=256'
        ]
      });

      // Narrow URL-pattern route interception so normal HTML/JS/CSS/media never pay Node<->Chromium IPC cost
      for (const pattern of HEADLESS_BLOCKED_URL_PATTERNS) {
        await context.route(pattern, (route) => route.abort()).catch(() => {});
      }

      this.context = context;

      context.on('close', () => {
        if (!this.closingContextIntentionally && this.context === context) {
          this.context = null;
          if (this.status === 'MONITORING' || this.status === 'PAUSED') {
            this.logger?.warn('Headless Chromium context closed unexpectedly');
            this.setStatus('STOPPED');
          }
        }
      });

      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });

      const landedUrl = page.url();
      const requiresAuth =
        isAuthOrCheckpointUrl(landedUrl) || (await this.hasUnauthenticatedGateOnPage(page));

      if (requiresAuth) {
        this.logger?.warn('Headless session requires re-authentication', { landedUrl });
        await this.closeContextOnly();
        this.setStatus('AUTH_REQUIRED');
        return false;
      }

      await this.captureAndPersistBotIdentity(page);
      this.attachHeadlessAuthWatchers(context);
      const { listeningEnabled } = this.db.getSettings();
      const nextStatus: RuntimeStatus = listeningEnabled ? 'MONITORING' : 'PAUSED';
      this.setStatus(nextStatus);
      this.logger?.info('Headless session active', { status: nextStatus, landedUrl });
      return true;
    });
  }

  pauseMonitoring(): void {
    this.db.updateSettings({ listeningEnabled: false });
    if (this.status === 'MONITORING') {
      this.setStatus('PAUSED');
    }
  }

  resumeMonitoring(): void {
    this.db.updateSettings({ listeningEnabled: true });
    if (this.status === 'PAUSED' && this.context !== null) {
      this.setStatus('MONITORING');
    }
  }

  async resolveProfileSenderKey(rawInput: string): Promise<string | null> {
    const normalized = normalizeSenderKey(rawInput);
    if (!normalized) {
      return null;
    }
    if (/^[1-9]\d{4,24}$/.test(normalized)) {
      return normalized;
    }
    if (/\s/.test(normalized)) {
      return null;
    }

    const cached = this.resolvedProfileCache.get(normalized);
    if (cached) {
      return cached;
    }

    const context = this.context;
    if (!context) {
      return null;
    }

    const lookupUrl = `https://www.facebook.com/${encodeURIComponent(normalized)}`;
    let userAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    const existingPage = context.pages()[0];
    if (existingPage && !existingPage.isClosed()) {
      const ua = await existingPage.evaluate(() => navigator.userAgent).catch(() => null);
      if (ua) {
        userAgent = ua;
      }
    }

    try {
      const resp = await context.request.get(lookupUrl, {
        timeout: 10_000,
        headers: {
          'User-Agent': userAgent,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-User': '?1',
          'Upgrade-Insecure-Requests': '1'
        }
      });
      if (resp.ok()) {
        const html = await resp.text();
        const uid = parseProfileUidFromFacebookHtml(html, normalized);
        if (uid) {
          this.cacheResolvedProfile(normalized, uid);
          return uid;
        }
      }
    } catch {
      // Fall through to lightweight page fallback if direct request failed
    }

    if (this.context !== context) {
      return null;
    }

    let tmpPage: Page | null = null;
    try {
      tmpPage = await context.newPage();
      await tmpPage.goto(lookupUrl, { waitUntil: 'domcontentloaded', timeout: 10_000 });
      if (!isAuthOrCheckpointUrl(tmpPage.url())) {
        const html = await tmpPage
          .evaluate(() => document.documentElement?.innerHTML ?? '')
          .catch(() => '');
        const uid = parseProfileUidFromFacebookHtml(html, normalized);
        if (uid) {
          this.cacheResolvedProfile(normalized, uid);
          return uid;
        }
      }
    } catch {
      // Ignore offline/network errors gracefully
    } finally {
      if (tmpPage && !tmpPage.isClosed()) {
        await tmpPage.close().catch(() => {});
      }
    }

    return null;
  }

  async stop(): Promise<void> {
    await this.runExclusiveTransition(async () => {
      await this.closeContextOnly();
      this.setStatus('STOPPED');
    });
  }

  private setStatus(nextStatus: RuntimeStatus): void {
    if (this.status === nextStatus) {
      return;
    }
    this.status = nextStatus;
    for (const listener of this.statusListeners) {
      try {
        listener(nextStatus);
      } catch {
        // Keep status notification resilient against listener errors
      }
    }
  }

  private attachHeadlessAuthWatchers(context: BrowserContext): void {
    const watchPage = (page: Page) => {
      page.on('framenavigated', (frame) => {
        if (this.context !== context) {
          return;
        }
        if (frame === page.mainFrame() && isAuthOrCheckpointUrl(frame.url())) {
          this.setStatus('AUTH_REQUIRED');
        }
      });
    };

    for (const existingPage of context.pages()) {
      watchPage(existingPage);
    }
    context.on('page', watchPage);
  }

  private async hasUnauthenticatedGateOnPage(page: Page): Promise<boolean> {
    try {
      return await page.evaluate(() => {
        // Read-only DOM check: never focus, click, or modify any login/checkpoint elements
        const hasChatSurface =
          document.querySelector(
            '[data-current-user], [data-bot-name], [role="navigation"] a[href*="/t/"], [role="main"] [role="textbox"]'
          ) !== null;
        if (hasChatSurface) {
          return false;
        }
        const hasLoginOrCheckpointForm =
          document.querySelector(
            'input[name="email"], input[name="pass"], input[name="approvals_code"], form[action*="login" i], form[action*="checkpoint" i]'
          ) !== null;
        return hasLoginOrCheckpointForm;
      });
    } catch {
      return false;
    }
  }

  async refreshBotIdentityFromPage(page: Page): Promise<void> {
    await this.captureAndPersistBotIdentity(page);
  }

  private async captureAndPersistBotIdentity(page: Page): Promise<void> {
    try {
      const identity = await page.evaluate(() => {
        const RESERVED_SEGMENTS = new Set([
          'login',
          'login.php',
          'checkpoint',
          'messages',
          'settings',
          'help',
          'groups',
          'watch',
          'marketplace',
          'gaming',
          'friends',
          'notifications',
          'bookmarks',
          'reel',
          'reels',
          'stories',
          'home',
          'home.php',
          'feed',
          'pages',
          'events',
          'saved',
          'memories',
          'ads',
          'business',
          'privacy',
          'policies',
          'communities',
          't',
          'e2ee',
          'search',
          'photo',
          'video',
          'live',
          'fundraisers',
          'climate',
          'voting',
          'weather',
          'me'
        ]);
        const GENERIC_LABEL_RE =
          /^(?:facebook|messenger|trang chủ|home|nhóm|groups|video|marketplace|trò chơi|gaming|thông báo|notifications|menu|đoạn chat|chats?)$/i;

        let botName: string | null = null;
        let botSenderKey: string | null = null;

        // 1. Explicit semantic / data markers
        const explicitEl = document.querySelector(
          '[data-current-user], [data-bot-profile], [data-bot-name], [data-bot-sender-key]'
        );
        if (explicitEl) {
          botName =
            explicitEl.getAttribute('data-bot-name')?.trim() ||
            explicitEl.getAttribute('data-user-name')?.trim() ||
            explicitEl.textContent?.trim() ||
            null;
          botSenderKey =
            explicitEl.getAttribute('data-bot-sender-key')?.trim() ||
            explicitEl.getAttribute('data-sender-key')?.trim() ||
            explicitEl.getAttribute('href')?.trim() ||
            null;
        }

        const metaName = document
          .querySelector('meta[name="au-bot-name"]')
          ?.getAttribute('content')
          ?.trim();
        const metaKey = document
          .querySelector('meta[name="au-bot-sender-key"]')
          ?.getAttribute('content')
          ?.trim();
        if (!botName && metaName) botName = metaName;
        if (!botSenderKey && metaKey) botSenderKey = metaKey;

        // 2. Messenger / Facebook CurrentUserInitialData bootstrap script payload (authoritative over header chrome)
        if (!botName || !botSenderKey) {
          const decodeJsonStr = (raw: string): string => {
            try {
              return JSON.parse(`"${raw}"`) as string;
            } catch {
              return raw;
            }
          };

          const scripts = Array.from(document.querySelectorAll('script'));
          for (const s of scripts) {
            const content = s.textContent ?? '';
            const markerIdx = content.indexOf('CurrentUserInitialData');
            if (markerIdx === -1) {
              continue;
            }
            const slice = content.slice(markerIdx, markerIdx + 3500);
            const idMatch =
              /"USER_ID"\s*:\s*"([1-9]\d*)"/.exec(slice) ??
              /"ACCOUNT_ID"\s*:\s*"([1-9]\d*)"/.exec(slice);
            const nameMatch =
              /"NAME"\s*:\s*"((?:\\.|[^"\\])+)"/.exec(slice) ??
              /"SHORT_NAME"\s*:\s*"((?:\\.|[^"\\])+)"/.exec(slice);
            if (!botSenderKey && idMatch?.[1]) {
              botSenderKey = idMatch[1];
            }
            if (!botName && nameMatch?.[1]) {
              const decoded = decodeJsonStr(nameMatch[1]).trim();
              if (decoded && !GENERIC_LABEL_RE.test(decoded)) {
                botName = decoded;
              }
            }
            if (botName && botSenderKey) {
              break;
            }
          }
        }

        // 3. Profile link fallback in banner / navigation header (strictly rejecting bare home & section links)
        if (!botName || !botSenderKey) {
          const chromeAnchors = Array.from(
            document.querySelectorAll('header a[href], [role="banner"] a[href], [role="navigation"] a[href]')
          );
          for (const a of chromeAnchors) {
            const href = (a.getAttribute('href') ?? '').trim();
            if (!href || href.startsWith('#') || href.includes('/t/')) {
              continue;
            }
            let parsedHref: URL;
            try {
              parsedHref = new URL(href, window.location.href);
            } catch {
              continue;
            }
            const host = parsedHref.hostname.toLowerCase();
            const isFbOrMessengerHost =
              host === 'facebook.com' ||
              host.endsWith('.facebook.com') ||
              host === 'messenger.com' ||
              host.endsWith('.messenger.com') ||
              host === '127.0.0.1' ||
              host === 'localhost';
            if (!isFbOrMessengerHost) {
              continue;
            }

            const segments = parsedHref.pathname.split('/').filter(Boolean);
            if (segments.length === 0) {
              continue;
            }
            const firstSeg = segments[0].toLowerCase();
            if (RESERVED_SEGMENTS.has(firstSeg)) {
              continue;
            }
            if (firstSeg === 'profile.php') {
              const profileId = parsedHref.searchParams.get('id')?.trim() ?? '';
              if (!/^[1-9]\d*$/.test(profileId)) {
                continue;
              }
            } else if (segments.length > 1 && firstSeg !== 'people') {
              continue;
            }

            const aria = (a.getAttribute('aria-label') ?? '').trim();
            const cleanedAria = aria
              .replace(/^(?:trang cá nhân của|tài khoản của|profile of)\s+/i, '')
              .trim();
            const candidateLabel = cleanedAria || (a.textContent ?? '').trim();
            if (candidateLabel && GENERIC_LABEL_RE.test(candidateLabel)) {
              continue;
            }

            if (!botSenderKey) {
              botSenderKey = href;
            }
            if (!botName && candidateLabel) {
              botName = candidateLabel;
            }
            break;
          }
        }

        return {
          botName: botName || null,
          botSenderKey: botSenderKey || null
        };
      });

      const isUsableSenderKey = (raw: string | null): boolean => {
        if (!raw) return false;
        const norm = normalizeSenderKey(raw);
        if (!norm) return false;
        return !['facebook', 'messenger', 'groups', 'home', 'watch', 'marketplace'].includes(norm);
      };

      const validNewKey = isUsableSenderKey(identity.botSenderKey) ? identity.botSenderKey : null;
      const validNewName =
        identity.botName && !/^(?:facebook|messenger)$/i.test(identity.botName.trim())
          ? identity.botName.trim()
          : null;

      if (!validNewKey && !validNewName) {
        return;
      }

      const prevSettings = this.db.getSettings();
      const prevNormKey = isUsableSenderKey(prevSettings.botSenderKey)
        ? normalizeSenderKey(prevSettings.botSenderKey!)
        : '';
      const nextNormKey = validNewKey ? normalizeSenderKey(validNewKey) : '';

      const switchedAccount = Boolean(prevNormKey && nextNormKey && prevNormKey !== nextNormKey);
      const healingCorruptKey = Boolean(!prevNormKey && prevSettings.botSenderKey && nextNormKey);

      if (switchedAccount) {
        // Different Facebook account logged in: replace both identity fields and drop stale groups from old account
        this.logger?.info('Detected Facebook account switch; clearing previous account groups', {
          prevBotKey: prevNormKey,
          nextBotKey: nextNormKey
        });
        this.db.updateSettings({
          botSenderKey: validNewKey,
          botName: validNewName
        });
        this.db.clearGroups();
        return;
      }

      if (healingCorruptKey) {
        this.db.updateSettings({
          botSenderKey: validNewKey,
          botName: validNewName
        });
        return;
      }

      this.db.updateSettings({
        ...(validNewName ? { botName: validNewName } : {}),
        ...(validNewKey ? { botSenderKey: validNewKey } : {})
      });
    } catch {
      // Ignore transient evaluation errors if page navigated away
    }
  }

  private cacheResolvedProfile(normalized: string, uid: string): void {
    this.resolvedProfileCache.set(normalized, uid);
    while (this.resolvedProfileCache.size > MAX_RESOLVED_PROFILE_CACHE) {
      const oldest = this.resolvedProfileCache.keys().next().value;
      if (oldest === undefined) break;
      this.resolvedProfileCache.delete(oldest);
    }
  }

  private async closeContextOnly(): Promise<void> {
    const existing = this.context;
    this.context = null;
    if (!existing) {
      return;
    }
    this.closingContextIntentionally = true;
    try {
      await existing.close();
    } catch {
      // Context may already be closed
    } finally {
      this.closingContextIntentionally = false;
    }
  }

  private runExclusiveTransition<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.transitionChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.transitionChain = prev.then(() => gate);

    return (async () => {
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    })();
  }
}
