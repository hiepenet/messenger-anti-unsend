import { normalizeSenderKey } from '../core/ignore-filter.js';
import type { AppLogger, RuntimeStatus } from '../shared/types.js';
import type { AppDatabase } from '../storage/database.js';
import {
  formatErrorDetail,
  isFatalFacebookAuthError,
  isGenericFacebookName,
  normalizeAppStateInput,
  type FcaCookieEntry,
  type MessengerApiClient,
  type MessengerTransport
} from './mqtt-types.js';

const DEFAULT_RECONNECT_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];
const COOKIE_PERSIST_INTERVAL_MS = 30 * 60 * 1000;
const RESERVED_SENDER_KEYS = new Set([
  'facebook',
  'messenger',
  'groups',
  'home',
  'watch',
  'marketplace'
]);

function isUsableSenderKey(raw: string | null): boolean {
  if (!raw) return false;
  const norm = normalizeSenderKey(raw);
  if (!norm) return false;
  return !RESERVED_SENDER_KEYS.has(norm);
}

export interface SessionManagerDeps {
  db: AppDatabase;
  transport: MessengerTransport;
  envAppState?: string;
  onStatusChange?: (status: RuntimeStatus) => void;
  logger?: AppLogger;
  reconnectDelaysMs?: number[];
}

export class SessionManager {
  private readonly db: AppDatabase;
  private readonly transport: MessengerTransport;
  private readonly envAppState: string;
  private readonly logger?: AppLogger;
  private readonly reconnectDelaysMs: number[];

  private client: MessengerApiClient | null = null;
  private status: RuntimeStatus = 'STOPPED';
  private transitionChain: Promise<void> = Promise.resolve();
  private readonly statusListeners = new Set<(status: RuntimeStatus) => void>();
  private readonly clientListeners = new Set<(client: MessengerApiClient | null) => void>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private cookiePersistTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private reconnectEpoch = 0;
  private intentionallyStopped = false;
  private stopEpoch = 0;
  private lastError: string | null = null;
  private lastErrorAt: number | null = null;

  constructor(deps: SessionManagerDeps) {
    this.db = deps.db;
    this.transport = deps.transport;
    this.envAppState = deps.envAppState ?? '';
    this.logger = deps.logger;
    this.reconnectDelaysMs =
      deps.reconnectDelaysMs && deps.reconnectDelaysMs.length > 0
        ? [...deps.reconnectDelaysMs]
        : [...DEFAULT_RECONNECT_DELAYS_MS];

    if (deps.onStatusChange) {
      this.statusListeners.add(deps.onStatusChange);
    }
  }

  getStatus(): RuntimeStatus {
    return this.status;
  }

  getClient(): MessengerApiClient | null {
    return this.client;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  getLastErrorAt(): number | null {
    return this.lastErrorAt;
  }

  hasConfiguredAppState(): boolean {
    return Boolean(this.db.getFbAppStateJson().trim() || this.envAppState.trim());
  }

  addStatusListener(listener: (status: RuntimeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  addClientListener(listener: (client: MessengerApiClient | null) => void): () => void {
    this.clientListeners.add(listener);
    return () => {
      this.clientListeners.delete(listener);
    };
  }

  async connectWithAppState(rawAppState: string): Promise<boolean> {
    // Validate and normalize BEFORE touching DB or disconnecting active session
    const { cookies } = normalizeAppStateInput(rawAppState);
    await this.db.setFbAppStateJson(JSON.stringify(cookies));
    return this.startHeadlessSession();
  }

  async connectWithCredentials(rawEmail: string, rawPassword: string): Promise<boolean> {
    const email = typeof rawEmail === 'string' ? rawEmail.trim() : '';
    if (!email) {
      throw new Error('Vui lòng nhập Email hoặc SĐT Facebook.');
    }
    if (typeof rawPassword !== 'string' || rawPassword.length === 0) {
      throw new Error('Vui lòng nhập mật khẩu Facebook.');
    }

    return this.runExclusiveTransition(async () => {
      if (typeof this.transport.connectWithCredentials !== 'function') {
        throw new Error('Transport hiện tại chưa hỗ trợ đăng nhập bằng tài khoản/mật khẩu.');
      }

      const epochAtStart = this.stopEpoch;

      let client: MessengerApiClient;
      try {
        client = await this.transport.connectWithCredentials({
          email,
          password: rawPassword
        });
      } catch (err) {
        // Non-destructive: preserve existing active client, status, lastError, and saved cookies
        throw new Error(formatErrorDetail(err));
      }

      if (this.stopEpoch !== epochAtStart) {
        await client.disconnect().catch(() => {});
        return false;
      }

      let cookies: FcaCookieEntry[];
      let cUserId: string;
      try {
        const rawState = client.getAppState();
        const normalized = normalizeAppStateInput(JSON.stringify(rawState));
        cookies = normalized.cookies;
        cUserId = normalized.cUserId;
      } catch (err) {
        await client.disconnect().catch(() => {});
        throw new Error(
          `Đăng nhập thành công nhưng không trích xuất được Cookie hợp lệ: ${formatErrorDetail(err)}`
        );
      }

      if (this.stopEpoch !== epochAtStart) {
        await client.disconnect().catch(() => {});
        return false;
      }

      this.intentionallyStopped = false;
      this.cancelReconnectTimer();
      await this.disconnectClientOnly();

      const uid = client.getCurrentUserId().trim() || cUserId;
      await this.resolveAndPersistBotIdentity(client, uid);

      if (this.stopEpoch !== epochAtStart) {
        await client.disconnect().catch(() => {});
        return false;
      }

      await this.db.setFbAppStateJson(JSON.stringify(cookies));

      if (this.stopEpoch !== epochAtStart) {
        await client.disconnect().catch(() => {});
        return false;
      }

      this.intentionallyStopped = false;
      this.cancelReconnectTimer();
      this.client = client;
      this.reconnectAttempt = 0;
      this.clearLastError();
      this.startCookiePersistTimer();

      const nextStatus: RuntimeStatus = this.db.getSettings().listeningEnabled
        ? 'MONITORING'
        : 'PAUSED';
      const statusChanged = this.status !== nextStatus;
      this.status = nextStatus;

      this.emitClientListeners(client);
      if (statusChanged) {
        this.emitStatusListeners(nextStatus);
      }

      this.logger?.info('Headless MQTT session active via credential login', {
        status: nextStatus,
        uid
      });
      return true;
    });
  }

  async startHeadlessSession(): Promise<boolean> {
    return this.startHeadlessSessionInternal(false);
  }

  handleStreamError(err: Error): void {
    if (this.intentionallyStopped) {
      return;
    }

    const hadClient = this.client !== null;
    if (hadClient) {
      const prevClient = this.client!;
      this.client = null;
      this.stopCookiePersistTimer();
      void prevClient.disconnect().catch(() => {});
    }

    const detail = formatErrorDetail(err);
    this.setLastError(detail);

    if (isFatalFacebookAuthError(err)) {
      this.logger?.warn('Fatal Facebook authentication error on MQTT stream', { detail });
      this.intentionallyStopped = true;
      this.cancelReconnectTimer();
      this.reconnectAttempt = 0;
      this.setStatus('AUTH_REQUIRED');
      if (hadClient) {
        this.emitClientListeners(null);
      }
      return;
    }

    // Ignore duplicate stream errors emitted by an already-closing socket while reconnect is pending
    if (!hadClient && this.reconnectTimer !== null) {
      return;
    }

    this.logger?.warn('Transient MQTT stream error; scheduling reconnect', { detail });
    this.setStatus('STOPPED');
    if (hadClient) {
      this.emitClientListeners(null);
    }
    this.scheduleReconnect();
  }

  async clearAppStateAndStop(): Promise<void> {
    this.stopEpoch += 1;
    this.intentionallyStopped = true;
    this.cancelReconnectTimer();
    this.reconnectAttempt = 0;

    await this.runExclusiveTransition(async () => {
      await this.disconnectClientOnly();
      await this.db.setFbAppStateJson('');
      this.clearLastError();
      this.setStatus('STOPPED');
    });
  }

  async pauseMonitoring(): Promise<void> {
    await this.db.updateSettings({ listeningEnabled: false });
    if (this.status === 'MONITORING') {
      this.setStatus('PAUSED');
    }
  }

  async resumeMonitoring(): Promise<void> {
    await this.db.updateSettings({ listeningEnabled: true });
    if (this.status === 'PAUSED' && this.client !== null) {
      this.setStatus('MONITORING');
    }
  }

  async stop(): Promise<void> {
    this.stopEpoch += 1;
    this.intentionallyStopped = true;
    this.cancelReconnectTimer();
    this.reconnectAttempt = 0;

    await this.runExclusiveTransition(async () => {
      await this.disconnectClientOnly();
      this.clearLastError();
      this.setStatus('STOPPED');
    });
  }

  private async startHeadlessSessionInternal(
    isReconnect: boolean,
    expectedReconnectEpoch?: number
  ): Promise<boolean> {
    return this.runExclusiveTransition(async () => {
      if (
        isReconnect &&
        (this.intentionallyStopped ||
          (expectedReconnectEpoch !== undefined && expectedReconnectEpoch !== this.reconnectEpoch))
      ) {
        return false;
      }

      if (!isReconnect) {
        this.intentionallyStopped = false;
        this.reconnectAttempt = 0;
      }
      this.cancelReconnectTimer();
      await this.disconnectClientOnly();

      const rawSource = this.db.getFbAppStateJson().trim() || this.envAppState.trim();
      if (!rawSource) {
        this.setLastError('Chưa cấu hình Cookie (AppState) Facebook.');
        this.setStatus('AUTH_REQUIRED');
        return false;
      }

      let cookies: FcaCookieEntry[];
      let cUserId: string;
      try {
        const normalized = normalizeAppStateInput(rawSource);
        cookies = normalized.cookies;
        cUserId = normalized.cUserId;
      } catch (err) {
        const detail = formatErrorDetail(err);
        this.logger?.warn('Configured AppState cookie is invalid', { detail });
        this.setLastError(detail);
        this.setStatus('AUTH_REQUIRED');
        return false;
      }

      let client: MessengerApiClient;
      try {
        client = await this.transport.connect(cookies);
      } catch (err) {
        if (this.intentionallyStopped) {
          this.cancelReconnectTimer();
          this.reconnectAttempt = 0;
          this.setStatus('STOPPED');
          return false;
        }
        const detail = formatErrorDetail(err);
        this.setLastError(detail);
        if (isFatalFacebookAuthError(err)) {
          this.logger?.warn('Facebook session requires re-authentication', { detail });
          this.intentionallyStopped = true;
          this.cancelReconnectTimer();
          this.reconnectAttempt = 0;
          this.setStatus('AUTH_REQUIRED');
          return false;
        }

        this.logger?.error('Failed to connect Messenger transport', { detail });
        this.setStatus('STOPPED');
        if (isReconnect && !this.intentionallyStopped) {
          this.scheduleReconnect();
        }
        return false;
      }

      if (this.intentionallyStopped) {
        await client.disconnect().catch(() => {});
        this.setStatus('STOPPED');
        return false;
      }

      const uid = client.getCurrentUserId().trim() || cUserId;
      await this.resolveAndPersistBotIdentity(client, uid);

      if (this.intentionallyStopped) {
        await client.disconnect().catch(() => {});
        this.setStatus('STOPPED');
        return false;
      }

      this.cancelReconnectTimer();
      this.client = client;
      this.reconnectAttempt = 0;
      this.clearLastError();
      this.startCookiePersistTimer();

      const nextStatus: RuntimeStatus = this.db.getSettings().listeningEnabled
        ? 'MONITORING'
        : 'PAUSED';
      const statusChanged = this.status !== nextStatus;
      this.status = nextStatus;

      this.emitClientListeners(client);
      if (statusChanged) {
        this.emitStatusListeners(nextStatus);
      }

      this.logger?.info('Headless MQTT session active', { status: nextStatus, uid });
      return true;
    });
  }

  private async resolveAndPersistBotIdentity(
    client: MessengerApiClient,
    uid: string
  ): Promise<void> {
    let resolvedName: string | null = null;
    try {
      const info = await client.getUserInfo([uid]);
      const rawName = info?.[uid]?.name?.trim();
      if (rawName && !isGenericFacebookName(rawName)) {
        resolvedName = rawName;
      }
    } catch {
      // Best-effort full name lookup; do not fail session connection
    }

    const prevSettings = this.db.getSettings();
    const prevNormKey = isUsableSenderKey(prevSettings.botSenderKey)
      ? normalizeSenderKey(prevSettings.botSenderKey!)
      : '';
    const nextNormKey = isUsableSenderKey(uid) ? normalizeSenderKey(uid) : '';

    const switchedAccount = Boolean(prevNormKey && nextNormKey && prevNormKey !== nextNormKey);
    if (switchedAccount) {
      this.logger?.info('Detected Facebook account switch; clearing previous account groups', {
        prevBotKey: prevNormKey,
        nextBotKey: nextNormKey
      });
      await this.db.updateSettings({
        botSenderKey: uid,
        botName: resolvedName
      });
      await this.db.clearGroups();
      return;
    }

    await this.db.updateSettings({
      botSenderKey: uid,
      ...(resolvedName ? { botName: resolvedName } : {})
    });
  }

  private startCookiePersistTimer(): void {
    this.stopCookiePersistTimer();
    this.cookiePersistTimer = setInterval(() => {
      void this.persistCurrentAppState();
    }, COOKIE_PERSIST_INTERVAL_MS);
    this.cookiePersistTimer.unref?.();
  }

  private stopCookiePersistTimer(): void {
    if (this.cookiePersistTimer !== null) {
      clearInterval(this.cookiePersistTimer);
      this.cookiePersistTimer = null;
    }
  }

  private async persistCurrentAppState(): Promise<void> {
    const current = this.client;
    if (!current) {
      return;
    }
    try {
      const cookies = current.getAppState();
      if (Array.isArray(cookies) && cookies.length > 0) {
        await this.db.setFbAppStateJson(JSON.stringify(cookies));
      }
    } catch (err) {
      this.logger?.warn('Failed to persist refreshed AppState cookies', err);
    }
  }

  private scheduleReconnect(): void {
    if (this.intentionallyStopped || this.reconnectTimer !== null) {
      return;
    }
    const idx = Math.min(this.reconnectAttempt, this.reconnectDelaysMs.length - 1);
    const delayMs = this.reconnectDelaysMs[idx] ?? 5_000;
    this.reconnectAttempt += 1;
    const scheduledEpoch = this.reconnectEpoch;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.intentionallyStopped && scheduledEpoch === this.reconnectEpoch) {
        void this.startHeadlessSessionInternal(true, scheduledEpoch);
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private cancelReconnectTimer(): void {
    this.reconnectEpoch += 1;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async disconnectClientOnly(): Promise<void> {
    this.stopCookiePersistTimer();
    const existing = this.client;
    if (!existing) {
      return;
    }
    this.client = null;
    try {
      await existing.disconnect();
    } catch {
      // Ignore disconnect errors during teardown
    }
    this.emitClientListeners(null);
  }

  private setLastError(message: string): void {
    const clean = message.trim() || 'Lỗi không xác định khi kết nối MQTT';
    this.lastError = clean.length > 500 ? `${clean.slice(0, 497)}...` : clean;
    this.lastErrorAt = Date.now();
  }

  private clearLastError(): void {
    this.lastError = null;
    this.lastErrorAt = null;
  }

  private setStatus(nextStatus: RuntimeStatus): void {
    if (this.status === nextStatus) {
      return;
    }
    this.status = nextStatus;
    this.emitStatusListeners(nextStatus);
  }

  private emitStatusListeners(status: RuntimeStatus): void {
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // Keep status notification resilient against listener errors
      }
    }
  }

  private emitClientListeners(client: MessengerApiClient | null): void {
    for (const listener of this.clientListeners) {
      try {
        listener(client);
      } catch {
        // Keep client notification resilient against listener errors
      }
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
