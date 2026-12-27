import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import type WebSocket from 'ws';
import type {
  AppSettings,
  EventAttachment,
  EventRecurrence,
  EventTargetScope,
  GeminiApiKeySource,
  GroupRecord,
  IgnoreMatchType,
  QuickCookieInput,
  RuntimeStatus,
  WsServerEvent
} from '../shared/types.js';
import type { CacheCleaner } from '../storage/cache-cleaner.js';
import type { AppDatabase } from '../storage/database.js';
import { computeNextRunAtUtc7 } from '../core/event-formatter.js';
import { isLikelyProfileUrlOrUid, normalizeSenderKey } from '../core/ignore-filter.js';
import { buildAppStateFromQuickFields, type MessengerApiClient } from '../messenger/mqtt-types.js';
import {
  AdminSessionStore,
  isAuthorizedRequest,
  isLoopbackAddress,
  isStrictLoopbackRequest,
  parseCookieHeader,
  SESSION_COOKIE_NAME
} from './auth-middleware.js';

export interface SessionController {
  getStatus(): RuntimeStatus;
  getClient(): MessengerApiClient | null;
  hasConfiguredAppState(): boolean;
  getLastError?(): string | null;
  getLastErrorAt?(): number | null;
  getBrowserLoginStage?(): 'launching' | 'waiting_login' | 'extracting' | 'closing' | null;
  connectWithAppState(rawAppState: string): Promise<boolean>;
  connectWithCredentials?(email: string, password: string): Promise<boolean>;
  startLocalBrowserLogin?(options?: { freshLogin?: boolean }): Promise<boolean>;
  cancelLocalBrowserLogin?(): void;
  clearAppStateAndStop(): Promise<void>;
  startHeadlessSession(): Promise<boolean>;
  pauseMonitoring(): Promise<void> | void;
  resumeMonitoring(): Promise<void> | void;
  resolveProfileSenderKey?(rawInput: string): Promise<string | null>;
}

export interface GroupDiscoveryController {
  scanGroups(client: MessengerApiClient): Promise<GroupRecord[]>;
  addManualGroupUrl(rawUrl: string, customName?: string): Promise<GroupRecord>;
  getLastScanSummary?(): { discoveredCount: number; groupCount: number };
}

export interface WatcherPoolController {
  syncTabs(): Promise<void>;
  getTabStatuses(): Record<string, 'listening' | 'loading' | 'error' | 'off'>;
}

export interface EventSchedulerController {
  runTickNow(): Promise<void>;
  sendEventNow(
    eventId: number,
    options?: { markCompletedIfOnce?: boolean }
  ): Promise<{ ok: boolean; sentCount: number; failedCount: number; error?: string }>;
  deleteEventWithFiles(eventId: number): Promise<boolean>;
}

export interface AppServerDeps {
  db: AppDatabase;
  cacheCleaner: CacheCleaner;
  sessionManager: SessionController;
  groupDiscovery: GroupDiscoveryController;
  watcherPool: WatcherPoolController;
  eventScheduler?: EventSchedulerController;
  eventAttachmentsDir?: string;
  staticDir?: string;
  onRunOnStartupChange?: (enabled: boolean) => Promise<void>;
  allowCredentialLogin?: boolean;
  canUseLocalBrowserLogin?: boolean;
  sessionStore?: AdminSessionStore;
  envGeminiApiKey?: string;
}

const WS_OPEN_STATE = 1;
const EVENT_BODY_LIMIT_BYTES = 8 * 1024 * 1024;
const MAX_EVENT_ATTACHMENTS = 3;
const MAX_EVENT_ATTACHMENT_BYTES = 2 * 1024 * 1024;
const MAX_EVENT_TOTAL_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const VALID_EVENT_SCOPES = new Set<EventTargetScope>(['all_monitored', 'specific']);
const VALID_EVENT_RECURRENCES = new Set<EventRecurrence>(['once', 'daily', 'weekly', 'monthly']);

interface DecodedEventUpload {
  safeBaseName: string;
  buffer: Buffer;
}

interface EventBlobRecord {
  fileName: string;
  data: Buffer;
}

class RequestValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestValidationError';
  }
}

function asBodyRecord(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return {};
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubCredentialSecrets(message: string, email: string, password: string): string {
  let sanitized = message;
  const trimmedPassword = password.trim();

  const candidates: Array<{ value: string; caseInsensitive: boolean }> = [];
  if (password.length > 0 && !(trimmedPassword.length === 0 && password.length <= 1)) {
    candidates.push({ value: password, caseInsensitive: false });
  }
  if (trimmedPassword.length > 0 && trimmedPassword !== password) {
    candidates.push({ value: trimmedPassword, caseInsensitive: false });
  }
  if (email.length > 0) {
    candidates.push({ value: email, caseInsensitive: true });
  }

  candidates.sort((a, b) => b.value.length - a.value.length);

  for (const candidate of candidates) {
    if (candidate.caseInsensitive) {
      sanitized = sanitized.replace(
        new RegExp(escapeRegExp(candidate.value), 'gi'),
        () => '[REDACTED]'
      );
    } else {
      sanitized = sanitized.split(candidate.value).join('[REDACTED]');
    }
  }

  return sanitized;
}

function parsePositiveEventId(rawId: string): number {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new RequestValidationError('ID sự kiện không hợp lệ');
  }
  return id;
}

function parseEventContent(raw: unknown, fallback?: string): string {
  if (raw === undefined) {
    if (fallback !== undefined) {
      return fallback;
    }
    throw new RequestValidationError('Nội dung thông báo không được để trống');
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new RequestValidationError('Nội dung thông báo không được để trống');
  }
  return raw.trim();
}

function parseEventTitle(raw: unknown, fallback = ''): string {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== 'string') {
    throw new RequestValidationError('Tiêu đề sự kiện không hợp lệ');
  }
  return raw.trim();
}

function parseCreatorName(raw: unknown, options: { fallback: string; allowEmptyFallback: boolean }): string {
  if (raw === undefined) {
    return options.fallback;
  }
  if (typeof raw !== 'string') {
    throw new RequestValidationError('Tên người tạo sự kiện không hợp lệ');
  }
  if (raw.length > 0 && raw.trim().length === 0) {
    throw new RequestValidationError('Tên người tạo sự kiện không được chỉ chứa khoảng trắng');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    if (options.allowEmptyFallback) {
      return options.fallback;
    }
    throw new RequestValidationError('Tên người tạo sự kiện không được để trống');
  }
  return trimmed;
}

function parseEventScope(raw: unknown, fallback: EventTargetScope): EventTargetScope {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== 'string' || !VALID_EVENT_SCOPES.has(raw as EventTargetScope)) {
    throw new RequestValidationError('Phạm vi nhóm nhận thông báo không hợp lệ');
  }
  return raw as EventTargetScope;
}

function parseTargetThreadIds(raw: unknown, fallback: string[]): string[] {
  if (raw === undefined) {
    return fallback;
  }
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new RequestValidationError('Danh sách nhóm đích không hợp lệ');
  }
  return Array.from(new Set(raw.map((id) => id.trim()).filter(Boolean)));
}

function parseEventRecurrence(raw: unknown, fallback: EventRecurrence): EventRecurrence {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== 'string' || !VALID_EVENT_RECURRENCES.has(raw as EventRecurrence)) {
    throw new RequestValidationError('Chu kỳ lặp sự kiện không hợp lệ');
  }
  return raw as EventRecurrence;
}

function parseRemindBeforeMinutes(raw: unknown, fallback: number | null): number | null {
  if (raw === undefined) {
    return fallback;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new RequestValidationError('Thời gian nhắc trước không hợp lệ');
  }
  return raw > 0 ? raw : null;
}

function parseEventAt(raw: unknown, fallback: number | null): number {
  if (raw === undefined) {
    if (fallback !== null) {
      return fallback;
    }
    throw new RequestValidationError('Thời gian diễn ra sự kiện không hợp lệ');
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new RequestValidationError('Thời gian diễn ra sự kiện không hợp lệ');
  }
  return raw;
}

function sanitizeUploadFileName(rawName: string, index: number): string {
  const unixNormalized = rawName.replace(/\\/g, '/');
  const base = path.posix.basename(unixNormalized);
  let sanitized = base
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^[\s.]+|[\s.]+$/g, '');

  if (!sanitized) {
    return `attachment-${index + 1}.bin`;
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(sanitized)) {
    sanitized = `_${sanitized}`;
  }
  if (sanitized.length > 180) {
    const ext = path.posix.extname(sanitized).slice(0, 20);
    const stem = sanitized.slice(0, 180 - ext.length).replace(/[\s.]+$/, '') || 'file';
    sanitized = `${stem}${ext}`;
  }
  return sanitized;
}

function decodeAndValidateUploads(
  rawUploads: unknown,
  existingKeptCount = 0,
  existingKeptBytes = 0
): DecodedEventUpload[] {
  if (rawUploads === undefined) {
    return [];
  }
  if (!Array.isArray(rawUploads)) {
    throw new RequestValidationError('Danh sách tệp đính kèm không hợp lệ');
  }
  if (
    rawUploads.length > MAX_EVENT_ATTACHMENTS ||
    existingKeptCount + rawUploads.length > MAX_EVENT_ATTACHMENTS
  ) {
    throw new RequestValidationError(`Chỉ được đính kèm tối đa ${MAX_EVENT_ATTACHMENTS} tệp`);
  }

  let cumulativeBytes = existingKeptBytes;
  return rawUploads.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new RequestValidationError('Thông tin tệp đính kèm không hợp lệ');
    }
    const upload = item as { fileName?: unknown; base64Data?: unknown };
    if (typeof upload.fileName !== 'string' || typeof upload.base64Data !== 'string') {
      throw new RequestValidationError('Thiếu tên tệp hoặc dữ liệu base64 cho tệp đính kèm');
    }

    const rawB64 = upload.base64Data.trim();
    const commaIdx = rawB64.indexOf(',');
    const payload =
      rawB64.startsWith('data:') && commaIdx !== -1 ? rawB64.slice(commaIdx + 1) : rawB64;
    const compact = payload.replace(/\s+/g, '');

    if (
      !compact ||
      compact.replace(/=/g, '').length === 0 ||
      compact.length % 4 === 1 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)
    ) {
      throw new RequestValidationError('Dữ liệu tệp đính kèm không đúng định dạng base64');
    }

    const buffer = Buffer.from(compact, 'base64');
    if (buffer.byteLength > MAX_EVENT_ATTACHMENT_BYTES) {
      throw new RequestValidationError('Tệp đính kèm vượt quá giới hạn tối đa 2 MB mỗi tệp');
    }
    cumulativeBytes += buffer.byteLength;
    if (cumulativeBytes > MAX_EVENT_TOTAL_ATTACHMENT_BYTES) {
      throw new RequestValidationError(
        'Tổng dung lượng tệp đính kèm của sự kiện vượt quá giới hạn tối đa 4 MB'
      );
    }

    return {
      safeBaseName: sanitizeUploadFileName(upload.fileName, idx),
      buffer
    };
  });
}

function resolveUniqueFileName(baseName: string, usedNames: Set<string>): string {
  const lowerUsed = new Set(Array.from(usedNames, (name) => name.toLowerCase()));
  if (!lowerUsed.has(baseName.toLowerCase())) {
    usedNames.add(baseName);
    return baseName;
  }

  const ext = path.posix.extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  let counter = 1;
  while (true) {
    const candidate = `${stem}-${counter}${ext}`;
    if (!lowerUsed.has(candidate.toLowerCase())) {
      usedNames.add(candidate);
      return candidate;
    }
    counter += 1;
  }
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedBase + path.sep);
}

function writeEventUploadsToDisk(
  eventAttachmentsDir: string,
  eventId: number,
  uploads: DecodedEventUpload[],
  reservedNames: string[] = []
): { attachments: EventAttachment[]; blobs: EventBlobRecord[] } {
  if (uploads.length === 0) {
    return { attachments: [], blobs: [] };
  }

  const resolvedBase = path.resolve(eventAttachmentsDir);
  const resolvedEventDir = path.resolve(resolvedBase, String(eventId));
  if (!isInsideDir(resolvedBase, resolvedEventDir)) {
    throw new RequestValidationError('Thư mục lưu tệp đính kèm không hợp lệ');
  }

  fs.mkdirSync(resolvedEventDir, { recursive: true });
  const usedNames = new Set(reservedNames);
  const writtenPaths: string[] = [];
  const attachments: EventAttachment[] = [];
  const blobs: EventBlobRecord[] = [];

  try {
    for (const upload of uploads) {
      const finalName = resolveUniqueFileName(upload.safeBaseName, usedNames);
      const targetPath = path.resolve(resolvedEventDir, finalName);
      if (!isInsideDir(resolvedEventDir, targetPath)) {
        throw new RequestValidationError('Đường dẫn tệp đính kèm không hợp lệ');
      }
      fs.writeFileSync(targetPath, upload.buffer);
      writtenPaths.push(targetPath);
      attachments.push({
        filePath: targetPath,
        originalName: finalName,
        fileSize: upload.buffer.byteLength
      });
      blobs.push({
        fileName: path.basename(targetPath),
        data: upload.buffer
      });
    }
    return { attachments, blobs };
  } catch (err) {
    for (const p of writtenPaths) {
      try {
        fs.rmSync(p, { force: true });
      } catch {
        // Best-effort rollback of partially written files
      }
    }
    throw err;
  }
}

async function resolveKeptEventBlobs(
  db: AppDatabase,
  eventId: number,
  keptAttachments: EventAttachment[],
  preloadedDbBlobs?: EventBlobRecord[]
): Promise<{ blobs: EventBlobRecord[]; totalBytes: number }> {
  if (keptAttachments.length === 0) {
    return { blobs: [], totalBytes: 0 };
  }

  let dbBlobs: EventBlobRecord[] | null = preloadedDbBlobs ?? null;
  const blobs: EventBlobRecord[] = [];
  let totalBytes = 0;

  for (const att of keptAttachments) {
    const nativeBase = path.basename(att.filePath);
    const winBase = path.win32.basename(att.filePath);
    let buffer: Buffer | null = null;

    try {
      buffer = fs.readFileSync(att.filePath);
    } catch {
      if (dbBlobs === null) {
        dbBlobs = await db.getEventAttachmentBlobs(eventId);
      }
      const matched =
        dbBlobs.find((b) => b.fileName === nativeBase || b.fileName === winBase) ??
        dbBlobs.find((b) => b.fileName === att.originalName);
      if (matched) {
        buffer = matched.data;
      }
    }

    if (buffer) {
      const fileName = nativeBase || winBase || att.originalName || 'attachment.bin';
      blobs.push({ fileName, data: buffer });
      totalBytes += buffer.byteLength;
    } else {
      totalBytes += Math.max(0, att.fileSize);
    }
  }

  return { blobs, totalBytes };
}

function removeEventAttachmentFiles(
  eventAttachmentsDir: string,
  eventId: number,
  filePaths: string[]
): void {
  const resolvedEventDir = path.resolve(eventAttachmentsDir, String(eventId));
  for (const filePath of filePaths) {
    if (isInsideDir(resolvedEventDir, filePath)) {
      try {
        fs.rmSync(path.resolve(filePath), { force: true });
      } catch {
        // Best-effort cleanup of removed attachment
      }
    }
  }
}

function removeEventAttachmentDir(eventAttachmentsDir: string, eventId: number): void {
  const resolvedBase = path.resolve(eventAttachmentsDir);
  const resolvedEventDir = path.resolve(resolvedBase, String(eventId));
  if (isInsideDir(resolvedBase, resolvedEventDir)) {
    try {
      fs.rmSync(resolvedEventDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of attachment directory
    }
  }
}

export async function createAppServer(deps: AppServerDeps): Promise<{
  fastify: FastifyInstance;
  listen(port: number, host?: string): Promise<string>;
  broadcast(event: WsServerEvent): void;
  broadcastState(): Promise<void>;
  close(): Promise<void>;
}> {
  const eventAttachmentsDir = path.resolve(
    deps.eventAttachmentsDir ?? path.join(os.tmpdir(), 'au-event-attachments')
  );

  const fastify = Fastify({
    logger: false,
    trustProxy: false
  });

  await fastify.register(fastifyWebsocket);

  const defaultStaticDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../ui'
  );
  const candidateStaticDir = deps.staticDir
    ? path.resolve(deps.staticDir)
    : fs.existsSync(defaultStaticDir)
      ? defaultStaticDir
      : path.resolve(process.cwd(), 'dist/ui');

  const hasStaticUi = fs.existsSync(path.join(candidateStaticDir, 'index.html'));
  if (hasStaticUi) {
    await fastify.register(fastifyStatic, {
      root: candidateStaticDir,
      prefix: '/',
      wildcard: true
    });
  }

  const wsClients = new Set<WebSocket>();
  const sessionStore = deps.sessionStore ?? new AdminSessionStore();
  const allowCredentialLogin = Boolean(deps.allowCredentialLogin);
  const canUseLocalBrowserLogin = Boolean(deps.canUseLocalBrowserLogin);

  function getGeminiKeyStatus(): {
    hasGeminiApiKey: boolean;
    geminiApiKeySource: GeminiApiKeySource;
  } {
    if (deps.db.hasGeminiApiKey()) {
      return { hasGeminiApiKey: true, geminiApiKeySource: 'db' };
    }
    if ((deps.envGeminiApiKey ?? '').trim().length > 0) {
      return { hasGeminiApiKey: true, geminiApiKeySource: 'env' };
    }
    return { hasGeminiApiKey: false, geminiApiKeySource: 'none' };
  }

  function broadcast(event: WsServerEvent): void {
    const payload = JSON.stringify(event);
    for (const client of wsClients) {
      if (client.readyState === WS_OPEN_STATE) {
        try {
          client.send(payload);
        } catch {
          // Ignore transient send errors on closing sockets
        }
      }
    }
  }

  async function broadcastState(): Promise<void> {
    broadcast({
      type: 'state_updated',
      status: deps.sessionManager.getStatus(),
      tabStatuses: deps.watcherPool.getTabStatuses(),
      lastError: deps.sessionManager.getLastError?.() ?? null,
      lastErrorAt: deps.sessionManager.getLastErrorAt?.() ?? null
    });
  }

  async function broadcastEventsUpdated(): Promise<void> {
    broadcast({
      type: 'events_updated',
      events: await deps.db.listScheduledEvents()
    });
  }

  // Auth guard for protected /api/* routes (except POST /api/auth/verify & /api/auth/logout) and /ws; /health and static assets are public
  fastify.addHook('onRequest', async (request, reply) => {
    const rawUrl = request.raw.url ?? request.url;
    const pathname = rawUrl.split('?')[0] ?? '';

    if (pathname === '/health') {
      return;
    }

    const isProtectedApi =
      pathname.startsWith('/api/') &&
      pathname !== '/api/auth/verify' &&
      pathname !== '/api/auth/logout';
    const isProtectedWs = pathname === '/ws';

    if (!isProtectedApi && !isProtectedWs) {
      return;
    }

    const remoteAddress = request.raw.socket?.remoteAddress ?? request.ip;
    const queryObj = request.query as Record<string, unknown> | undefined;
    const cookies = parseCookieHeader(request.headers.cookie);
    const sessionCookie = cookies[SESSION_COOKIE_NAME];
    const adminPassword = deps.db.getSettings().adminPassword;
    const hostHeader = request.headers.host;
    const originHeader =
      typeof request.headers.origin === 'string' ? request.headers.origin : undefined;

    if (isProtectedWs) {
      // WebSocket NEVER accepts raw adminPassword via ?token=; allow HttpOnly session cookie, one-time ticket, or trusted loopback
      const ticket = typeof queryObj?.ticket === 'string' ? queryObj.ticket : undefined;
      const validTicket = sessionStore.consumeWsTicket(ticket);
      const validSession = sessionStore.validateSession(sessionCookie);
      const validLoopback = isStrictLoopbackRequest({
        remoteAddress,
        hostHeader,
        originHeader
      });

      if (!validTicket && !validSession && !validLoopback) {
        return reply.code(401).send({
          error: 'Yêu cầu xác thực để mở kết nối thời gian thực',
          requiresPassword: true
        });
      }
      return;
    }

    const authorized = isAuthorizedRequest({
      remoteAddress,
      authHeader: request.headers.authorization,
      sessionCookie,
      sessionStore,
      hostHeader,
      originHeader,
      adminPassword
    });

    if (!authorized) {
      return reply.code(401).send({
        error: 'Yêu cầu mật khẩu quản trị khi truy cập từ xa',
        requiresPassword: true
      });
    }
  });

  // --- Public zero-query health check for Render / cron-job.org ---
  fastify.get('/health', async () => {
    return {
      ok: true,
      status: deps.sessionManager.getStatus(),
      storageMode: deps.db.getStorageMode(),
      uptimeSec: Math.floor(process.uptime())
    };
  });

  // --- Auth verification for Remote VPS / Cloud / Local admin ---
  fastify.post<{ Body?: { password?: string } }>(
    '/api/auth/verify',
    { bodyLimit: 16 * 1024 },
    async (request, reply) => {
      const remoteAddress = request.raw.socket?.remoteAddress ?? request.ip;
      const rateLimit = sessionStore.checkRateLimit(remoteAddress);
      if (!rateLimit.allowed) {
        reply.header('Retry-After', String(rateLimit.retryAfterSec));
        return reply.code(429).send({
          ok: false,
          authorized: false,
          error: 'Quá nhiều lần nhập sai mật khẩu. Vui lòng thử lại sau.'
        });
      }

      const adminPassword = deps.db.getSettings().adminPassword;
      const passwordFromBody =
        typeof request.body?.password === 'string' ? request.body.password : undefined;
      const hostHeader = request.headers.host;
      const originHeader =
        typeof request.headers.origin === 'string' ? request.headers.origin : undefined;

      const authorized = isAuthorizedRequest({
        remoteAddress,
        authHeader:
          passwordFromBody !== undefined
            ? `Bearer ${passwordFromBody}`
            : request.headers.authorization,
        hostHeader,
        originHeader,
        adminPassword
      });

      if (!authorized) {
        sessionStore.recordFailedAttempt(remoteAddress);
        return reply.code(401).send({
          ok: false,
          authorized: false,
          requiresPassword: Boolean(adminPassword.trim()),
          error: 'Mật khẩu quản trị không chính xác'
        });
      }

      sessionStore.clearRateLimit(remoteAddress);
      const { token } = sessionStore.createSession();
      const isSecure =
        request.protocol === 'https' ||
        String(request.headers['x-forwarded-proto'] ?? '').toLowerCase() === 'https';
      const cookieAttrs = [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
        'HttpOnly',
        'SameSite=Strict',
        'Path=/',
        'Max-Age=86400',
        ...(isSecure ? ['Secure'] : [])
      ];
      reply.header('Set-Cookie', cookieAttrs.join('; '));

      return {
        ok: true,
        authorized: true,
        isLoopback: isLoopbackAddress(remoteAddress),
        requiresPassword: Boolean(adminPassword.trim())
      };
    }
  );

  fastify.post('/api/auth/logout', async (request, reply) => {
    const cookies = parseCookieHeader(request.headers.cookie);
    sessionStore.revokeSession(cookies[SESSION_COOKIE_NAME]);
    reply.header(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`
    );
    return { ok: true };
  });

  fastify.post('/api/auth/ws-ticket', async () => {
    return sessionStore.issueWsTicket();
  });

  // --- WebSocket real-time state & unsend logs ---
  fastify.get('/ws', { websocket: true }, (socket) => {
    wsClients.add(socket);

    try {
      socket.send(
        JSON.stringify({
          type: 'state_updated',
          status: deps.sessionManager.getStatus(),
          tabStatuses: deps.watcherPool.getTabStatuses(),
          lastError: deps.sessionManager.getLastError?.() ?? null,
          lastErrorAt: deps.sessionManager.getLastErrorAt?.() ?? null
        } satisfies WsServerEvent)
      );
    } catch {
      // Ignore immediate close
    }

    const cleanup = () => {
      wsClients.delete(socket);
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  // --- Overview & Session Controls ---
  fastify.get('/api/overview', async () => {
    const status = deps.sessionManager.getStatus();
    const settings = deps.db.getSettings();
    const groups = deps.db.listGroups();
    const monitoredGroupsCount = groups.filter((g) => g.isMonitored).length;
    const tabStatuses = deps.watcherPool.getTabStatuses();
    const activeTabsCount = Object.values(tabStatuses).filter(
      (s) => s === 'listening' || s === 'loading'
    ).length;
    const memoryRssBytes = process.memoryUsage().rss;
    const [cacheStats, dbCounts] = await Promise.all([
      deps.cacheCleaner.getCacheStats(),
      deps.db.getTableRowCounts()
    ]);

    return {
      status,
      botName: settings.botName,
      botSenderKey: settings.botSenderKey,
      listeningEnabled: settings.listeningEnabled,
      hasAdminPassword: Boolean(settings.adminPassword.trim()),
      hasAppState: deps.sessionManager.hasConfiguredAppState(),
      canUseLocalBrowserLogin,
      allowCredentialLogin,
      browserLoginStage: deps.sessionManager.getBrowserLoginStage?.() ?? null,
      lastError: deps.sessionManager.getLastError?.() ?? null,
      lastErrorAt: deps.sessionManager.getLastErrorAt?.() ?? null,
      storageMode: deps.db.getStorageMode(),
      dbCounts,
      monitoredGroupsCount,
      totalGroupsCount: groups.length,
      activeTabsCount,
      tabStatuses,
      memoryRssBytes,
      memoryRssMb: Math.round((memoryRssBytes / (1024 * 1024)) * 10) / 10,
      cache: {
        totalBytes: cacheStats.totalBytes,
        messageCount: cacheStats.messageCount,
        maxCacheSizeMb: settings.maxCacheSizeMb,
        cacheTtlHours: settings.cacheTtlHours
      }
    };
  });

  fastify.post<{ Body?: { appStateJson?: unknown; quickCookies?: unknown } }>(
    '/api/session/appstate',
    { bodyLimit: 256 * 1024 },
    async (request, reply) => {
      const body = asBodyRecord(request.body);
      let rawAppState = '';

      if (body.quickCookies !== undefined) {
        if (
          !body.quickCookies ||
          typeof body.quickCookies !== 'object' ||
          Array.isArray(body.quickCookies)
        ) {
          return reply.code(400).send({
            error: 'Dữ liệu quickCookies không hợp lệ'
          });
        }

        const quick = body.quickCookies as Record<string, unknown>;
        const quickInput: QuickCookieInput = {
          cUser: typeof quick.cUser === 'string' ? quick.cUser : '',
          xs: typeof quick.xs === 'string' ? quick.xs : '',
          ...(typeof quick.datr === 'string' ? { datr: quick.datr } : {}),
          ...(typeof quick.sb === 'string' ? { sb: quick.sb } : {}),
          ...(typeof quick.fr === 'string' ? { fr: quick.fr } : {})
        };

        try {
          const { cookies } = buildAppStateFromQuickFields(quickInput);
          rawAppState = JSON.stringify(cookies);
        } catch (err) {
          const message =
            err instanceof Error && err.message.trim().length > 0
              ? err.message
              : 'Dữ liệu Cookie nhanh (c_user / xs) không hợp lệ';
          return reply.code(400).send({ error: message });
        }
      } else {
        rawAppState = typeof body.appStateJson === 'string' ? body.appStateJson.trim() : '';
        if (!rawAppState) {
          return reply.code(400).send({
            error: 'Vui lòng nhập chuỗi Cookie (AppState) Facebook hợp lệ'
          });
        }
      }

      try {
        const ok = await deps.sessionManager.connectWithAppState(rawAppState);
        await deps.watcherPool.syncTabs();
        await broadcastState();
        broadcast({ type: 'groups_updated', groups: deps.db.listGroups() });
        const settings = deps.db.getSettings();
        return {
          ok,
          status: deps.sessionManager.getStatus(),
          botName: settings.botName,
          botSenderKey: settings.botSenderKey,
          hasAppState: deps.sessionManager.hasConfiguredAppState(),
          lastError: deps.sessionManager.getLastError?.() ?? null,
          lastErrorAt: deps.sessionManager.getLastErrorAt?.() ?? null
        };
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : 'Không thể kết nối MQTT với Cookie (AppState) đã cung cấp';
        return reply.code(400).send({ error: message });
      }
    }
  );

  fastify.post<{ Body?: { freshLogin?: unknown } }>(
    '/api/session/browser-login',
    { bodyLimit: 16 * 1024 },
    async (request, reply) => {
    const remoteAddress = request.raw.socket?.remoteAddress ?? request.ip;
    const isLocal = isStrictLoopbackRequest({
      remoteAddress,
      hostHeader: request.headers.host,
      originHeader: typeof request.headers.origin === 'string' ? request.headers.origin : undefined
    });
    if (!isLocal) {
      return reply.code(403).send({
        error: 'Chỉ cho phép mở trình duyệt đăng nhập trực tiếp từ máy cục bộ (127.0.0.1).'
      });
    }

    if (
      !canUseLocalBrowserLogin ||
      typeof deps.sessionManager.startLocalBrowserLogin !== 'function'
    ) {
      return reply.code(400).send({
        error: 'Chế độ đăng nhập bằng trình duyệt thật không khả dụng trên máy chủ này.'
      });
    }

    try {
      const body = asBodyRecord(request.body);
      const ok = await deps.sessionManager.startLocalBrowserLogin({
        freshLogin: body.freshLogin === true
      });
      await deps.watcherPool.syncTabs();
      await broadcastState();
      broadcast({ type: 'groups_updated', groups: deps.db.listGroups() });
      const settings = deps.db.getSettings();
      return {
        ok,
        status: deps.sessionManager.getStatus(),
        botName: settings.botName,
        botSenderKey: settings.botSenderKey,
        hasAppState: deps.sessionManager.hasConfiguredAppState(),
        lastError: deps.sessionManager.getLastError?.() ?? null,
        lastErrorAt: deps.sessionManager.getLastErrorAt?.() ?? null
      };
    } catch (err) {
      await broadcastState();
      const message =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : 'Không thể hoàn tất đăng nhập bằng trình duyệt thật';
      return reply.code(400).send({ error: message });
    }
  });

  fastify.post('/api/session/browser-login/cancel', async (request, reply) => {
    const remoteAddress = request.raw.socket?.remoteAddress ?? request.ip;
    const isLocal = isStrictLoopbackRequest({
      remoteAddress,
      hostHeader: request.headers.host,
      originHeader: typeof request.headers.origin === 'string' ? request.headers.origin : undefined
    });
    if (!isLocal) {
      return reply.code(403).send({
        error: 'Chỉ cho phép huỷ đăng nhập trình duyệt trực tiếp từ máy cục bộ (127.0.0.1).'
      });
    }

    deps.sessionManager.cancelLocalBrowserLogin?.();
    await broadcastState();
    return {
      ok: true,
      status: deps.sessionManager.getStatus()
    };
  });

  fastify.post<{ Body?: { email?: unknown; password?: unknown } }>(
    '/api/session/credentials',
    { bodyLimit: 16 * 1024 },
    async (request, reply) => {
      if (!allowCredentialLogin) {
        return reply.code(403).send({
          error:
            'Đăng nhập bằng Email/Mật khẩu đã tắt mặc định để tránh lộ mật khẩu và checkpoint. Hãy dùng Trình duyệt thật hoặc Cookie.'
        });
      }

      const body = asBodyRecord(request.body);
      const email = typeof body.email === 'string' ? body.email.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';

      if (!email || password.length === 0) {
        return reply.code(400).send({
          error: 'Vui lòng nhập đầy đủ Email/SĐT và mật khẩu Facebook.'
        });
      }

      if (typeof deps.sessionManager.connectWithCredentials !== 'function') {
        return reply.code(400).send({
          error: 'Máy chủ chưa hỗ trợ đăng nhập bằng tài khoản/mật khẩu.'
        });
      }

      try {
        const ok = await deps.sessionManager.connectWithCredentials(email, password);
        await deps.watcherPool.syncTabs();
        await broadcastState();
        broadcast({ type: 'groups_updated', groups: deps.db.listGroups() });
        const settings = deps.db.getSettings();
        return {
          ok,
          status: deps.sessionManager.getStatus(),
          botName: settings.botName,
          botSenderKey: settings.botSenderKey,
          hasAppState: deps.sessionManager.hasConfiguredAppState(),
          lastError: deps.sessionManager.getLastError?.() ?? null,
          lastErrorAt: deps.sessionManager.getLastErrorAt?.() ?? null
        };
      } catch (err) {
        const rawMessage =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : 'Đăng nhập Facebook bằng tài khoản/mật khẩu thất bại';
        const safeMessage = scrubCredentialSecrets(rawMessage, email, password);
        return reply.code(400).send({ error: safeMessage });
      }
    }
  );

  fastify.delete('/api/session/appstate', async () => {
    await deps.sessionManager.clearAppStateAndStop();
    await deps.watcherPool.syncTabs();
    await broadcastState();
    return {
      ok: true,
      status: deps.sessionManager.getStatus(),
      hasAppState: deps.sessionManager.hasConfiguredAppState()
    };
  });

  fastify.post('/api/session/start-headless', async () => {
    const started = await deps.sessionManager.startHeadlessSession();
    if (started || deps.sessionManager.getStatus() === 'MONITORING') {
      await deps.watcherPool.syncTabs();
    }
    await broadcastState();
    return {
      ok: started,
      status: deps.sessionManager.getStatus(),
      lastError: deps.sessionManager.getLastError?.() ?? null,
      lastErrorAt: deps.sessionManager.getLastErrorAt?.() ?? null
    };
  });

  fastify.post('/api/session/toggle-pause', async () => {
    const currentlyEnabled = deps.db.getSettings().listeningEnabled;
    const nextEnabled = !currentlyEnabled;
    await deps.db.updateSettings({ listeningEnabled: nextEnabled });
    if (nextEnabled) {
      await deps.sessionManager.resumeMonitoring();
    } else {
      await deps.sessionManager.pauseMonitoring();
    }
    await deps.watcherPool.syncTabs();
    await broadcastState();

    return {
      ok: true,
      status: deps.sessionManager.getStatus(),
      listeningEnabled: deps.db.getSettings().listeningEnabled
    };
  });

  fastify.post<{ Body?: { expiredOnly?: boolean } }>('/api/cache/clear', async (request) => {
    const cleanupRes = request.body?.expiredOnly
      ? await deps.cacheCleaner.runCleanupNow()
      : await deps.cacheCleaner.clearAllNow();

    const cache = await deps.cacheCleaner.getCacheStats();
    return {
      ok: true,
      deletedMessages: cleanupRes.deletedMessages,
      freedBytes: cleanupRes.freedBytes,
      prunedLogs: cleanupRes.prunedLogs,
      cache
    };
  });

  // --- Groups Management ---
  fastify.get('/api/groups', async () => {
    return {
      groups: deps.db.listGroups(),
      tabStatuses: deps.watcherPool.getTabStatuses()
    };
  });

  fastify.post('/api/groups/scan', async (_request, reply) => {
    const client = deps.sessionManager.getClient();
    if (!client) {
      return reply.code(400).send({
        error: 'Chưa kết nối MQTT. Hãy nhập Cookie (AppState) trước khi quét nhóm.'
      });
    }

    try {
      const groups = await deps.groupDiscovery.scanGroups(client);
      const summary = deps.groupDiscovery.getLastScanSummary?.();
      broadcast({ type: 'groups_updated', groups });
      return {
        groups,
        tabStatuses: deps.watcherPool.getTabStatuses(),
        ...(summary
          ? {
              discoveredCount: summary.discoveredCount,
              groupCount: summary.groupCount
            }
          : {})
      };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Không thể quét danh sách nhóm từ Messenger';
      return reply.code(400).send({ error: message });
    }
  });

  fastify.delete('/api/groups/unmonitored', async () => {
    const removedCount = await deps.db.deleteUnmonitoredGroups();
    const groups = deps.db.listGroups();
    const tabStatuses = deps.watcherPool.getTabStatuses();
    broadcast({ type: 'groups_updated', groups });
    await broadcastState();
    return {
      ok: true,
      removedCount,
      groups,
      tabStatuses
    };
  });

  fastify.post<{ Body?: { url?: string; rawUrl?: string; name?: string } }>(
    '/api/groups/manual',
    async (request, reply) => {
      const rawUrl = (request.body?.url ?? request.body?.rawUrl ?? '').trim();
      const customName =
        typeof request.body?.name === 'string' && request.body.name.trim().length > 0
          ? request.body.name.trim()
          : undefined;

      if (!rawUrl) {
        return reply.code(400).send({ error: 'Vui lòng nhập đường dẫn URL nhóm Messenger' });
      }

      try {
        const group = await deps.groupDiscovery.addManualGroupUrl(rawUrl, customName);
        const groups = deps.db.listGroups();
        broadcast({ type: 'groups_updated', groups });
        return reply.code(201).send({ group, groups });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'URL nhóm không hợp lệ';
        return reply.code(400).send({ error: message });
      }
    }
  );

  fastify.patch<{
    Params: { threadId: string };
    Body?: {
      isMonitored?: boolean;
      antiUnsendEnabled?: boolean;
      botCommandsEnabled?: boolean;
      autoTranslateEnabled?: boolean;
    };
  }>('/api/groups/:threadId', async (request, reply) => {
    const body = request.body ?? {};
    const hasMonitored = typeof body.isMonitored === 'boolean';
    const hasAntiUnsend = typeof body.antiUnsendEnabled === 'boolean';
    const hasBotCommands = typeof body.botCommandsEnabled === 'boolean';
    const hasAutoTranslate = typeof body.autoTranslateEnabled === 'boolean';

    if (!hasMonitored && !hasAntiUnsend && !hasBotCommands && !hasAutoTranslate) {
      return reply.code(400).send({
        error:
          'Cần cung cấp ít nhất một trường boolean hợp lệ (isMonitored, antiUnsendEnabled, botCommandsEnabled, autoTranslateEnabled)'
      });
    }

    const updated = await deps.db.updateGroupSettings(request.params.threadId, {
      ...(hasMonitored ? { isMonitored: body.isMonitored } : {}),
      ...(hasAntiUnsend ? { antiUnsendEnabled: body.antiUnsendEnabled } : {}),
      ...(hasBotCommands ? { botCommandsEnabled: body.botCommandsEnabled } : {}),
      ...(hasAutoTranslate ? { autoTranslateEnabled: body.autoTranslateEnabled } : {})
    });
    if (!updated) {
      return reply.code(404).send({ error: 'Không tìm thấy nhóm cần cập nhật' });
    }

    if (hasMonitored) {
      await deps.watcherPool.syncTabs();
    }
    const groups = deps.db.listGroups();
    broadcast({ type: 'groups_updated', groups });
    await broadcastState();

    return {
      group: updated,
      tabStatuses: deps.watcherPool.getTabStatuses()
    };
  });

  // --- Ignore List & Recent Senders ---
  fastify.get('/api/ignore-list', async () => {
    return {
      rules: deps.db.listIgnoredUsers()
    };
  });

  fastify.post<{
    Body?: {
      scopeThreadId?: string | null;
      matchType?: IgnoreMatchType;
      matchValue?: string;
      note?: string;
    };
  }>('/api/ignore-list', async (request, reply) => {
    const matchType = request.body?.matchType;
    const matchValue = (request.body?.matchValue ?? '').trim();
    const note = (request.body?.note ?? '').trim();
    const scopeRaw = request.body?.scopeThreadId;
    const scopeThreadId =
      typeof scopeRaw === 'string' && scopeRaw.trim().length > 0 ? scopeRaw.trim() : null;

    if (matchType !== 'sender_key' && matchType !== 'display_name') {
      return reply.code(400).send({ error: 'Loại đối chiếu (matchType) không hợp lệ' });
    }
    if (!matchValue) {
      return reply.code(400).send({ error: 'Giá trị tên hoặc định danh cần bỏ qua không được để trống' });
    }

    const effectiveMatchType: IgnoreMatchType = isLikelyProfileUrlOrUid(matchValue)
      ? 'sender_key'
      : matchType;

    let resolvedSenderKey: string | null = null;
    if (effectiveMatchType === 'sender_key') {
      const normalized = normalizeSenderKey(matchValue);
      if (/^[1-9]\d{4,24}$/.test(normalized)) {
        resolvedSenderKey = normalized;
      } else if (typeof deps.sessionManager.resolveProfileSenderKey === 'function') {
        resolvedSenderKey = await deps.sessionManager
          .resolveProfileSenderKey(matchValue)
          .catch(() => null);
      }
    }

    const rule = await deps.db.addIgnoredUser({
      scopeThreadId,
      matchType: effectiveMatchType,
      matchValue,
      resolvedSenderKey,
      note
    });

    return reply.code(201).send({ rule });
  });

  fastify.delete<{ Params: { id: string } }>('/api/ignore-list/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'ID quy tắc không hợp lệ' });
    }

    const removed = await deps.db.removeIgnoredUser(id);
    if (!removed) {
      return reply.code(404).send({ error: 'Không tìm thấy quy tắc bỏ qua' });
    }

    return { ok: true, removedId: id };
  });

  fastify.get<{ Querystring?: { limit?: string } }>('/api/recent-senders', async (request) => {
    const parsedLimit = Number(request.query?.limit ?? 50);
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(200, Math.max(1, Math.floor(parsedLimit)))
      : 50;

    return {
      senders: await deps.db.listRecentSenders(limit)
    };
  });

  // --- Scheduled Events & Event Delivery Logs ---
  fastify.get('/api/events', async () => {
    const [events, deliveries] = await Promise.all([
      deps.db.listScheduledEvents(),
      deps.db.listEventDeliveries(100)
    ]);
    return {
      events,
      deliveries
    };
  });

  fastify.post('/api/events', { bodyLimit: EVENT_BODY_LIMIT_BYTES }, async (request, reply) => {
    let body: Record<string, unknown>;
    try {
      body = asBodyRecord(request.body);
      const settings = deps.db.getSettings();
      const title = parseEventTitle(body.title);
      const content = parseEventContent(body.content);
      const creatorFallback = settings.botName?.trim() || 'Quản trị viên';
      const creatorName = parseCreatorName(body.creatorName, {
        fallback: creatorFallback,
        allowEmptyFallback: true
      });
      const targetScope = parseEventScope(body.targetScope, 'all_monitored');
      const parsedThreadIds = parseTargetThreadIds(body.targetThreadIds, []);
      if (targetScope === 'specific' && parsedThreadIds.length === 0) {
        throw new RequestValidationError('Vui lòng chọn ít nhất một nhóm nhận thông báo');
      }
      const targetThreadIds = targetScope === 'specific' ? parsedThreadIds : [];
      const recurrence = parseEventRecurrence(body.recurrence, 'once');
      if (body.sendImmediately !== undefined && typeof body.sendImmediately !== 'boolean') {
        throw new RequestValidationError('Tham số sendImmediately phải là boolean');
      }
      const sendImmediately = body.sendImmediately === true;
      const now = Date.now();
      const eventAt = parseEventAt(body.eventAt, sendImmediately ? now : null);
      const remindBeforeMinutes = parseRemindBeforeMinutes(body.remindBeforeMinutes, null);
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        throw new RequestValidationError('Tham số enabled phải là boolean');
      }
      const enabled =
        sendImmediately && recurrence === 'once'
          ? Boolean(deps.eventScheduler)
          : sendImmediately && deps.eventScheduler
            ? true
            : (body.enabled ?? true);
      const decodedUploads = decodeAndValidateUploads(body.uploads);

      const nextRunAt = sendImmediately
        ? recurrence === 'once'
          ? null
          : computeNextRunAtUtc7(eventAt, recurrence, now)
        : eventAt;
      const status = sendImmediately
        ? deps.eventScheduler
          ? recurrence === 'once'
            ? 'running'
            : 'scheduled'
          : recurrence === 'once'
            ? 'failed'
            : enabled
              ? 'scheduled'
              : 'paused'
        : enabled
          ? 'scheduled'
          : 'paused';
      const initialLastError =
        sendImmediately && !deps.eventScheduler ? 'Bộ lập lịch sự kiện chưa sẵn sàng' : null;

      const hasUploads = decodedUploads.length > 0;
      const created = await deps.db.createScheduledEvent({
        title,
        content,
        creatorName,
        createdSource: 'dashboard',
        targetScope,
        targetThreadIds,
        recurrence,
        eventAt,
        nextRunAt,
        remindBeforeMinutes,
        attachments: [],
        enabled: hasUploads ? false : enabled,
        status: hasUploads ? 'paused' : status,
        lastError: initialLastError
      });

      try {
        if (hasUploads) {
          const { attachments: savedAttachments, blobs } = writeEventUploadsToDisk(
            eventAttachmentsDir,
            created.id,
            decodedUploads
          );
          await deps.db.saveEventAttachmentBlobs(created.id, blobs);
          await deps.db.updateScheduledEvent(created.id, {
            enabled,
            status,
            attachments: savedAttachments
          });
        }
      } catch (err) {
        await deps.db.deleteScheduledEvent(created.id);
        removeEventAttachmentDir(eventAttachmentsDir, created.id);
        throw err;
      }

      const event = (await deps.db.getScheduledEvent(created.id)) ?? created;
      await broadcastEventsUpdated();

      if (sendImmediately && deps.eventScheduler) {
        let sendResult: { ok: boolean; sentCount: number; failedCount: number; error?: string };
        try {
          sendResult = await deps.eventScheduler.sendEventNow(event.id, {
            markCompletedIfOnce: true
          });
        } catch (sendErr) {
          sendResult = {
            ok: false,
            sentCount: 0,
            failedCount: 0,
            error:
              sendErr instanceof Error && sendErr.message.trim().length > 0
                ? sendErr.message
                : 'Không thể gửi thông báo ngay lập tức'
          };
        }

        const latestEvent = await deps.db.getScheduledEvent(event.id);
        if (
          latestEvent &&
          recurrence === 'once' &&
          (latestEvent.status === 'running' || !sendResult.ok)
        ) {
          await deps.db.updateScheduledEvent(event.id, {
            enabled: false,
            status: 'failed',
            nextRunAt: null,
            lastError:
              sendResult.error?.trim() ||
              latestEvent.lastError ||
              'Không thể gửi thông báo ngay lập tức'
          });
        } else if (latestEvent && recurrence !== 'once' && !sendResult.ok) {
          await deps.db.updateScheduledEvent(event.id, {
            lastError: sendResult.error?.trim() || 'Không thể gửi thông báo ngay lập tức'
          });
        }

        await broadcastEventsUpdated();
        return reply.code(201).send({
          event: (await deps.db.getScheduledEvent(event.id)) ?? event,
          sendResult
        });
      }

      if (deps.eventScheduler) {
        void Promise.resolve(deps.eventScheduler.runTickNow()).catch(() => {
          // Non-blocking background scheduler kick
        });
      }

      return reply.code(201).send({ event });
    } catch (err) {
      if (err instanceof RequestValidationError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  fastify.put<{ Params: { id: string } }>(
    '/api/events/:id',
    { bodyLimit: EVENT_BODY_LIMIT_BYTES },
    async (request, reply) => {
      try {
        const id = parsePositiveEventId(request.params.id);
        const existing = await deps.db.getScheduledEvent(id);
        if (!existing) {
          return reply.code(404).send({ error: 'Không tìm thấy sự kiện' });
        }

        const body = asBodyRecord(request.body);
        const title = parseEventTitle(body.title, existing.title);
        const content = parseEventContent(body.content, existing.content);
        const creatorName = parseCreatorName(body.creatorName, {
          fallback: existing.creatorName,
          allowEmptyFallback: false
        });
        const targetScope = parseEventScope(body.targetScope, existing.targetScope);
        const parsedThreadIds = parseTargetThreadIds(body.targetThreadIds, existing.targetThreadIds);
        if (targetScope === 'specific' && parsedThreadIds.length === 0) {
          throw new RequestValidationError('Vui lòng chọn ít nhất một nhóm nhận thông báo');
        }
        const targetThreadIds = targetScope === 'specific' ? parsedThreadIds : [];
        const recurrence = parseEventRecurrence(body.recurrence, existing.recurrence);
        const eventAt = parseEventAt(body.eventAt, existing.eventAt);
        const remindBeforeMinutes = parseRemindBeforeMinutes(
          body.remindBeforeMinutes,
          existing.remindBeforeMinutes
        );
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
          throw new RequestValidationError('Tham số enabled phải là boolean');
        }
        const enabled = body.enabled ?? existing.enabled;

        let keptAttachments = existing.attachments;
        let removedAttachments: EventAttachment[] = [];
        if (body.keepAttachmentPaths !== undefined) {
          if (
            !Array.isArray(body.keepAttachmentPaths) ||
            body.keepAttachmentPaths.some((item) => typeof item !== 'string')
          ) {
            throw new RequestValidationError('Danh sách tệp giữ lại không hợp lệ');
          }
          const keepSet = new Set(body.keepAttachmentPaths.map((p) => path.resolve(p)));
          keptAttachments = existing.attachments.filter((att) =>
            keepSet.has(path.resolve(att.filePath))
          );
          removedAttachments = existing.attachments.filter(
            (att) => !keepSet.has(path.resolve(att.filePath))
          );
        }

        const hasUploadCandidates = Array.isArray(body.uploads) && body.uploads.length > 0;
        const attachmentsChanged = removedAttachments.length > 0 || hasUploadCandidates;
        const previousBlobs = attachmentsChanged ? await deps.db.getEventAttachmentBlobs(id) : [];

        const keptResolved =
          attachmentsChanged && keptAttachments.length > 0
            ? await resolveKeptEventBlobs(deps.db, id, keptAttachments, previousBlobs)
            : {
                blobs: [] as EventBlobRecord[],
                totalBytes: keptAttachments.reduce((sum, att) => sum + Math.max(0, att.fileSize), 0)
              };

        const decodedUploads = decodeAndValidateUploads(
          body.uploads,
          keptAttachments.length,
          keptResolved.totalBytes
        );

        // Snapshot any removed disk files before writing new uploads so rollback can restore same-named replacements
        const resolvedEventDir = path.resolve(eventAttachmentsDir, String(id));
        const removedDiskBackups = new Map<string, Buffer>();
        for (const att of removedAttachments) {
          const resolvedPath = path.resolve(att.filePath);
          if (isInsideDir(resolvedEventDir, resolvedPath)) {
            try {
              removedDiskBackups.set(resolvedPath, fs.readFileSync(resolvedPath));
            } catch {
              // File may already be absent on ephemeral disk
            }
          }
        }

        let written: { attachments: EventAttachment[]; blobs: EventBlobRecord[] } = {
          attachments: [],
          blobs: []
        };
        let blobsOverwritten = false;
        let updated: Awaited<ReturnType<typeof deps.db.updateScheduledEvent>> = null;
        try {
          if (decodedUploads.length > 0) {
            written = writeEventUploadsToDisk(
              eventAttachmentsDir,
              id,
              decodedUploads,
              keptAttachments.map((att) => path.basename(att.filePath))
            );
          }

          if (attachmentsChanged) {
            await deps.db.saveEventAttachmentBlobs(id, [...keptResolved.blobs, ...written.blobs]);
            blobsOverwritten = true;
          }

          updated = await deps.db.updateScheduledEvent(id, {
            title,
            content,
            creatorName,
            targetScope,
            targetThreadIds,
            recurrence,
            eventAt,
            nextRunAt: eventAt,
            remindBeforeMinutes,
            lastReminderForRunAt: null,
            attachments: [...keptAttachments, ...written.attachments],
            enabled,
            status: enabled ? 'scheduled' : 'paused',
            lastError: null
          });
        } catch (persistErr) {
          if (written.attachments.length > 0) {
            removeEventAttachmentFiles(
              eventAttachmentsDir,
              id,
              written.attachments.map((att) => att.filePath)
            );
          }
          for (const [backupPath, backupBuf] of removedDiskBackups.entries()) {
            if (!fs.existsSync(backupPath)) {
              try {
                fs.mkdirSync(path.dirname(backupPath), { recursive: true });
                fs.writeFileSync(backupPath, backupBuf);
              } catch {
                // Best-effort restore of overwritten removed file
              }
            }
          }
          if (blobsOverwritten) {
            await deps.db.saveEventAttachmentBlobs(id, previousBlobs).catch(() => undefined);
          }
          throw persistErr;
        }

        // Delete removed attachments from disk only after both DB blob and event row updates succeed
        if (removedAttachments.length > 0) {
          const writtenPathSet = new Set(written.attachments.map((att) => path.resolve(att.filePath)));
          const pathsToDelete = removedAttachments
            .map((att) => att.filePath)
            .filter((filePath) => !writtenPathSet.has(path.resolve(filePath)));
          if (pathsToDelete.length > 0) {
            removeEventAttachmentFiles(eventAttachmentsDir, id, pathsToDelete);
          }
        }

        await broadcastEventsUpdated();
        return { event: updated };
      } catch (err) {
        if (err instanceof RequestValidationError) {
          return reply.code(400).send({ error: err.message });
        }
        throw err;
      }
    }
  );

  fastify.patch<{ Params: { id: string } }>('/api/events/:id/toggle', async (request, reply) => {
    try {
      const id = parsePositiveEventId(request.params.id);
      const body = asBodyRecord(request.body);
      if (typeof body.enabled !== 'boolean') {
        throw new RequestValidationError('Trường enabled (boolean) là bắt buộc');
      }

      const existing = await deps.db.getScheduledEvent(id);
      if (!existing) {
        return reply.code(404).send({ error: 'Không tìm thấy sự kiện' });
      }

      const enabled = body.enabled;
      const status = enabled
        ? existing.nextRunAt
          ? 'scheduled'
          : 'completed'
        : 'paused';
      const updated = await deps.db.updateScheduledEvent(id, { enabled, status });
      await broadcastEventsUpdated();
      return { event: updated };
    } catch (err) {
      if (err instanceof RequestValidationError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  fastify.post<{ Params: { id: string } }>('/api/events/:id/send-now', async (request, reply) => {
    try {
      const id = parsePositiveEventId(request.params.id);
      const existing = await deps.db.getScheduledEvent(id);
      if (!existing) {
        return reply.code(404).send({ error: 'Không tìm thấy sự kiện' });
      }
      if (!deps.eventScheduler) {
        return reply.code(503).send({ error: 'Bộ lập lịch sự kiện chưa sẵn sàng' });
      }

      const result = await deps.eventScheduler.sendEventNow(id);
      await broadcastEventsUpdated();
      return {
        ok: result.ok,
        result,
        event: await deps.db.getScheduledEvent(id)
      };
    } catch (err) {
      if (err instanceof RequestValidationError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  fastify.delete<{ Params: { id: string } }>('/api/events/:id', async (request, reply) => {
    try {
      const id = parsePositiveEventId(request.params.id);
      let deleted = false;
      if (deps.eventScheduler) {
        deleted = await deps.eventScheduler.deleteEventWithFiles(id);
      } else {
        const removed = await deps.db.deleteScheduledEvent(id);
        deleted = removed !== null;
        if (deleted) {
          removeEventAttachmentDir(eventAttachmentsDir, id);
        }
      }

      if (!deleted) {
        return reply.code(404).send({ error: 'Không tìm thấy sự kiện' });
      }

      await broadcastEventsUpdated();
      return { ok: true, removedId: id };
    } catch (err) {
      if (err instanceof RequestValidationError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  // --- Unsend Logs & App Settings ---
  fastify.get<{ Querystring?: { limit?: string } }>('/api/logs', async (request) => {
    const parsedLimit = Number(request.query?.limit ?? 100);
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(500, Math.max(1, Math.floor(parsedLimit)))
      : 100;

    return {
      logs: await deps.db.listUnsendLogs(limit)
    };
  });

  fastify.get('/api/settings', async () => {
    const raw = deps.db.getSettings();
    return {
      settings: {
        ...raw,
        adminPassword: ''
      },
      hasAdminPassword: Boolean(raw.adminPassword.trim()),
      hasAppState: deps.sessionManager.hasConfiguredAppState(),
      ...getGeminiKeyStatus()
    };
  });

  fastify.put<{
    Body?: Partial<AppSettings> & {
      clearAdminPassword?: boolean;
      geminiApiKey?: string;
      clearGeminiApiKey?: boolean;
    };
  }>(
    '/api/settings',
    async (request, reply) => {
      const body = request.body ?? {};
      const prev = deps.db.getSettings();
      const patch: Partial<AppSettings> = {};

      if (typeof body.listeningEnabled === 'boolean') {
        patch.listeningEnabled = body.listeningEnabled;
      }
      if (typeof body.resendTemplate === 'string') {
        const trimmed = body.resendTemplate.trim();
        if (!trimmed) {
          return reply.code(400).send({ error: 'Mẫu câu gửi lại không được để trống' });
        }
        patch.resendTemplate = trimmed;
      }
      if (typeof body.cacheTtlHours === 'number' && Number.isFinite(body.cacheTtlHours)) {
        patch.cacheTtlHours = Math.max(1, Math.round(body.cacheTtlHours));
      }
      if (typeof body.maxCacheSizeMb === 'number' && Number.isFinite(body.maxCacheSizeMb)) {
        patch.maxCacheSizeMb = Math.max(64, Math.round(body.maxCacheSizeMb));
      }
      if (body.clearAdminPassword === true) {
        patch.adminPassword = '';
      } else if (typeof body.adminPassword === 'string' && body.adminPassword.trim().length > 0) {
        patch.adminPassword = body.adminPassword.trim();
      }
      if (typeof body.runOnStartup === 'boolean') {
        patch.runOnStartup = body.runOnStartup;
      }
      if (typeof body.port === 'number' && Number.isInteger(body.port) && body.port > 0 && body.port <= 65535) {
        patch.port = body.port;
      }
      if (typeof body.eventCommandsEnabled === 'boolean') {
        patch.eventCommandsEnabled = body.eventCommandsEnabled;
      }
      if (typeof body.eventTemplate === 'string') {
        const trimmed = body.eventTemplate.trim();
        if (!trimmed) {
          return reply.code(400).send({ error: 'Mẫu thông báo sự kiện không được để trống' });
        }
        patch.eventTemplate = trimmed;
      }
      if (
        typeof body.eventInterGroupDelayMs === 'number' &&
        Number.isFinite(body.eventInterGroupDelayMs)
      ) {
        patch.eventInterGroupDelayMs = Math.min(
          15000,
          Math.max(1000, Math.round(body.eventInterGroupDelayMs))
        );
      }
      if (typeof body.translateModel === 'string') {
        const trimmed = body.translateModel.trim();
        if (!trimmed) {
          return reply.code(400).send({ error: 'Tên model dịch không được để trống' });
        }
        patch.translateModel = trimmed;
      }
      if (
        typeof body.translateContextCount === 'number' &&
        Number.isFinite(body.translateContextCount)
      ) {
        patch.translateContextCount = Math.min(
          20,
          Math.max(0, Math.round(body.translateContextCount))
        );
      }
      if (typeof body.translateTemplate === 'string') {
        const trimmed = body.translateTemplate.trim();
        if (!trimmed) {
          return reply.code(400).send({ error: 'Mẫu tin nhắn dịch không được để trống' });
        }
        patch.translateTemplate = trimmed;
      }

      if (body.clearGeminiApiKey === true) {
        await deps.db.updateGeminiApiKey('');
      } else if (typeof body.geminiApiKey === 'string' && body.geminiApiKey.trim().length > 0) {
        await deps.db.updateGeminiApiKey(body.geminiApiKey.trim());
      }

      const settings = await deps.db.updateSettings(patch);

      if (
        typeof patch.runOnStartup === 'boolean' &&
        patch.runOnStartup !== prev.runOnStartup &&
        deps.onRunOnStartupChange
      ) {
        await deps.onRunOnStartupChange(settings.runOnStartup);
      }

      if (
        typeof patch.listeningEnabled === 'boolean' &&
        patch.listeningEnabled !== prev.listeningEnabled
      ) {
        if (settings.listeningEnabled) {
          await deps.sessionManager.resumeMonitoring();
        } else {
          await deps.sessionManager.pauseMonitoring();
        }
        await deps.watcherPool.syncTabs();
        await broadcastState();
      }

      const hadPassword = prev.adminPassword.trim().length > 0;
      const hasAdminPassword = settings.adminPassword.trim().length > 0;

      return {
        settings: {
          ...settings,
          adminPassword: ''
        },
        hasAdminPassword,
        hasAppState: deps.sessionManager.hasConfiguredAppState(),
        ...getGeminiKeyStatus(),
        requiresRestartForRemoteBind: !hadPassword && hasAdminPassword
      };
    }
  );

  if (hasStaticUi) {
    fastify.setNotFoundHandler((request, reply) => {
      const rawUrl = request.raw.url ?? request.url;
      if (rawUrl.startsWith('/api/') || rawUrl.startsWith('/ws')) {
        return reply.code(404).send({ error: 'Not Found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return {
    fastify,
    async listen(port: number, host = '127.0.0.1'): Promise<string> {
      return await fastify.listen({ port, host });
    },
    broadcast,
    broadcastState,
    async close(): Promise<void> {
      for (const client of wsClients) {
        try {
          client.close();
        } catch {
          // Ignore close errors
        }
      }
      wsClients.clear();
      await fastify.close();
    }
  };
}
