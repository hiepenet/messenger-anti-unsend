import fs from 'node:fs';
import { createRequire } from 'node:module';
import type {
  Ws3FcaApi,
  Ws3FcaListenHandle,
  Ws3FcaLoginFn,
  Ws3FcaLoginOptions,
  Ws3FcaModule,
  Ws3FcaRawAttachment,
  Ws3FcaRawEvent,
  Ws3FcaSendMessagePayload,
  Ws3FcaThreadInfo,
  Ws3FcaUserInfo
} from '../types/ws3-fca.js';
import {
  isGenericFacebookName,
  normalizeFcaCookieEntry,
  type FcaCookieEntry,
  type MessengerApiClient,
  type MessengerTransport,
  type MqttAttachmentKind,
  type MqttIncomingAttachment,
  type MqttIncomingEvent,
  type MqttThreadSummary
} from './mqtt-types.js';

const DEFAULT_LOGIN_OPTIONS: Ws3FcaLoginOptions = {
  listenEvents: true,
  selfListen: false,
  updatePresence: false,
  autoMarkDelivery: false,
  autoMarkRead: false,
  online: false,
  autoReconnect: false
};

const WS3_FCA_INTERNAL_CACHE_RE = /[\\/]node_modules[\\/]ws3-fca[\\/](?:module|src)[\\/]/i;

const SUPPORTED_ATTACHMENT_KINDS = new Set<MqttAttachmentKind>([
  'photo',
  'animated_image',
  'sticker',
  'video',
  'audio',
  'file'
]);

function pickNonEmptyString(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    } else if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return String(candidate);
    }
  }
  return null;
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return Date.now();
}

function toError(raw: unknown): Error {
  if (raw instanceof Error) {
    return raw;
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const msg =
      pickNonEmptyString(
        obj.message,
        obj.error,
        obj.errorSummary,
        obj.errorDescription,
        obj.type
      ) ?? 'Lỗi kết nối Facebook Messenger';
    const err = new Error(msg);
    for (const [k, v] of Object.entries(obj)) {
      if (k !== 'message' && k !== 'stack') {
        (err as unknown as Record<string, unknown>)[k] = v;
      }
    }
    return err;
  }
  return new Error(typeof raw === 'string' && raw.trim() ? raw : String(raw ?? 'Unknown error'));
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function invokeCallbackOrPromise<T>(
  invoker: (cb: (err: unknown, result: T) => void) => unknown
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cb = (err: unknown, result: T) => {
      if (settled) return;
      settled = true;
      if (err) {
        reject(toError(err));
      } else {
        resolve(result);
      }
    };

    try {
      const maybePromise = invoker(cb);
      if (isPromiseLike<T>(maybePromise)) {
        maybePromise.then(
          (res) => {
            if (!settled) {
              settled = true;
              resolve(res);
            }
          },
          (err) => {
            if (!settled) {
              settled = true;
              reject(toError(err));
            }
          }
        );
      }
    } catch (err) {
      if (!settled) {
        settled = true;
        reject(toError(err));
      }
    }
  });
}

function mapAttachment(raw: Ws3FcaRawAttachment): MqttIncomingAttachment | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const rawType = typeof raw.type === 'string' ? raw.type : '';
  if (!SUPPORTED_ATTACHMENT_KINDS.has(rawType as MqttAttachmentKind)) {
    return null;
  }

  return {
    type: rawType as MqttAttachmentKind,
    id: pickNonEmptyString(raw.ID, raw.stickerID, raw.id, raw.fbid),
    url: pickNonEmptyString(
      raw.url,
      raw.largePreviewUrl,
      raw.previewUrl,
      raw.animatedGifUrl,
      raw.facebookUrl,
      raw.thumbnailUrl
    ),
    filename: pickNonEmptyString(raw.filename, raw.fullFileName, raw.name),
    fileSize:
      typeof raw.fileSize === 'number' && Number.isFinite(raw.fileSize) && raw.fileSize >= 0
        ? raw.fileSize
        : null
  };
}

function mapIncomingEvent(raw: Ws3FcaRawEvent | null | undefined): MqttIncomingEvent | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const threadId = pickNonEmptyString(raw.threadID);
  const messageId = pickNonEmptyString(raw.messageID);
  if (!threadId || !messageId) {
    return null;
  }

  const senderId = pickNonEmptyString(raw.senderID) ?? '';

  if (raw.type === 'message' || raw.type === 'message_reply') {
    const attachments = Array.isArray(raw.attachments)
      ? raw.attachments
          .map(mapAttachment)
          .filter((att): att is MqttIncomingAttachment => att !== null)
      : [];

    return {
      type: 'message',
      threadId,
      messageId,
      senderId,
      body: typeof raw.body === 'string' ? raw.body : '',
      attachments,
      timestampMs: parseTimestampMs(raw.timestamp)
    };
  }

  if (raw.type === 'message_unsend') {
    return {
      type: 'message_unsend',
      threadId,
      messageId,
      senderId,
      deletionTimestampMs: parseTimestampMs(raw.deletionTimestamp ?? raw.timestamp)
    };
  }

  return null;
}

function stopListenHandle(handle: Ws3FcaListenHandle | null | undefined): void {
  if (!handle) return;
  try {
    if (typeof handle === 'function') {
      handle();
    } else if (typeof handle.stop === 'function') {
      handle.stop();
    } else if (typeof handle.end === 'function') {
      handle.end();
    }
  } catch {
    // Ignore errors when tearing down MQTT emitter
  }
}

function destroyStreams(streams: fs.ReadStream[]): void {
  for (const stream of streams) {
    try {
      if (!stream.destroyed) {
        stream.destroy();
      }
    } catch {
      // Ignore stream destroy errors
    }
  }
}

class Ws3FcaClientAdapter implements MessengerApiClient {
  private activeStopListen: (() => void) | null = null;

  constructor(private readonly api: Ws3FcaApi) {}

  getCurrentUserId(): string {
    return String(this.api.getCurrentUserID?.() ?? '').trim();
  }

  async getUserInfo(ids: string[]): Promise<Record<string, { name: string }>> {
    if (ids.length === 0) {
      return {};
    }

    const raw = await invokeCallbackOrPromise<
      Ws3FcaUserInfo[] | Record<string, Ws3FcaUserInfo>
    >((cb) => this.api.getUserInfo(ids, cb));

    const result: Record<string, { name: string }> = {};
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const id = pickNonEmptyString(item.id, item.userID);
        if (id) {
          const rawName = typeof item.name === 'string' ? item.name.trim() : '';
          result[id] = { name: isGenericFacebookName(rawName) ? '' : rawName };
        }
      }
      return result;
    }

    if (raw && typeof raw === 'object') {
      for (const [id, info] of Object.entries(raw)) {
        if (info && typeof info === 'object') {
          const rawName = typeof info.name === 'string' ? info.name.trim() : '';
          result[id] = { name: isGenericFacebookName(rawName) ? '' : rawName };
        }
      }
    }

    return result;
  }

  async getThreadList(limit = 50): Promise<MqttThreadSummary[]> {
    const rawThreads = await invokeCallbackOrPromise<Ws3FcaThreadInfo[]>((cb) =>
      this.api.getThreadList(limit, null, ['INBOX'], cb)
    );

    if (!Array.isArray(rawThreads)) {
      return [];
    }

    const mapped: MqttThreadSummary[] = [];
    for (const thread of rawThreads) {
      if (!thread || typeof thread !== 'object') continue;
      const threadId = pickNonEmptyString(thread.threadID);
      if (!threadId) continue;

      const rawExplicitName = pickNonEmptyString(thread.name, thread.threadName);
      const explicitName =
        rawExplicitName && !isGenericFacebookName(rawExplicitName) ? rawExplicitName : null;
      const participantNames = Array.isArray(thread.userInfo)
        ? thread.userInfo
            .map((u) => (typeof u?.name === 'string' ? u.name.trim() : ''))
            .filter((name) => name.length > 0 && !isGenericFacebookName(name))
            .join(', ')
        : '';

      mapped.push({
        threadId,
        name: explicitName || participantNames || `Nhóm ${threadId}`,
        isGroup: Boolean(thread.isGroup),
        avatarUrl: pickNonEmptyString(thread.imageSrc)
      });
    }

    return mapped;
  }

  async sendMessage(
    threadId: string,
    payload: { body?: string; sticker?: string; attachmentPaths?: string[] }
  ): Promise<{ messageId?: string }> {
    const attachmentPaths = payload.attachmentPaths ?? [];
    for (const filePath of attachmentPaths) {
      try {
        await fs.promises.access(filePath, fs.constants.R_OK);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Không thể đọc tệp đính kèm (${filePath}): ${detail}`);
      }
    }

    const streams: fs.ReadStream[] = [];
    try {
      for (const filePath of attachmentPaths) {
        const stream = fs.createReadStream(filePath);
        // Prevent uncaught async ENOENT 'error' events from crashing Node before sendMessage rejects
        stream.on('error', () => {});
        streams.push(stream);
      }

      const messageObj: Ws3FcaSendMessagePayload = {};
      if (payload.body !== undefined && payload.body !== '') {
        messageObj.body = payload.body;
      }
      if (payload.sticker !== undefined && payload.sticker !== '') {
        messageObj.sticker = payload.sticker;
      }
      if (streams.length > 0) {
        messageObj.attachment = streams;
      }
      if (
        messageObj.body === undefined &&
        messageObj.sticker === undefined &&
        messageObj.attachment === undefined
      ) {
        messageObj.body = payload.body ?? '';
      }

      const res = await Promise.resolve(this.api.sendMessage(messageObj, threadId));
      const messageId =
        res && typeof res === 'object' ? pickNonEmptyString(res.messageID, res.messageId) : null;
      return messageId ? { messageId } : {};
    } catch (err) {
      destroyStreams(streams);
      throw toError(err);
    }
  }

  getAppState(): FcaCookieEntry[] {
    const raw = this.api.getAppState?.();
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw
      .map(normalizeFcaCookieEntry)
      .filter((entry): entry is FcaCookieEntry => entry !== null);
  }

  listen(onEvent: (event: MqttIncomingEvent) => void, onError: (err: Error) => void): () => void {
    this.activeStopListen?.();

    let stopped = false;
    let handle: Ws3FcaListenHandle | null = null;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (this.activeStopListen === stop) {
        this.activeStopListen = null;
      }
      if (handle) {
        const current = handle;
        handle = null;
        stopListenHandle(current);
      }
    };

    this.activeStopListen = stop;

    try {
      const maybeHandle = this.api.listenMqtt((rawErr, rawEvent) => {
        if (stopped) return;
        if (rawErr) {
          onError(toError(rawErr));
          return;
        }
        const mapped = mapIncomingEvent(rawEvent);
        if (mapped) {
          onEvent(mapped);
        }
      });

      if (isPromiseLike<Ws3FcaListenHandle>(maybeHandle)) {
        maybeHandle.then(
          (resolved) => {
            if (stopped) {
              stopListenHandle(resolved);
            } else {
              handle = resolved;
            }
          },
          (err) => {
            if (!stopped) {
              onError(toError(err));
            }
          }
        );
      } else if (stopped) {
        stopListenHandle(maybeHandle);
      } else {
        handle = maybeHandle;
      }
    } catch (err) {
      if (!stopped) {
        onError(toError(err));
      }
    }

    return stop;
  }

  async disconnect(): Promise<void> {
    this.activeStopListen?.();
    this.activeStopListen = null;
  }
}

export class Ws3FcaTransport implements MessengerTransport {
  private readonly customLogin?: Ws3FcaLoginFn;

  constructor(deps?: { login?: Ws3FcaLoginFn }) {
    this.customLogin = deps?.login;
  }

  async connect(appState: FcaCookieEntry[]): Promise<MessengerApiClient> {
    const loginFn = this.resolveLoginFn();

    return new Promise<MessengerApiClient>((resolve, reject) => {
      let settled = false;

      const onComplete = (err: unknown, api?: Ws3FcaApi) => {
        if (settled) return;
        settled = true;
        if (err || !api) {
          reject(
            toError(err ?? new Error('Đăng nhập Facebook thất bại (không nhận được API client).'))
          );
          return;
        }
        resolve(new Ws3FcaClientAdapter(api));
      };

      try {
        const maybePromise = loginFn({ appState }, DEFAULT_LOGIN_OPTIONS, onComplete);
        if (isPromiseLike<unknown>(maybePromise)) {
          maybePromise.then(undefined, (err) => {
            if (settled) return;
            settled = true;
            reject(toError(err));
          });
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(toError(err));
        }
      }
    });
  }

  private resolveLoginFn(): Ws3FcaLoginFn {
    if (this.customLogin) {
      return this.customLogin;
    }
    const require = createRequire(import.meta.url);
    const entryPath = require.resolve('ws3-fca');
    for (const cacheKey of Object.keys(require.cache)) {
      if (cacheKey === entryPath || WS3_FCA_INTERNAL_CACHE_RE.test(cacheKey)) {
        delete require.cache[cacheKey];
      }
    }
    const mod = require('ws3-fca') as Ws3FcaModule;
    const loginFn = mod?.login ?? mod?.default?.login;
    if (typeof loginFn !== 'function') {
      throw new Error('Không tìm thấy hàm login trong module ws3-fca.');
    }
    return loginFn;
  }
}
