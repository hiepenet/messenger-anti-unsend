import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { AppLogger } from '../shared/types.js';
import type {
  Ws3FcaApi,
  Ws3FcaContext,
  Ws3FcaDefaultFuncs,
  Ws3FcaHttpResponse,
  Ws3FcaListenHandle,
  Ws3FcaLoginCredentials,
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
  DEFAULT_BROWSER_PROFILE,
  formatErrorDetail,
  isGenericFacebookName,
  normalizeFcaCookieEntry,
  type BrowserProfile,
  type FcaCookieEntry,
  type MessengerApiClient,
  type MessengerTransport,
  type MessengerTransportConnectOptions,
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
  autoReconnect: false,
  userAgent: DEFAULT_BROWSER_PROFILE.userAgent
};

const WS3_FCA_INTERNAL_CACHE_RE = /[\\/]node_modules[\\/]ws3-fca[\\/](?:module|src)[\\/]/i;
const WRONG_CREDENTIALS_ERROR_RE = /wrong password \/ email/i;
const WRONG_CREDENTIALS_VI_MESSAGE =
  'Đăng nhập Facebook thất bại: sai email/mật khẩu, tài khoản bật 2FA/checkpoint, hoặc bị chặn từ IP server. Nên dùng tab Cookie nếu tài khoản có 2FA.';

const SUPPORTED_ATTACHMENT_KINDS = new Set<MqttAttachmentKind>([
  'photo',
  'animated_image',
  'sticker',
  'video',
  'audio',
  'file',
  'share',
  'location'
]);

function extractLocationDetailsFromUrl(rawUrl: string | null): {
  cleanUrl: string | null;
  address: string | null;
} {
  if (!rawUrl) {
    return { cleanUrl: null, address: null };
  }
  try {
    const outer = new URL(rawUrl);
    const wrapped = outer.searchParams.get('u');
    const targetUrl = wrapped ? new URL(wrapped) : outer;
    const where1 = targetUrl.searchParams.get('where1')?.trim() || null;
    return {
      cleanUrl: wrapped || rawUrl,
      address: where1
    };
  } catch {
    return { cleanUrl: rawUrl, address: null };
  }
}

function summarizeDroppedAttachment(rawAtt: unknown): Record<string, unknown> {
  const rec = asRecord(rawAtt);
  if (!rec) {
    return { valueType: typeof rawAtt };
  }
  const mercury = asRecord(rec.mercury) ?? parseMaybeJsonObject(rec.mercuryJSON);
  const blob =
    asRecord(mercury?.blob_attachment) ??
    asRecord(rec.blob_attachment) ??
    asRecord(mercury?.sticker_attachment) ??
    asRecord(rec.sticker_attachment) ??
    asRecord(mercury?.extensible_attachment) ??
    asRecord(rec.extensible_attachment);
  const story = asRecord(blob?.story_attachment);
  const target = asRecord(story?.target);
  return {
    type: pickNonEmptyString(rec.type) ?? null,
    typename: pickNonEmptyString(blob?.__typename, target?.__typename) ?? null,
    attachType: pickNonEmptyString(mercury?.attach_type, rec.attach_type) ?? null,
    isUnrecognized: Boolean(rec.isUnrecognized),
    keys: Object.keys(rec).slice(0, 12),
    mercuryKeys: mercury ? Object.keys(mercury).slice(0, 12) : undefined,
    blobKeys: blob ? Object.keys(blob).slice(0, 12) : undefined
  };
}

function isAttachmentMissingRequiredData(att: MqttIncomingAttachment): boolean {
  if (att.type === 'sticker') {
    return false;
  }
  if (att.type === 'share' || att.type === 'location') {
    return !att.url && !att.title && !att.description;
  }
  return !att.url;
}

const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.ogg', '.opus', '.aac', '.wav', '.amr', '.oga']);

type UploadAttachmentField = 'image_id' | 'gif_id' | 'video_id' | 'audio_id' | 'file_id';

const UPLOAD_ATTACHMENT_FIELDS: UploadAttachmentField[] = [
  'image_id',
  'gif_id',
  'video_id',
  'audio_id',
  'file_id'
];

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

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

function parseFiniteNonNegNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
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
    const detailed = formatErrorDetail(raw);
    if (detailed && detailed !== raw.message) {
      const wrapped = new Error(detailed);
      for (const [k, v] of Object.entries(raw)) {
        if (k !== 'message' && k !== 'stack') {
          (wrapped as unknown as Record<string, unknown>)[k] = v;
        }
      }
      return wrapped;
    }
    return raw;
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const err = new Error(formatErrorDetail(obj));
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

function parseMaybeJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

function inferKindFromMimeType(mimeType: string | null): MqttAttachmentKind | null {
  if (!mimeType) return null;
  const normalized = mimeType.split(';')[0].trim().toLowerCase();
  if (normalized === 'image/gif') return 'animated_image';
  if (normalized.startsWith('image/')) return 'photo';
  if (normalized.startsWith('video/')) return 'video';
  if (normalized.startsWith('audio/')) return 'audio';
  if (normalized.length > 0) return 'file';
  return null;
}

/**
 * Normalizes raw Facebook MQTT delta attachments (including modern `mercury.blob_attachment`
 * and `mercuryJSON` string payloads that unpatched `ws3-fca@3.5.2` drops or strips URLs from).
 */
export function normalizeRawWs3Attachment(attachment1: unknown): Ws3FcaRawAttachment | null {
  const raw = asRecord(attachment1);
  if (!raw) {
    return null;
  }

  const parsedMercuryJson = parseMaybeJsonObject(raw.mercuryJSON);
  const existingMercury = asRecord(raw.mercury);
  const mercury: Record<string, unknown> | null =
    existingMercury || parsedMercuryJson
      ? { ...(parsedMercuryJson ?? {}), ...(existingMercury ?? {}) }
      : null;

  const blob =
    asRecord(mercury?.blob_attachment) ??
    asRecord(raw.blob_attachment) ??
    asRecord(mercury?.sticker_attachment) ??
    asRecord(raw.sticker_attachment);

  const metadata = asRecord(mercury?.metadata) ?? asRecord(raw.metadata);
  const rawFileSize = parseFiniteNonNegNumber(raw.fileSize ?? blob?.file_size ?? metadata?.fileSize);
  const rawMimeType = pickNonEmptyString(raw.mimeType, blob?.content_type, metadata?.mimeType);
  const fallbackId = pickNonEmptyString(raw.fbid, raw.id, raw.ID);
  const fallbackFilename = pickNonEmptyString(raw.filename, raw.fullFileName, raw.name);

  const typename = pickNonEmptyString(blob?.__typename);
  if (blob && typename) {
    switch (typename) {
      case 'MessageImage': {
        const largePreview = asRecord(blob.large_preview);
        const preview = asRecord(blob.preview);
        const thumbnail = asRecord(blob.thumbnail);
        const url = pickNonEmptyString(
          largePreview?.uri,
          preview?.uri,
          thumbnail?.uri,
          metadata?.url,
          mercury?.hires_url,
          mercury?.url
        );
        return {
          type: 'photo',
          ID: pickNonEmptyString(blob.legacy_attachment_id, fallbackId) ?? undefined,
          filename: pickNonEmptyString(blob.filename, fallbackFilename) ?? undefined,
          name: pickNonEmptyString(blob.filename, fallbackFilename) ?? undefined,
          fileSize: rawFileSize ?? undefined,
          mimeType: rawMimeType ?? undefined,
          url: url ?? undefined,
          largePreviewUrl: pickNonEmptyString(largePreview?.uri) ?? undefined,
          previewUrl: pickNonEmptyString(preview?.uri) ?? undefined,
          thumbnailUrl: pickNonEmptyString(thumbnail?.uri) ?? undefined
        };
      }
      case 'MessageAnimatedImage': {
        const animated = asRecord(blob.animated_image);
        const preview = asRecord(blob.preview_image);
        const url = pickNonEmptyString(animated?.uri, preview?.uri, metadata?.url);
        return {
          type: 'animated_image',
          ID: pickNonEmptyString(blob.legacy_attachment_id, fallbackId) ?? undefined,
          filename: pickNonEmptyString(blob.filename, fallbackFilename) ?? undefined,
          name: pickNonEmptyString(blob.filename, fallbackFilename) ?? undefined,
          fileSize: rawFileSize ?? undefined,
          mimeType: rawMimeType ?? undefined,
          url: url ?? undefined,
          facebookUrl: pickNonEmptyString(animated?.uri) ?? undefined,
          previewUrl: pickNonEmptyString(preview?.uri) ?? undefined
        };
      }
      case 'MessageVideo': {
        const largeImage = asRecord(blob.large_image);
        // Never use video thumbnail as playable video URL; leave undefined so Layer 2 hydrates real video URL
        const playableUrl = pickNonEmptyString(
          blob.playable_url_quality_hd,
          blob.playable_url,
          blob.url
        );
        return {
          type: 'video',
          ID: pickNonEmptyString(blob.legacy_attachment_id, fallbackId) ?? undefined,
          filename: pickNonEmptyString(blob.filename, fallbackFilename) ?? undefined,
          name: pickNonEmptyString(blob.filename, fallbackFilename) ?? undefined,
          fileSize: rawFileSize ?? undefined,
          mimeType: rawMimeType ?? undefined,
          url: playableUrl ?? undefined,
          playableUrl: playableUrl ?? undefined,
          previewUrl: pickNonEmptyString(largeImage?.uri) ?? undefined,
          thumbnailUrl: pickNonEmptyString(largeImage?.uri) ?? undefined
        };
      }
      case 'MessageAudio': {
        const playableUrl = pickNonEmptyString(blob.playable_url, blob.url);
        return {
          type: 'audio',
          ID: pickNonEmptyString(blob.url_shimhash, blob.legacy_attachment_id, fallbackId) ?? undefined,
          filename: pickNonEmptyString(blob.filename, fallbackFilename) ?? undefined,
          name: pickNonEmptyString(blob.filename, fallbackFilename) ?? undefined,
          fileSize: rawFileSize ?? undefined,
          mimeType: rawMimeType ?? undefined,
          url: playableUrl ?? undefined,
          playableUrl: playableUrl ?? undefined
        };
      }
      case 'MessageFile': {
        const fileUrl = pickNonEmptyString(blob.url, metadata?.url);
        return {
          type: 'file',
          ID: pickNonEmptyString(blob.message_file_fbid, blob.legacy_attachment_id, fallbackId) ?? undefined,
          filename: pickNonEmptyString(blob.filename, fallbackFilename) ?? undefined,
          name: pickNonEmptyString(blob.filename, fallbackFilename) ?? undefined,
          fileSize: rawFileSize ?? undefined,
          mimeType: rawMimeType ?? undefined,
          url: fileUrl ?? undefined
        };
      }
      case 'Sticker':
      case 'StickerAttachment': {
        const stickerId = pickNonEmptyString(blob.id, raw.stickerID, fallbackId);
        return {
          type: 'sticker',
          ID: stickerId ?? undefined,
          stickerID: stickerId ?? undefined,
          url: pickNonEmptyString(blob.url) ?? undefined
        };
      }
    }
  }

  // Handle ExtensibleAttachment (shared links, Facebook stories/reels/posts, locations) null-safely
  const extensible =
    asRecord(mercury?.extensible_attachment) ??
    asRecord(raw.extensible_attachment) ??
    (typename === 'ExtensibleAttachment' || typename === 'MessageLocation' ? blob : null);
  if (extensible) {
    const story = asRecord(extensible.story_attachment);
    const storyTarget = asRecord(story?.target);
    const isLocation =
      typename === 'MessageLocation' ||
      pickNonEmptyString(storyTarget?.__typename) === 'MessageLocation';
    const rawTitle = pickNonEmptyString(
      asRecord(story?.title_with_entities)?.text,
      story?.title
    );
    const rawDescription = pickNonEmptyString(
      asRecord(story?.description)?.text,
      story?.description
    );
    const rawStoryUrl = pickNonEmptyString(story?.url, extensible.url, metadata?.url);
    const id = pickNonEmptyString(extensible.legacy_attachment_id, fallbackId) ?? undefined;

    if (isLocation) {
      const { cleanUrl, address } = extractLocationDetailsFromUrl(rawStoryUrl);
      if (cleanUrl || address || rawTitle || rawDescription) {
        return {
          type: 'location',
          ID: id,
          url: cleanUrl ?? undefined,
          title: rawTitle ?? undefined,
          address: address ?? undefined,
          description: rawDescription ?? undefined
        };
      }
    } else if (rawStoryUrl || rawTitle || rawDescription) {
      return {
        type: 'share',
        ID: id,
        url: rawStoryUrl ?? undefined,
        title: rawTitle ?? undefined,
        description: rawDescription ?? undefined
      };
    }
  }

  // Handle legacy attach_type on mercury or root attachment
  const attachType = pickNonEmptyString(mercury?.attach_type, raw.attach_type);
  if (attachType && SUPPORTED_ATTACHMENT_KINDS.has(attachType as MqttAttachmentKind)) {
    const kind = attachType as MqttAttachmentKind;
    const url =
      kind === 'video' || kind === 'audio'
        ? pickNonEmptyString(mercury?.playable_url, mercury?.url, metadata?.url)
        : pickNonEmptyString(
            mercury?.hires_url,
            mercury?.url,
            mercury?.large_preview_url,
            mercury?.preview_url,
            metadata?.url
          );
    return {
      type: kind,
      ID: pickNonEmptyString(mercury?.metadata && asRecord(mercury.metadata)?.fbid, fallbackId) ?? undefined,
      stickerID:
        kind === 'sticker'
          ? pickNonEmptyString(mercury?.metadata && asRecord(mercury.metadata)?.stickerID, fallbackId) ??
            undefined
          : undefined,
      filename: pickNonEmptyString(mercury?.name, fallbackFilename) ?? undefined,
      name: pickNonEmptyString(mercury?.name, fallbackFilename) ?? undefined,
      fileSize: rawFileSize ?? undefined,
      mimeType: rawMimeType ?? undefined,
      url: url ?? undefined
    };
  }

  // Handle bare delta metadata without mercury.blob_attachment (leaves url undefined for Layer 2 hydration)
  if (raw.imageMetadata || raw.videoMetadata || raw.audioMetadata || (rawMimeType && fallbackId)) {
    const inferredKind: MqttAttachmentKind = raw.imageMetadata
      ? 'photo'
      : raw.videoMetadata
        ? 'video'
        : raw.audioMetadata
          ? 'audio'
          : (inferKindFromMimeType(rawMimeType) ?? 'file');
    return {
      type: inferredKind,
      ID: fallbackId ?? undefined,
      filename: fallbackFilename ?? undefined,
      name: fallbackFilename ?? undefined,
      fileSize: rawFileSize ?? undefined,
      mimeType: rawMimeType ?? undefined,
      url: pickNonEmptyString(metadata?.url, mercury?.url) ?? undefined
    };
  }

  return null;
}

function mapAttachment(raw: Ws3FcaRawAttachment): MqttIncomingAttachment | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  let normalized = raw;
  if (
    !raw.type ||
    raw.type === 'unknown' ||
    (raw.type === 'share' && raw.isUnrecognized)
  ) {
    const recovered = normalizeRawWs3Attachment(raw);
    if (recovered) {
      normalized = recovered;
    }
  }

  const rawType = typeof normalized.type === 'string' ? normalized.type : '';
  if (!SUPPORTED_ATTACHMENT_KINDS.has(rawType as MqttAttachmentKind)) {
    return null;
  }

  const kind = rawType as MqttAttachmentKind;
  if (kind === 'share' || kind === 'location') {
    if (normalized.isUnrecognized && !pickNonEmptyString(normalized.url, normalized.title, normalized.address, normalized.description)) {
      return null;
    }
    const url = pickNonEmptyString(normalized.url);
    const title = pickNonEmptyString(normalized.title, normalized.address);
    const description = pickNonEmptyString(normalized.description);
    if (!url && !title && !description) {
      return null;
    }
    return {
      type: kind,
      id: pickNonEmptyString(normalized.ID, normalized.id, normalized.fbid),
      url,
      filename: null,
      fileSize: null,
      ...(title ? { title } : {}),
      ...(description ? { description } : {})
    };
  }

  let url: string | null = null;
  switch (kind) {
    case 'photo':
      url = pickNonEmptyString(
        normalized.url,
        normalized.largePreviewUrl,
        normalized.previewUrl,
        normalized.thumbnailUrl
      );
      break;
    case 'animated_image':
      url = pickNonEmptyString(
        normalized.url,
        normalized.animatedGifUrl,
        normalized.facebookUrl,
        normalized.previewUrl
      );
      break;
    case 'video':
    case 'audio':
      // Never fall back video/audio download URL to a thumbnail/preview JPEG!
      url = pickNonEmptyString(normalized.url, normalized.playableUrl);
      break;
    case 'file':
    case 'sticker':
      url = pickNonEmptyString(normalized.url);
      break;
  }

  return {
    type: kind,
    id: pickNonEmptyString(normalized.ID, normalized.stickerID, normalized.id, normalized.fbid),
    url,
    filename: pickNonEmptyString(normalized.filename, normalized.fullFileName, normalized.name),
    fileSize: parseFiniteNonNegNumber(normalized.fileSize)
  };
}

function mapIncomingEvent(
  raw: Ws3FcaRawEvent | null | undefined
): {
  event: MqttIncomingEvent;
  hasUnrecognizedAttachments: boolean;
  droppedAttachments: Array<Record<string, unknown>>;
} | null {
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
    const rawAttachments = Array.isArray(raw.attachments) ? raw.attachments : [];
    const attachments: MqttIncomingAttachment[] = [];
    const droppedAttachments: Array<Record<string, unknown>> = [];
    let hasUnrecognizedAttachments = false;

    for (const rawAtt of rawAttachments) {
      const mapped = mapAttachment(rawAtt);
      if (mapped) {
        attachments.push(mapped);
      } else {
        droppedAttachments.push(summarizeDroppedAttachment(rawAtt));
        if (
          rawAtt &&
          typeof rawAtt === 'object' &&
          (rawAtt.type === 'unknown' ||
            rawAtt.type === 'error' ||
            rawAtt.type === 'share' ||
            rawAtt.type === 'location' ||
            rawAtt.isUnrecognized ||
            !rawAtt.type)
        ) {
          hasUnrecognizedAttachments = true;
        }
      }
    }

    const mentions: Record<string, string> = {};
    if (raw.mentions && typeof raw.mentions === 'object' && !Array.isArray(raw.mentions)) {
      for (const [id, label] of Object.entries(raw.mentions)) {
        const cleanId = id.trim();
        if (cleanId && typeof label === 'string') {
          const cleanLabel = label.trim();
          if (cleanLabel) {
            mentions[cleanId] = cleanLabel;
          }
        }
      }
    }

    return {
      event: {
        type: 'message',
        threadId,
        messageId,
        senderId,
        body: typeof raw.body === 'string' ? raw.body : '',
        ...(Object.keys(mentions).length > 0 ? { mentions } : {}),
        attachments,
        timestampMs: parseTimestampMs(raw.timestamp)
      },
      hasUnrecognizedAttachments,
      droppedAttachments
    };
  }

  if (raw.type === 'message_unsend') {
    return {
      event: {
        type: 'message_unsend',
        threadId,
        messageId,
        senderId,
        deletionTimestampMs: parseTimestampMs(raw.deletionTimestamp ?? raw.timestamp)
      },
      hasUnrecognizedAttachments: false,
      droppedAttachments: []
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

function isAudioAttachmentPath(filePath: string): boolean {
  const parsed = path.parse(filePath);
  const ext = parsed.ext.toLowerCase();
  return AUDIO_EXTENSIONS.has(ext) || /^audioclip[-_]/i.test(parsed.name);
}

function parseFacebookJsonBody(res: Ws3FcaHttpResponse): Record<string, unknown> {
  if (!res || typeof res !== 'object') {
    throw new Error('Facebook trả về phản hồi rỗng.');
  }
  if (typeof res.statusCode === 'number' && res.statusCode !== 200) {
    throw new Error(`Facebook trả về mã HTTP ${res.statusCode}.`);
  }
  const body = res.body;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  if (typeof body === 'string') {
    const cleaned = body.replace(/^for\s*\(\s*;\s*;\s*\)\s*;\s*/, '').trim();
    const parsed = JSON.parse(cleaned) as unknown;
    const obj = asRecord(parsed);
    if (obj) {
      return obj;
    }
  }
  throw new Error('Không thể phân tích phản hồi JSON từ Facebook.');
}

function extractUploadedAttachment(
  uploadJson: Record<string, unknown>
): { field: UploadAttachmentField; id: string } {
  const payload = asRecord(uploadJson.payload);
  const rawMeta = payload?.metadata;
  let metaObj: Record<string, unknown> | null = null;

  if (Array.isArray(rawMeta)) {
    metaObj = asRecord(rawMeta[0]);
  } else {
    const metaRec = asRecord(rawMeta);
    if (metaRec) {
      metaObj =
        asRecord(metaRec['0']) ??
        asRecord(metaRec['upload_1024']) ??
        Object.values(metaRec)
          .map(asRecord)
          .find((item): item is Record<string, unknown> => item !== null) ??
        null;
    }
  }

  if (!metaObj) {
    throw new Error('Facebook không trả về metadata sau khi tải tệp lên.');
  }

  for (const field of UPLOAD_ATTACHMENT_FIELDS) {
    const val = pickNonEmptyString(metaObj[field]);
    if (val) {
      return { field, id: val };
    }
  }

  throw new Error(`Không tìm thấy attachment ID trong phản hồi tải tệp: ${JSON.stringify(metaObj)}`);
}

function generateOfflineThreadingId(): string {
  const now = BigInt(Date.now());
  const rand = BigInt(Math.floor(Math.random() * 0x400000));
  return ((now << 22n) | rand).toString();
}

function generateThreadingId(clientId: string | undefined): string {
  const k = Date.now();
  const l = Math.floor(Math.random() * 4294967295);
  return `<${k}:${l}-${clientId || 'web'}@mail.projektitan.com>`;
}

function generateSignatureId(): string {
  return Math.floor(Math.random() * 2147483648).toString(16);
}

function generateTimestampRelative(): string {
  const d = new Date();
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function patchWs3FcaRuntimeModules(require: NodeRequire, browserProfile: BrowserProfile): void {
  // 0. Lock a single consistent Chrome/Edge profile before headers.js loads it,
  //    avoiding per-request Windows <-> macOS flips or mismatched Client Hints.
  try {
    const userAgentsMod = require('ws3-fca/src/utils/user-agents.js') as Record<string, unknown>;
    const fixedProfile = {
      userAgent: browserProfile.userAgent,
      secChUa: browserProfile.secChUa,
      secChUaFullVersionList: browserProfile.secChUaFullVersionList,
      secChUaPlatform: browserProfile.secChUaPlatform,
      secChUaPlatformVersion: browserProfile.secChUaPlatformVersion
    };
    userAgentsMod.defaultUserAgent = browserProfile.userAgent;
    userAgentsMod.windowsUserAgent = browserProfile.userAgent;
    userAgentsMod.randomUserAgent = () => ({ ...fixedProfile });
  } catch {
    // Optional internal path
  }

  // 1. Patch headers.js FIRST (before axios.js destructures { getHeaders } = require('./headers'))
  try {
    const headersMod = require('ws3-fca/src/utils/headers.js') as Record<string, unknown>;
    if (typeof headersMod.getHeaders === 'function') {
      const origGetHeaders = headersMod.getHeaders as (
        url: string,
        options: unknown,
        ctx: unknown,
        customHeader: unknown
      ) => Record<string, unknown>;
      headersMod.getHeaders = function patchedGetHeaders(
        url: string,
        options: unknown,
        ctx: unknown,
        customHeader: unknown
      ) {
        const headers = origGetHeaders(url, options, ctx, customHeader);
        try {
          if (new URL(url).hostname === 'upload.facebook.com') {
            headers['Origin'] = 'https://www.facebook.com';
            headers['Referer'] = 'https://www.facebook.com/';
          }
        } catch {
          // Ignore invalid URL
        }
        return headers;
      };
    }
  } catch {
    // Optional internal path
  }

  // 1b. Patch clients.js so /messaging/send/ errors throw descriptive messages instead of Error("[object Object]")
  try {
    const clientsMod = require('ws3-fca/src/utils/clients.js') as Record<string, unknown>;
    if (typeof clientsMod.parseAndCheckLogin === 'function') {
      const origParseAndCheckLogin = clientsMod.parseAndCheckLogin as (
        ctx: unknown,
        http: unknown,
        retryCount?: number
      ) => (data: unknown) => Promise<Record<string, unknown> | undefined>;
      clientsMod.parseAndCheckLogin = function patchedParseAndCheckLogin(
        ctx: unknown,
        http: unknown,
        retryCount?: number
      ) {
        const inner = origParseAndCheckLogin(ctx, http, retryCount);
        return async (data: unknown) => {
          const res = await inner(data);
          const reqUri = asRecord(asRecord(data)?.request)?.uri as { pathname?: unknown } | undefined;
          if (
            res &&
            typeof res === 'object' &&
            'error' in res &&
            res.error &&
            reqUri?.pathname === '/messaging/send/'
          ) {
            const err = new Error(formatErrorDetail(res));
            for (const [k, v] of Object.entries(res)) {
              if (k !== 'message' && k !== 'stack') {
                (err as unknown as Record<string, unknown>)[k] = v;
              }
            }
            throw err;
          }
          return res;
        };
      };
    }
  } catch {
    // Optional internal path
  }

  // 2. Patch axios.js SECOND (before utils/index.js loads) so post() expands arrays & strips nullish
  try {
    const axiosMod = require('ws3-fca/src/utils/axios.js') as Record<string, unknown>;
    if (typeof axiosMod.post === 'function') {
      const origPost = axiosMod.post as (
        url: string,
        reqJar: unknown,
        form: Record<string, unknown>,
        options: unknown,
        ctx: unknown,
        customHeader: unknown
      ) => Promise<unknown>;
      axiosMod.post = function patchedPost(
        url: string,
        reqJar: unknown,
        form: Record<string, unknown>,
        options: unknown,
        ctx: unknown,
        customHeader: unknown
      ) {
        if (form && typeof form === 'object' && !Array.isArray(form)) {
          const flattened: Record<string, unknown> = {};
          for (const [key, val] of Object.entries(form)) {
            if (val === undefined || val === null) continue;
            if (Array.isArray(val)) {
              for (let i = 0; i < val.length; i += 1) {
                if (val[i] !== undefined && val[i] !== null) {
                  flattened[`${key}[${i}]`] = val[i];
                }
              }
            } else {
              flattened[key] = val;
            }
          }
          return origPost(url, reqJar, flattened, options, ctx, customHeader);
        }
        return origPost(url, reqJar, form, options, ctx, customHeader);
      };
    }

    if (typeof axiosMod.postFormData === 'function') {
      const origPostFormData = axiosMod.postFormData as (
        url: string,
        reqJar: unknown,
        form: Record<string, unknown>,
        qs: Record<string, unknown>,
        options: unknown,
        ctx: unknown
      ) => Promise<unknown>;
      axiosMod.postFormData = function patchedPostFormData(
        url: string,
        reqJar: unknown,
        form: Record<string, unknown>,
        qs: Record<string, unknown>,
        options: unknown,
        ctx: unknown
      ) {
        const cleanedForm: Record<string, unknown> = {};
        if (form && typeof form === 'object') {
          for (const [k, v] of Object.entries(form)) {
            if (v !== undefined && v !== null) {
              cleanedForm[k] = v;
            }
          }
        }
        const cleanedQs: Record<string, unknown> = {};
        if (qs && typeof qs === 'object') {
          for (const [k, v] of Object.entries(qs)) {
            if (v !== undefined && v !== null) {
              cleanedQs[k] = v;
            }
          }
        }
        return origPostFormData(url, reqJar, cleanedForm, cleanedQs, options, ctx);
      };
    }
  } catch {
    // Optional internal path
  }

  // 3. Patch formatters.js & sub-formatters (BOTH _formatAttachment AND formatDeltaMessage!)
  const formatterTargets = [
    'ws3-fca/src/utils/formatters.js',
    'ws3-fca/src/utils/formatters/data/formatAttachment.js',
    'ws3-fca/src/utils/formatters/data/formatDelta.js'
  ];
  for (const target of formatterTargets) {
    try {
      const mod = require(target) as Record<string, unknown>;
      if (typeof mod._formatAttachment === 'function') {
        const origFormatAttachment = mod._formatAttachment as (
          att1: unknown,
          att2?: unknown
        ) => unknown;
        mod._formatAttachment = function patchedFormatAttachment(att1: unknown, att2?: unknown) {
          const recovered = normalizeRawWs3Attachment(att1);
          if (recovered) {
            return recovered;
          }
          return origFormatAttachment(att1, att2);
        };
      }
      if (typeof mod.formatDeltaMessage === 'function') {
        const origFormatDeltaMessage = mod.formatDeltaMessage as (
          m: unknown
        ) => Record<string, unknown> | null;
        mod.formatDeltaMessage = function patchedFormatDeltaMessage(m: unknown) {
          const formatted = origFormatDeltaMessage(m);
          const wrapper = asRecord(m);
          const delta = asRecord(wrapper?.delta);
          if (formatted && Array.isArray(delta?.attachments)) {
            const existingAtts = Array.isArray(formatted.attachments) ? formatted.attachments : [];
            formatted.attachments = delta.attachments
              .map((rawAtt, idx) => normalizeRawWs3Attachment(rawAtt) ?? existingAtts[idx])
              .filter((att) => att != null);
          }
          return formatted;
        };
      }
    } catch {
      // Optional internal path in different ws3-fca builds
    }
  }

  // 4. Patch deltas/value.js so NewMessage attachments with mercuryJSON & no mercury never crash line 35
  try {
    const valueMod = require('ws3-fca/src/deltas/apis/mqtt/deltas/value.js') as Record<
      string,
      unknown
    >;
    if (typeof valueMod.parseDelta === 'function') {
      const origParseDelta = valueMod.parseDelta as (...args: unknown[]) => unknown;
      valueMod.parseDelta = function patchedParseDelta(
        defaultFuncs: unknown,
        api: unknown,
        ctx: unknown,
        globalCallback: unknown,
        v: unknown
      ) {
        const wrapper = asRecord(v);
        const delta = asRecord(wrapper?.delta);
        if (delta?.class === 'NewMessage' && Array.isArray(delta.attachments)) {
          for (const rawAtt of delta.attachments) {
            const att = asRecord(rawAtt);
            if (!att) continue;
            if (!att.mercury) {
              att.mercury = parseMaybeJsonObject(att.mercuryJSON) ?? {};
            }
            const mercuryObj = asRecord(att.mercury);
            if (mercuryObj && !mercuryObj.metadata) {
              mercuryObj.metadata = {};
            }
          }
        }
        return origParseDelta(defaultFuncs, api, ctx, globalCallback, v);
      };
    }
  } catch {
    // Optional internal path
  }

  // 5. Patch markAsReadAll.js LAST (it requires utils/index.js which destructures patched formatters above)
  try {
    const markAllPath = require.resolve('ws3-fca/src/deltas/apis/messaging/markAsReadAll.js');
    const origFactory = require(markAllPath) as (
      defaultFuncs: unknown,
      api: unknown,
      ctx: unknown
    ) => () => Promise<void>;
    if (typeof origFactory === 'function' && require.cache[markAllPath]) {
      require.cache[markAllPath].exports = function patchedMarkAsReadAllFactory(
        defaultFuncs: unknown,
        api: unknown,
        ctx: unknown
      ) {
        const origFn = origFactory(defaultFuncs, api, ctx);
        return async () => {
          const ctxObj = asRecord(ctx);
          const globalOpts = asRecord(ctxObj?.globalOptions);
          if (globalOpts?.autoMarkRead === false) {
            return;
          }
          return origFn();
        };
      };
    }
  } catch {
    // Optional internal path
  }
}

class Ws3FcaClientAdapter implements MessengerApiClient {
  private activeStopListen: (() => void) | null = null;

  constructor(
    private readonly api: Ws3FcaApi,
    private readonly logger?: AppLogger
  ) {}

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
    payload: {
      body?: string;
      sticker?: string;
      attachmentPaths?: string[];
      replyToMessageId?: string;
    }
  ): Promise<{ messageId?: string }> {
    const attachmentPaths = payload.attachmentPaths ?? [];
    const replyToMessageId = payload.replyToMessageId?.trim() || undefined;
    for (const filePath of attachmentPaths) {
      try {
        await fs.promises.access(filePath, fs.constants.R_OK);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Không thể đọc tệp đính kèm (${filePath}): ${detail}`);
      }
    }

    // Use direct Mercury upload + bracketed *_ids[i] send whenever real ws3-fca ctx/defaultFuncs are present
    if (
      attachmentPaths.length > 0 &&
      this.api.ctx &&
      this.api.defaultFuncs &&
      typeof this.api.defaultFuncs.postFormData === 'function' &&
      typeof this.api.defaultFuncs.post === 'function'
    ) {
      return this.sendWithAttachmentsViaMercury(
        threadId,
        payload.body,
        attachmentPaths,
        this.api.ctx,
        this.api.defaultFuncs,
        replyToMessageId
      );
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

      const res = await Promise.resolve(
        replyToMessageId
          ? this.api.sendMessage(messageObj, threadId, replyToMessageId)
          : this.api.sendMessage(messageObj, threadId)
      );
      const messageId =
        res && typeof res === 'object' ? pickNonEmptyString(res.messageID, res.messageId) : null;
      return messageId ? { messageId } : {};
    } catch (err) {
      destroyStreams(streams);
      throw toError(err);
    }
  }

  private async sendWithAttachmentsViaMercury(
    threadId: string,
    body: string | undefined,
    attachmentPaths: string[],
    ctx: Ws3FcaContext,
    defaultFuncs: Ws3FcaDefaultFuncs,
    replyToMessageId?: string
  ): Promise<{ messageId?: string }> {
    const uploaded: Array<{ field: UploadAttachmentField; id: string }> = [];

    for (const filePath of attachmentPaths) {
      const stream = fs.createReadStream(filePath);
      stream.on('error', () => {});
      try {
        const uploadForm: Record<string, unknown> = {
          upload_1024: stream
        };
        if (isAudioAttachmentPath(filePath)) {
          uploadForm.voice_clip = 'true';
        }

        const rawRes = await defaultFuncs.postFormData(
          'https://upload.facebook.com/ajax/mercury/upload.php',
          ctx.jar,
          uploadForm,
          {}
        );
        const parsed = parseFacebookJsonBody(rawRes);
        if (parsed.error) {
          throw toError(parsed);
        }
        uploaded.push(extractUploadedAttachment(parsed));
      } catch (err) {
        destroyStreams([stream]);
        throw toError(err);
      }
    }

    const messageAndOTID = generateOfflineThreadingId();
    const userId = ctx.userID || this.getCurrentUserId();
    const form: Record<string, unknown> = {
      client: 'mercury',
      action_type: 'ma-type:user-generated-message',
      author: `fbid:${userId}`,
      timestamp: Date.now(),
      timestamp_absolute: 'Today',
      timestamp_relative: generateTimestampRelative(),
      timestamp_time_passed: '0',
      is_unread: false,
      is_cleared: false,
      is_forward: false,
      is_filtered_content: false,
      is_filtered_content_bh: false,
      is_filtered_content_account: false,
      is_filtered_content_quasar: false,
      is_filtered_content_invalid_app: false,
      is_spoof_warning: false,
      source: 'source:chat:web',
      'source_tags[0]': 'source:chat',
      html_body: false,
      ui_push_phase: 'V3',
      status: '0',
      offline_threading_id: messageAndOTID,
      message_id: messageAndOTID,
      threading_id: generateThreadingId(ctx.clientID),
      'ephemeral_ttl_mode:': '0',
      manual_retry_cnt: '0',
      has_attachment: true,
      signatureID: generateSignatureId(),
      thread_fbid: threadId
    };

    if (body !== undefined && body !== '') {
      form.body = body;
    }
    if (replyToMessageId) {
      form.replied_to_message_id = replyToMessageId;
    }

    const groupedIds: Record<UploadAttachmentField, string[]> = {
      image_id: [],
      gif_id: [],
      video_id: [],
      audio_id: [],
      file_id: []
    };
    for (const item of uploaded) {
      groupedIds[item.field].push(item.id);
    }
    for (const field of UPLOAD_ATTACHMENT_FIELDS) {
      const ids = groupedIds[field];
      for (let i = 0; i < ids.length; i += 1) {
        form[`${field}s[${i}]`] = ids[i];
      }
    }

    const sendRes = await defaultFuncs.post(
      'https://www.facebook.com/messaging/send/',
      ctx.jar,
      form
    );
    const parsedSend = parseFacebookJsonBody(sendRes);
    if (parsedSend.error) {
      throw toError(parsedSend);
    }

    const payloadObj = asRecord(parsedSend.payload);
    const actions = Array.isArray(payloadObj?.actions) ? payloadObj.actions : [];
    let messageId: string | null = null;
    for (const action of actions) {
      const rec = asRecord(action);
      const id = pickNonEmptyString(rec?.message_id, rec?.messageID);
      if (id) {
        messageId = id;
      }
    }
    return messageId ? { messageId } : {};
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

  private async hydrateMissingAttachments(
    event: Extract<MqttIncomingEvent, { type: 'message' }>,
    hasUnrecognizedAttachments: boolean
  ): Promise<Extract<MqttIncomingEvent, { type: 'message' }>> {
    const attachments = event.attachments.map((att) => ({ ...att }));

    // Step 1: Hydrate missing photo URLs via resolvePhotoUrl(fbid)
    if (typeof this.api.resolvePhotoUrl === 'function') {
      for (const att of attachments) {
        if (att.type === 'photo' && !att.url && att.id) {
          try {
            const resolvedUrl = await invokeCallbackOrPromise<string>((cb) =>
              this.api.resolvePhotoUrl!(att.id!, cb)
            );
            const cleanUrl = pickNonEmptyString(resolvedUrl);
            if (cleanUrl) {
              att.url = cleanUrl;
            }
          } catch (err) {
            this.logger?.warn('resolvePhotoUrl hydration failed', {
              threadId: event.threadId,
              messageId: event.messageId,
              photoId: att.id,
              error: err instanceof Error ? err.message : String(err)
            });
          }
        }
      }
    }

    // Step 2: Hydrate remaining video/audio/file/photo URLs or unrecognized deltas via getThreadHistory
    const stillNeedsHistory =
      hasUnrecognizedAttachments ||
      attachments.some((att) => isAttachmentMissingRequiredData(att));

    if (stillNeedsHistory && typeof this.api.getThreadHistory === 'function') {
      try {
        const history = await invokeCallbackOrPromise<Ws3FcaRawEvent[]>((cb) =>
          this.api.getThreadHistory!(event.threadId, 10, null, cb)
        );
        if (Array.isArray(history)) {
          const matched = history.find((item) => item?.messageID === event.messageId);
          if (matched && Array.isArray(matched.attachments) && matched.attachments.length > 0) {
            const hydrated = matched.attachments
              .map(mapAttachment)
              .filter((att): att is MqttIncomingAttachment => att !== null);
            const droppedAfterHydrate = matched.attachments
              .filter((rawAtt) => mapAttachment(rawAtt) === null)
              .map(summarizeDroppedAttachment);
            if (droppedAfterHydrate.length > 0) {
              this.logger?.warn('Dropped unsupported attachment(s) after history hydration', {
                threadId: event.threadId,
                messageId: event.messageId,
                dropped: droppedAfterHydrate
              });
            }
            if (hydrated.length > 0) {
              return { ...event, attachments: hydrated };
            }
          }
        }
      } catch (err) {
        this.logger?.warn('getThreadHistory attachment hydration failed', {
          threadId: event.threadId,
          messageId: event.messageId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    return { ...event, attachments };
  }

  listen(onEvent: (event: MqttIncomingEvent) => void, onError: (err: Error) => void): () => void {
    this.activeStopListen?.();

    let stopped = false;
    let handle: Ws3FcaListenHandle | null = null;
    const threadEventQueues = new Map<string, Promise<void>>();

    const stop = () => {
      if (stopped) return;
      stopped = true;
      threadEventQueues.clear();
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

    const enqueueThreadTask = (threadId: string, task: () => Promise<void>): void => {
      const prev = threadEventQueues.get(threadId) ?? Promise.resolve();
      const next = prev
        .catch(() => {})
        .then(async () => {
          if (stopped) return;
          await task();
        })
        .catch((err) => {
          if (!stopped) {
            this.logger?.warn('Failed delivering hydrated MQTT event', {
              threadId,
              error: err instanceof Error ? err.message : String(err)
            });
          }
        })
        .finally(() => {
          if (threadEventQueues.get(threadId) === next) {
            threadEventQueues.delete(threadId);
          }
        });
      threadEventQueues.set(threadId, next);
    };

    try {
      const maybeHandle = this.api.listenMqtt((rawErr, rawEvent) => {
        if (stopped) return;
        if (rawErr) {
          onError(toError(rawErr));
          return;
        }
        const mappedResult = mapIncomingEvent(rawEvent);
        if (!mappedResult) {
          return;
        }

        const { event, hasUnrecognizedAttachments, droppedAttachments } = mappedResult;
        const needsHydration =
          event.type === 'message' &&
          (hasUnrecognizedAttachments ||
            event.attachments.some((att) => isAttachmentMissingRequiredData(att)));

        if (!needsHydration && droppedAttachments.length > 0 && event.type === 'message') {
          this.logger?.warn('Dropped unsupported MQTT attachment(s)', {
            threadId: event.threadId,
            messageId: event.messageId,
            dropped: droppedAttachments
          });
        }

        if (!needsHydration && !threadEventQueues.has(event.threadId)) {
          onEvent(event);
          return;
        }

        enqueueThreadTask(event.threadId, async () => {
          if (stopped) return;
          if (event.type === 'message' && needsHydration) {
            const hydrated = await this.hydrateMissingAttachments(
              event,
              hasUnrecognizedAttachments
            );
            if (
              droppedAttachments.length > 0 &&
              hydrated.attachments.length <= event.attachments.length
            ) {
              this.logger?.warn('Attachment(s) could not be hydrated and were dropped', {
                threadId: event.threadId,
                messageId: event.messageId,
                dropped: droppedAttachments
              });
            }
            if (!stopped) {
              onEvent(hydrated);
            }
          } else {
            onEvent(event);
          }
        });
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

function dedupeCookiesForWs3(appState: FcaCookieEntry[]): FcaCookieEntry[] {
  if (!Array.isArray(appState)) {
    return appState;
  }
  const byKey = new Map<string, FcaCookieEntry>();
  for (const entry of appState) {
    if (!entry || !entry.key) continue;
    const existing = byKey.get(entry.key);
    if (!existing) {
      byKey.set(entry.key, entry);
      continue;
    }
    const entryPrimary = /^\.?facebook\.com$/i.test(entry.domain.trim());
    const existingPrimary = /^\.?facebook\.com$/i.test(existing.domain.trim());
    if (entryPrimary && !existingPrimary) {
      byKey.set(entry.key, entry);
    } else if (entryPrimary === existingPrimary && !existing.value.trim() && entry.value.trim()) {
      byKey.set(entry.key, entry);
    }
  }
  return Array.from(byKey.values());
}

export class Ws3FcaTransport implements MessengerTransport {
  private readonly customLogin?: Ws3FcaLoginFn;
  private readonly logger?: AppLogger;

  constructor(deps?: { login?: Ws3FcaLoginFn; logger?: AppLogger }) {
    this.customLogin = deps?.login;
    this.logger = deps?.logger;
  }

  async connect(
    appState: FcaCookieEntry[],
    options?: MessengerTransportConnectOptions
  ): Promise<MessengerApiClient> {
    return this.invokeLogin(
      { appState: dedupeCookiesForWs3(appState) },
      undefined,
      options?.browserProfile
    );
  }

  async connectWithCredentials(credentials: {
    email: string;
    password: string;
  }): Promise<MessengerApiClient> {
    return this.invokeLogin(
      { email: credentials.email, password: credentials.password },
      (err) => {
        const normalized = toError(err);
        if (WRONG_CREDENTIALS_ERROR_RE.test(normalized.message)) {
          return new Error(WRONG_CREDENTIALS_VI_MESSAGE);
        }
        return normalized;
      }
    );
  }

  private invokeLogin(
    credentials: Ws3FcaLoginCredentials,
    transformError?: (err: unknown) => Error,
    browserProfile?: BrowserProfile
  ): Promise<MessengerApiClient> {
    const effectiveProfile: BrowserProfile = browserProfile ?? DEFAULT_BROWSER_PROFILE;
    const loginFn = this.resolveLoginFn(effectiveProfile);
    const loginOptions: Ws3FcaLoginOptions = {
      ...DEFAULT_LOGIN_OPTIONS,
      userAgent: effectiveProfile.userAgent
    };
    const mapError = (err: unknown): Error =>
      transformError ? transformError(err) : toError(err);

    return new Promise<MessengerApiClient>((resolve, reject) => {
      let settled = false;

      const onComplete = (err: unknown, api?: Ws3FcaApi) => {
        if (settled) return;
        settled = true;
        if (err || !api) {
          reject(
            mapError(
              err ?? new Error('Đăng nhập Facebook thất bại (không nhận được API client).')
            )
          );
          return;
        }
        resolve(new Ws3FcaClientAdapter(api, this.logger));
      };

      try {
        const maybePromise = loginFn(credentials, loginOptions, onComplete);
        if (isPromiseLike<unknown>(maybePromise)) {
          maybePromise.then(undefined, (err) => {
            if (settled) return;
            settled = true;
            reject(mapError(err));
          });
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(mapError(err));
        }
      }
    });
  }

  private resolveLoginFn(browserProfile: BrowserProfile = DEFAULT_BROWSER_PROFILE): Ws3FcaLoginFn {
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
    patchWs3FcaRuntimeModules(require, browserProfile);
    const mod = require('ws3-fca') as Ws3FcaModule;
    const loginFn = mod?.login ?? mod?.default?.login;
    if (typeof loginFn !== 'function') {
      throw new Error('Không tìm thấy hàm login trong module ws3-fca.');
    }
    return loginFn;
  }
}
