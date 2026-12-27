import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { findAppBrowserExecutable } from '../desktop/windows-shell.js';
import {
  buildBrowserProfileFromUserAgent,
  normalizeFcaCookieEntry,
  type BrowserProfile,
  type FcaCookieEntry,
} from './mqtt-types.js';

export type BrowserLoginStage = 'launching' | 'waiting_login' | 'extracting' | 'closing';

export interface BrowserLoginResult {
  cookies: FcaCookieEntry[];
  cUserId: string;
  browserProfile: BrowserProfile;
}

export interface BrowserCookieLoginOptions {
  profileDir: string;
  executablePath?: string;
  freshLogin?: boolean;
  timeoutMs?: number; // default 5 * 60 * 1000
  pollIntervalMs?: number; // default 1500
  devToolsPortTimeoutMs?: number; // default 15_000
  settleDelayMs?: number; // default 1500 (wait 1 extra beat after login detected)
  signal?: AbortSignal;
  onProgress?: (stage: BrowserLoginStage) => void;
  spawnFn?: typeof spawn;
  findBrowserFn?: () => string | null;
  webSocketFactory?: (url: string) => WebSocket;
  killProcessTreeFn?: (pid: number) => void;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 1500;
const DEFAULT_DEVTOOLS_PORT_TIMEOUT_MS = 15_000;
const DEFAULT_SETTLE_DELAY_MS = 1500;
const DEVTOOLS_POLL_INTERVAL_MS = 100;
const BROWSER_CLOSE_TIMEOUT_MS = 500;
const CHILD_EXIT_WAIT_MS = 3000;

const FACEBOOK_COOKIE_URLS = ['https://www.facebook.com/', 'https://www.messenger.com/'];
const FACEBOOK_HOSTS = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'messenger.com',
  'www.messenger.com',
]);

const NUMERIC_UID_RE = /^[1-9]\d*$/;
const DIGITS_ONLY_RE = /^\d+$/;
const LOGIN_OR_CHECKPOINT_PATH_RE =
  /(?:^|\/)(?:login(?:\.php)?|checkpoint|two_step_verification|recover|auth_platform)(?:\/|$)/i;
const LOGIN_OR_CHECKPOINT_QUERY_RE =
  /(?:checkpoint_src|login_attempt|two_step_verification|auth_platform)/i;

const ERR_ABORTED = 'Đã huỷ đăng nhập bằng trình duyệt.';
const ERR_TIMEOUT = 'Hết thời gian chờ đăng nhập Facebook trên trình duyệt.';
const ERR_BROWSER_CLOSED = 'Cửa sổ trình duyệt đã đóng trước khi hoàn tất đăng nhập Facebook.';
const ERR_MISSING_BROWSER =
  'Không tìm thấy trình duyệt Google Chrome hoặc Microsoft Edge. Vui lòng cài đặt Chrome/Edge hoặc đặt biến môi trường BROWSER_EXECUTABLE_PATH.';

interface CdpTargetInfo {
  targetId: string;
  type: string;
  url: string;
  title?: string;
}

interface CdpPendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface BrandVersion {
  brand?: unknown;
  version?: unknown;
}

interface HighEntropyValues {
  brands?: unknown;
  fullVersionList?: unknown;
  platform?: unknown;
  platformVersion?: unknown;
}

export function isLoginOrCheckpointUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (LOGIN_OR_CHECKPOINT_PATH_RE.test(parsed.pathname)) {
    return true;
  }

  if (LOGIN_OR_CHECKPOINT_QUERY_RE.test(parsed.search)) {
    return true;
  }

  if (parsed.searchParams.has('checkpoint') || parsed.searchParams.has('login')) {
    return true;
  }

  if (parsed.searchParams.get('stype') === 'lo') {
    return true;
  }

  return false;
}

function isFacebookPageTarget(target: CdpTargetInfo): boolean {
  if (target.type !== 'page' || typeof target.url !== 'string') {
    return false;
  }
  try {
    const parsed = new URL(target.url);
    return FACEBOOK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function parseDevToolsActivePort(content: string): string | null {
  const lines = content.split(/\r?\n/);
  const portText = lines[0]?.trim() ?? '';
  const wsPath = lines[1]?.trim() ?? '';

  if (!DIGITS_ONLY_RE.test(portText) || !wsPath.startsWith('/')) {
    return null;
  }

  const port = Number.parseInt(portText, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  return `ws://127.0.0.1:${port}${wsPath}`;
}

function formatBrandList(raw: unknown): string | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const item of raw as BrandVersion[]) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const brand = typeof item.brand === 'string' ? item.brand.trim() : '';
    const version = typeof item.version === 'string' ? item.version.trim() : '';
    if (brand && version) {
      parts.push(`"${brand}";v="${version}"`);
    }
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

function quoteClientHint(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed;
  }
  return `"${trimmed}"`;
}

const FACEBOOK_DOMAIN_RE = /^\.?facebook\.com$/i;

function isExpiredCdpCookie(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') {
    return false;
  }
  const expires = (raw as { expires?: unknown }).expires;
  if (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= 0) {
    // Session cookie or missing expiry
    return false;
  }
  return expires <= Date.now() / 1000;
}

function isPrimaryFacebookDomain(domain: string): boolean {
  return FACEBOOK_DOMAIN_RE.test(domain.trim());
}

function extractValidSessionCookies(rawCookies: unknown): {
  cookies: FcaCookieEntry[];
  cUserId: string;
} | null {
  if (!Array.isArray(rawCookies)) {
    return null;
  }

  // Deduplicate by cookie key, preferring non-expired primary `.facebook.com` cookies
  // so `ws3-fca`'s loginHelper never overwrites `.facebook.com` auth cookies with `.messenger.com` ones.
  const byKey = new Map<string, FcaCookieEntry>();
  for (const raw of rawCookies) {
    if (isExpiredCdpCookie(raw)) {
      continue;
    }
    const entry = normalizeFcaCookieEntry(raw);
    if (!entry) {
      continue;
    }
    const existing = byKey.get(entry.key);
    if (!existing) {
      byKey.set(entry.key, entry);
      continue;
    }
    const entryPrimary = isPrimaryFacebookDomain(entry.domain);
    const existingPrimary = isPrimaryFacebookDomain(existing.domain);
    if (entryPrimary && !existingPrimary) {
      byKey.set(entry.key, entry);
    } else if (entryPrimary === existingPrimary && !existing.value.trim() && entry.value.trim()) {
      byKey.set(entry.key, entry);
    }
  }

  const cookies = Array.from(byKey.values());
  const cUserCookie = cookies.find(
    (c) =>
      c.key === 'c_user' &&
      isPrimaryFacebookDomain(c.domain) &&
      NUMERIC_UID_RE.test(c.value.trim())
  );
  const xsCookie = cookies.find(
    (c) => c.key === 'xs' && isPrimaryFacebookDomain(c.domain) && c.value.trim().length > 0
  );

  if (!cUserCookie || !xsCookie) {
    return null;
  }

  return {
    cookies,
    cUserId: cUserCookie.value.trim(),
  };
}

function isUnsupportedCdpMethodError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /wasn't found|not found|method not allowed|not supported|-32601/i.test(message);
}

class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, CdpPendingRequest>();
  private closed = false;

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (raw) => this.handleMessage(raw));
    ws.on('close', () => this.rejectAll(new Error('Kết nối CDP đã đóng.')));
    ws.on('error', (err) => this.rejectAll(err instanceof Error ? err : new Error(String(err))));
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let parsed: Record<string, unknown>;
    try {
      const text = typeof raw === 'string' ? raw : raw.toString();
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    const id = parsed.id;
    if (typeof id !== 'number') {
      return;
    }

    const request = this.pending.get(id);
    if (!request) {
      return;
    }
    this.pending.delete(id);

    if (parsed.error && typeof parsed.error === 'object') {
      const errorObj = parsed.error as Record<string, unknown>;
      const code = typeof errorObj.code === 'number' ? errorObj.code : undefined;
      const msg = typeof errorObj.message === 'string' ? errorObj.message : 'CDP error';
      request.reject(new Error(code !== undefined ? `${msg} (${code})` : msg));
      return;
    }

    request.resolve(parsed.result);
  }

  private rejectAll(err: Error): void {
    this.closed = true;
    for (const [id, request] of this.pending.entries()) {
      this.pending.delete(id);
      request.reject(err);
    }
  }

  isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ): Promise<T> {
    if (!this.isOpen()) {
      return Promise.reject(new Error('Kết nối CDP chưa mở hoặc đã đóng.'));
    }

    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) {
      payload.params = params;
    }
    if (sessionId !== undefined) {
      payload.sessionId = sessionId;
    }

    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      try {
        this.ws.send(JSON.stringify(payload), (err) => {
          if (err && this.pending.has(id)) {
            this.pending.delete(id);
            reject(err);
          }
        });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async closeGracefully(waitMs = BROWSER_CLOSE_TIMEOUT_MS): Promise<void> {
    if (this.isOpen()) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.ws.off('close', done);
          resolve();
        };

        const timer = setTimeout(done, waitMs);
        this.ws.once('close', done);

        this.send('Browser.close').then(done, done);
      });
    }

    if (
      this.ws.readyState === WebSocket.OPEN ||
      this.ws.readyState === WebSocket.CONNECTING
    ) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }
  }
}

function defaultKillProcessTree(child: ChildProcess, pid: number): void {
  try {
    child.kill();
  } catch {
    // Ignore kill errors if process already exited.
  }

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on?.('error', () => {});
      killer.unref?.();
    } catch {
      // Ignore taskkill errors during cleanup.
    }
  }
}

function openWebSocket(
  wsUrl: string,
  factory: (url: string) => WebSocket,
  waitForInterruption: () => Error | null,
  subscribeInterruption: (listener: (err: Error) => void) => () => void
): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const immediateErr = waitForInterruption();
    if (immediateErr) {
      reject(immediateErr);
      return;
    }

    const ws = factory(wsUrl);
    let settled = false;

    const cleanup = () => {
      ws.off('open', onOpen);
      ws.off('error', onError);
      ws.off('close', onClose);
      unsubscribe();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
      reject(err);
    };

    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ws);
    };

    const onError = (err: unknown) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    };

    const onClose = () => {
      fail(new Error('Không thể thiết lập kết nối CDP tới trình duyệt.'));
    };

    const unsubscribe = subscribeInterruption(fail);

    if (ws.readyState === WebSocket.OPEN) {
      onOpen();
      return;
    }

    ws.once('open', onOpen);
    ws.once('error', onError);
    ws.once('close', onClose);
  });
}

function buildBrowserProfileEvalExpression(): string {
  return `(async () => {
  const userAgent = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
    ? navigator.userAgent
    : '';
  let hints = {};
  try {
    if (
      typeof navigator !== 'undefined' &&
      navigator.userAgentData &&
      typeof navigator.userAgentData.getHighEntropyValues === 'function'
    ) {
      hints = await navigator.userAgentData.getHighEntropyValues([
        'brands',
        'fullVersionList',
        'platform',
        'platformVersion'
      ]);
    }
  } catch {}
  return { userAgent, hints };
})()`;
}

export async function extractFacebookSessionViaBrowser(
  options: BrowserCookieLoginOptions
): Promise<BrowserLoginResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const devToolsPortTimeoutMs = options.devToolsPortTimeoutMs ?? DEFAULT_DEVTOOLS_PORT_TIMEOUT_MS;
  const settleDelayMs = options.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS;
  const spawnFn = options.spawnFn ?? spawn;
  const findBrowserFn = options.findBrowserFn ?? findAppBrowserExecutable;
  const webSocketFactory = options.webSocketFactory ?? ((url: string) => new WebSocket(url));
  const onProgress = options.onProgress;
  const signal = options.signal;

  if (signal?.aborted) {
    throw new Error(ERR_ABORTED);
  }

  const executablePath =
    options.executablePath?.trim() ||
    process.env.BROWSER_EXECUTABLE_PATH?.trim() ||
    findBrowserFn();

  if (!executablePath) {
    throw new Error(ERR_MISSING_BROWSER);
  }

  fs.mkdirSync(options.profileDir, { recursive: true });
  const devToolsPortPath = path.join(options.profileDir, 'DevToolsActivePort');
  fs.rmSync(devToolsPortPath, { force: true });

  onProgress?.('launching');

  const freshLogin = Boolean(options.freshLogin);
  const startUrl = freshLogin
    ? 'https://www.facebook.com/login'
    : 'https://www.facebook.com/';
  const launchArgs = [
    `--user-data-dir=${options.profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    startUrl,
  ];

  const child = spawnFn(executablePath, launchArgs, {
    stdio: 'ignore',
    windowsHide: false,
  });

  let childExited = false;
  let childSpawnError: Error | null = null;
  let interruptionError: Error | null = null;
  const interruptionListeners = new Set<(err: Error) => void>();
  const exitWaiters = new Set<() => void>();

  const recordInterruption = (err: Error) => {
    if (interruptionError) return;
    interruptionError = err;
    for (const listener of interruptionListeners) {
      listener(err);
    }
    interruptionListeners.clear();
  };

  const subscribeInterruption = (listener: (err: Error) => void): (() => void) => {
    if (interruptionError) {
      listener(interruptionError);
      return () => {};
    }
    interruptionListeners.add(listener);
    return () => {
      interruptionListeners.delete(listener);
    };
  };

  const onChildExit = () => {
    childExited = true;
    for (const notify of exitWaiters) {
      notify();
    }
    exitWaiters.clear();
    recordInterruption(new Error(ERR_BROWSER_CLOSED));
  };

  const onChildError = (err: unknown) => {
    childExited = true;
    const message = err instanceof Error ? err.message : String(err);
    childSpawnError = new Error(`Không thể khởi chạy trình duyệt: ${message}`);
    for (const notify of exitWaiters) {
      notify();
    }
    exitWaiters.clear();
    recordInterruption(childSpawnError);
  };

  const onAbort = () => {
    recordInterruption(new Error(ERR_ABORTED));
  };

  child.once('exit', onChildExit);
  child.once('error', onChildError);
  signal?.addEventListener('abort', onAbort, { once: true });

  const deadlineTimer = setTimeout(() => {
    recordInterruption(new Error(ERR_TIMEOUT));
  }, timeoutMs);

  const sleepInterruptibly = (ms: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (interruptionError) {
        reject(interruptionError);
        return;
      }

      const timer = setTimeout(() => {
        unsubscribe();
        resolve();
      }, ms);

      const unsubscribe = subscribeInterruption((err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

  const throwIfInterrupted = () => {
    if (interruptionError) {
      throw interruptionError;
    }
  };

  let cdp: CdpClient | null = null;
  const attachedSessions = new Map<string, string>();
  let usePageSessionForCookies = false;

  const ensureSessionForTarget = async (client: CdpClient, targetId: string): Promise<string> => {
    const cached = attachedSessions.get(targetId);
    if (cached) {
      return cached;
    }
    const res = await client.send<{ sessionId?: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    if (!res?.sessionId) {
      throw new Error('Không thể gắn kết phiên CDP tới tab Facebook.');
    }
    attachedSessions.set(targetId, res.sessionId);
    return res.sessionId;
  };

  const fetchCookies = async (client: CdpClient, targetId: string): Promise<unknown> => {
    if (!usePageSessionForCookies) {
      try {
        const res = await client.send<{ cookies?: unknown }>('Network.getCookies', {
          urls: FACEBOOK_COOKIE_URLS,
        });
        return res?.cookies;
      } catch (err) {
        if (!isUnsupportedCdpMethodError(err)) {
          throw err;
        }
        usePageSessionForCookies = true;
      }
    }

    const sessionId = await ensureSessionForTarget(client, targetId);
    try {
      const res = await client.send<{ cookies?: unknown }>(
        'Network.getCookies',
        { urls: FACEBOOK_COOKIE_URLS },
        sessionId
      );
      return res?.cookies;
    } catch (err) {
      attachedSessions.delete(targetId);
      throw err;
    }
  };

  const captureBrowserProfile = async (
    client: CdpClient,
    targetId: string
  ): Promise<BrowserProfile> => {
    try {
      const sessionId = await ensureSessionForTarget(client, targetId);
      const evalRes = await client.send<{
        result?: { value?: { userAgent?: unknown; hints?: HighEntropyValues } };
      }>(
        'Runtime.evaluate',
        {
          expression: buildBrowserProfileEvalExpression(),
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId
      );

      const value = evalRes?.result?.value;
      const userAgent = typeof value?.userAgent === 'string' ? value.userAgent : '';
      const rawHints =
        value?.hints && typeof value.hints === 'object' ? value.hints : undefined;

      const profileHints: Partial<Omit<BrowserProfile, 'userAgent'>> = {};
      if (rawHints) {
        const secChUa = formatBrandList(rawHints.brands);
        if (secChUa) {
          profileHints.secChUa = secChUa;
        }
        const secChUaFullVersionList = formatBrandList(rawHints.fullVersionList);
        if (secChUaFullVersionList) {
          profileHints.secChUaFullVersionList = secChUaFullVersionList;
        }
        const secChUaPlatform = quoteClientHint(rawHints.platform);
        if (secChUaPlatform) {
          profileHints.secChUaPlatform = secChUaPlatform;
        }
        const secChUaPlatformVersion = quoteClientHint(rawHints.platformVersion);
        if (secChUaPlatformVersion) {
          profileHints.secChUaPlatformVersion = secChUaPlatformVersion;
        }
      }

      return buildBrowserProfileFromUserAgent(userAgent, profileHints);
    } catch (err) {
      if (interruptionError) {
        throw interruptionError;
      }
      void err;
      return buildBrowserProfileFromUserAgent('');
    }
  };

  const waitForDevToolsWsUrl = async (): Promise<string> => {
    const portDeadline = Date.now() + devToolsPortTimeoutMs;
    while (true) {
      throwIfInterrupted();

      if (fs.existsSync(devToolsPortPath)) {
        try {
          const content = fs.readFileSync(devToolsPortPath, 'utf8');
          const wsUrl = parseDevToolsActivePort(content);
          if (wsUrl) {
            return wsUrl;
          }
        } catch {
          // File may still be mid-write; retry next tick.
        }
      }

      if (Date.now() >= portDeadline) {
        throw new Error(
          'Hết thời gian chờ cổng điều khiển trình duyệt (DevToolsActivePort).'
        );
      }

      await sleepInterruptibly(DEVTOOLS_POLL_INTERVAL_MS);
    }
  };

  try {
    const wsUrl = await waitForDevToolsWsUrl();
    throwIfInterrupted();

    const ws = await openWebSocket(
      wsUrl,
      webSocketFactory,
      () => interruptionError,
      subscribeInterruption
    );
    cdp = new CdpClient(ws);

    onProgress?.('waiting_login');

    if (freshLogin) {
      let cleared = false;
      try {
        await cdp.send('Network.clearBrowserCookies');
        cleared = true;
      } catch {
        // Fallback to page-level clear below if browser-level command is unavailable
      }
      const initialTargetsRes = await cdp.send<{ targetInfos?: CdpTargetInfo[] }>(
        'Target.getTargets'
      );
      throwIfInterrupted();
      const initialFbPage = (initialTargetsRes?.targetInfos ?? []).find(isFacebookPageTarget);
      if (initialFbPage) {
        const sessionId = await ensureSessionForTarget(cdp, initialFbPage.targetId);
        if (!cleared) {
          await cdp.send('Network.clearBrowserCookies', undefined, sessionId).catch(() => {});
        }
        await cdp
          .send('Page.navigate', { url: 'https://www.facebook.com/login' }, sessionId)
          .catch(() => {});
      }
    }

    while (true) {
      throwIfInterrupted();

      const targetsRes = await cdp.send<{ targetInfos?: CdpTargetInfo[] }>('Target.getTargets');
      throwIfInterrupted();

      const fbPages = (targetsRes?.targetInfos ?? []).filter(isFacebookPageTarget);
      if (fbPages.length === 0 || fbPages.some((t) => isLoginOrCheckpointUrl(t.url))) {
        await sleepInterruptibly(pollIntervalMs);
        continue;
      }

      const activeTarget = fbPages[0];
      const rawCookies = await fetchCookies(cdp, activeTarget.targetId);
      throwIfInterrupted();

      const validated = extractValidSessionCookies(rawCookies);
      if (!validated) {
        await sleepInterruptibly(pollIntervalMs);
        continue;
      }

      onProgress?.('extracting');
      if (settleDelayMs > 0) {
        await sleepInterruptibly(settleDelayMs);
      }
      throwIfInterrupted();

      // Re-verify tab did not bounce into login/checkpoint during settle delay.
      const recheckTargetsRes = await cdp.send<{ targetInfos?: CdpTargetInfo[] }>(
        'Target.getTargets'
      );
      throwIfInterrupted();

      const recheckPages = (recheckTargetsRes?.targetInfos ?? []).filter(isFacebookPageTarget);
      if (recheckPages.length === 0 || recheckPages.some((t) => isLoginOrCheckpointUrl(t.url))) {
        onProgress?.('waiting_login');
        await sleepInterruptibly(pollIntervalMs);
        continue;
      }

      const finalTarget = recheckPages[0];
      const finalRawCookies = await fetchCookies(cdp, finalTarget.targetId);
      throwIfInterrupted();

      const finalValidated = extractValidSessionCookies(finalRawCookies);
      if (!finalValidated) {
        onProgress?.('waiting_login');
        await sleepInterruptibly(pollIntervalMs);
        continue;
      }

      const browserProfile = await captureBrowserProfile(cdp, finalTarget.targetId);
      throwIfInterrupted();

      return {
        cookies: finalValidated.cookies,
        cUserId: finalValidated.cUserId,
        browserProfile,
      };
    }
  } finally {
    onProgress?.('closing');
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', onAbort);
    interruptionListeners.clear();

    if (cdp) {
      await cdp.closeGracefully(BROWSER_CLOSE_TIMEOUT_MS);
    }

    if (!childExited && !childSpawnError) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          exitWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, CHILD_EXIT_WAIT_MS);
        exitWaiters.add(done);
      });

      if (!childExited && typeof child.pid === 'number') {
        if (options.killProcessTreeFn) {
          options.killProcessTreeFn(child.pid);
        } else {
          defaultKillProcessTree(child, child.pid);
        }
      }
    }

    child.off('exit', onChildExit);
    child.off('error', onChildError);
    exitWaiters.clear();
  }
}
