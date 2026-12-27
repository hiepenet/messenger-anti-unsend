import fs from 'node:fs';
import fsp, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { AppLogger, MediaType } from '../shared/types.js';
import {
  DEFAULT_BROWSER_PROFILE,
  type MqttAttachmentKind,
  type MqttIncomingAttachment
} from './mqtt-types.js';

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_DOWNLOADS = 2;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;
const MAGIC_SNIFF_BYTES = 64;
const FACEBOOK_MEDIA_HOST_SUFFIXES = ['facebook.com', 'messenger.com', 'fbsbx.com', 'fbcdn.net'];

export interface DownloadAttachmentsOptions {
  cookieHeader?: string;
  userAgent?: string;
}

function isFacebookMediaHost(rawUrl: string): boolean {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return FACEBOOK_MEDIA_HOST_SUFFIXES.some(
      (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`)
    );
  } catch {
    return false;
  }
}

function looksLikeHtmlDocument(buf: Buffer): boolean {
  const sample = buf.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
  return sample.startsWith('<!doctype html') || sample.startsWith('<html');
}

export interface DownloadedAttachment {
  mediaType: MediaType;
  filePath: string;
  fileSize: number;
  originalName: string;
}

export interface DownloadBatchResult {
  attachments: DownloadedAttachment[];
  hasOversizedMedia: boolean;
  failedCount: number;
}

export interface MediaDownloaderOptions {
  mediaCacheDir: string;
  maxBytes?: number;
  maxConcurrent?: number;
  timeoutMs?: number;
  logger?: AppLogger;
  fetchFn?: typeof fetch;
}

const DEFAULT_EXT_BY_KIND: Record<MqttAttachmentKind, string> = {
  photo: '.jpg',
  animated_image: '.gif',
  sticker: '.png',
  video: '.mp4',
  audio: '.mp3',
  file: '.bin',
  share: '.bin',
  location: '.bin'
};

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/ogg': '.ogv',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/opus': '.ogg',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/webm': '.webm',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'text/plain': '.txt',
  'application/json': '.json'
};

export function mapAttachmentKindToMediaType(kind: MqttAttachmentKind): MediaType {
  switch (kind) {
    case 'photo':
    case 'animated_image':
      return 'image';
    case 'video':
      return 'video';
    case 'audio':
      return 'audio';
    case 'sticker':
      return 'sticker';
    case 'file':
    default:
      return 'file';
  }
}

function isHttpOrHttpsUrl(rawUrl: string | null): rawUrl is string {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizePathSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/\.\.+/g, '_')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 100);
}

function sanitizeFilenameInput(rawName: string | null): string | null {
  if (!rawName || typeof rawName !== 'string') {
    return null;
  }
  const segments = rawName.split(/[\\/]/).filter(Boolean);
  const last = segments.pop()?.trim() ?? '';
  if (!last) {
    return null;
  }
  const cleaned = last
    .replace(/\.\.+/g, '.')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return null;
  }
  return cleaned.slice(0, 120);
}

function extractUrlBasename(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const seg = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() ?? '').trim();
    return sanitizeFilenameInput(seg);
  } catch {
    return null;
  }
}

function sniffExtensionFromBytes(buf: Buffer): string | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return '.png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return '.jpg';
  }
  if (buf.length >= 6 && buf.subarray(0, 4).toString('ascii') === 'GIF8') {
    return '.gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp';
  }
  if (buf.length >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    if (buf.length >= 12) {
      const brand = buf.subarray(8, 12).toString('ascii');
      if (brand === 'qt  ') {
        return '.mov';
      }
      if (brand === 'M4A ' || brand === 'M4B ') {
        return '.m4a';
      }
    }
    return '.mp4';
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return '.webm';
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return '.ogg';
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') {
    return '.pdf';
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) ||
      (buf[2] === 0x05 && buf[3] === 0x06) ||
      (buf[2] === 0x07 && buf[3] === 0x08))
  ) {
    return '.zip';
  }
  if (
    (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') ||
    (buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0x00)
  ) {
    return '.mp3';
  }
  return null;
}

function resolveDownloadNames(params: {
  attachment: MqttIncomingAttachment;
  url: string;
  contentType: string | null;
  headBytes: Buffer;
  index: number;
}): { fileName: string; originalName: string } {
  const { attachment, url, contentType, headBytes, index } = params;
  const mediaType = mapAttachmentKindToMediaType(attachment.type);
  const defaultStem = `${mediaType}-${index + 1}`;

  const normalizedMime = (contentType ?? '').split(';')[0].trim().toLowerCase();
  const mimeExt = MIME_TO_EXT[normalizedMime] ?? null;
  const sniffedExt = sniffExtensionFromBytes(headBytes);
  const urlName = extractUrlBasename(url);
  const urlParsed = urlName ? path.parse(urlName) : null;
  const urlExt =
    urlParsed && /^\.[a-z0-9]{1,8}$/i.test(urlParsed.ext) ? urlParsed.ext.toLowerCase() : null;

  const explicitName = sanitizeFilenameInput(attachment.filename);
  const explicitParsed = explicitName ? path.parse(explicitName) : null;
  if (explicitName && explicitParsed && /^\.[a-z0-9]{1,8}$/i.test(explicitParsed.ext)) {
    const stem = sanitizePathSegment(explicitParsed.name, defaultStem);
    const ext = explicitParsed.ext.toLowerCase();
    const fileName = `${stem}${ext}`;
    return { fileName, originalName: explicitName };
  }

  const rawChosenExt = sniffedExt ?? mimeExt ?? urlExt ?? DEFAULT_EXT_BY_KIND[attachment.type];
  const chosenExt =
    attachment.type === 'audio' && rawChosenExt === '.mp4' ? '.m4a' : rawChosenExt;
  const stemCandidate =
    explicitName ||
    (urlParsed?.name ? sanitizePathSegment(urlParsed.name, defaultStem) : '') ||
    defaultStem;
  const safeStem = sanitizePathSegment(stemCandidate, defaultStem);
  const fileName = `${safeStem}${chosenExt}`;
  return { fileName, originalName: fileName };
}

type SingleDownloadOutcome =
  | { status: 'ok'; attachment: DownloadedAttachment }
  | { status: 'oversized' }
  | { status: 'error' }
  | { status: 'skipped' };

export class MediaDownloader {
  private readonly mediaCacheDir: string;
  private readonly maxBytes: number;
  private readonly maxConcurrent: number;
  private readonly timeoutMs: number;
  private readonly logger?: AppLogger;
  private readonly fetchFn: typeof fetch;

  private activeDownloads = 0;
  private readonly waitQueue: Array<() => void> = [];
  private readonly reservedPaths = new Set<string>();
  private tempSeq = 0;

  constructor(options: MediaDownloaderOptions) {
    this.mediaCacheDir = path.resolve(options.mediaCacheDir);
    this.maxBytes = Math.max(1, options.maxBytes ?? MAX_ATTACHMENT_BYTES);
    this.maxConcurrent = Math.max(
      1,
      Math.floor(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_DOWNLOADS)
    );
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS);
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  async downloadAttachments(
    threadId: string,
    messageId: string,
    attachments: MqttIncomingAttachment[],
    options?: DownloadAttachmentsOptions
  ): Promise<DownloadBatchResult> {
    if (!Array.isArray(attachments) || attachments.length === 0) {
      return { attachments: [], hasOversizedMedia: false, failedCount: 0 };
    }

    const safeThread = sanitizePathSegment(threadId, 'thread');
    const safeMessage = sanitizePathSegment(messageId, 'message');
    const targetDir = path.resolve(this.mediaCacheDir, safeThread, safeMessage);
    if (!this.isInsideDir(this.mediaCacheDir, targetDir)) {
      throw new Error('Invalid media cache target directory');
    }

    const cookieHeader = options?.cookieHeader?.trim() || undefined;
    const userAgent = options?.userAgent?.trim() || DEFAULT_BROWSER_PROFILE.userAgent;

    const outcomes = await Promise.all(
      attachments.map((att, index) => {
        if (
          att.type === 'sticker' ||
          att.type === 'share' ||
          att.type === 'location' ||
          !isHttpOrHttpsUrl(att.url)
        ) {
          return Promise.resolve<SingleDownloadOutcome>({ status: 'skipped' });
        }
        const validUrl = att.url.trim();
        return this.withSemaphore(() =>
          this.downloadSingle(targetDir, att, validUrl, index, cookieHeader, userAgent)
        );
      })
    );

    const downloaded: DownloadedAttachment[] = [];
    let hasOversizedMedia = false;
    let failedCount = 0;

    for (const outcome of outcomes) {
      if (outcome.status === 'ok') {
        downloaded.push(outcome.attachment);
      } else if (outcome.status === 'oversized') {
        hasOversizedMedia = true;
      } else if (outcome.status === 'error') {
        failedCount += 1;
      }
    }

    if (downloaded.length === 0) {
      await fsp.rmdir(targetDir).catch(() => {});
    }

    return {
      attachments: downloaded,
      hasOversizedMedia,
      failedCount
    };
  }

  private async downloadSingle(
    targetDir: string,
    attachment: MqttIncomingAttachment,
    url: string,
    index: number,
    cookieHeader?: string,
    userAgent: string = DEFAULT_BROWSER_PROFILE.userAgent
  ): Promise<SingleDownloadOutcome> {
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), this.timeoutMs);
    timeoutHandle.unref?.();

    let fh: FileHandle | null = null;
    let tempFilePath: string | null = null;
    let moved = false;

    try {
      const requestHeaders: Record<string, string> = {
        'User-Agent': userAgent
      };
      if (cookieHeader && isFacebookMediaHost(url)) {
        requestHeaders['Cookie'] = cookieHeader;
        requestHeaders['Referer'] = 'https://www.messenger.com/';
      }

      const response = await this.fetchFn(url, {
        signal: controller.signal,
        redirect: 'follow',
        headers: requestHeaders
      });

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        controller.abort();
        this.logger?.warn('Attachment download returned non-OK status', {
          url,
          status: response.status
        });
        return { status: 'error' };
      }

      const contentTypeHeader = (response.headers.get('content-type') ?? '').toLowerCase();
      const finalResponseUrl = typeof response.url === 'string' ? response.url.toLowerCase() : '';
      const isHtmlResponse = contentTypeHeader.includes('text/html');
      const isLoginRedirect =
        finalResponseUrl.includes('/login') || finalResponseUrl.includes('/checkpoint');
      if (isLoginRedirect || (isHtmlResponse && attachment.type !== 'file')) {
        await response.body?.cancel().catch(() => {});
        controller.abort();
        this.logger?.warn('Attachment download returned HTML/login page instead of media', {
          url,
          attachmentType: attachment.type,
          contentType: contentTypeHeader
        });
        return { status: 'error' };
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const parsedCl = Number(contentLengthHeader.trim());
        if (Number.isFinite(parsedCl) && parsedCl > this.maxBytes) {
          await response.body?.cancel().catch(() => {});
          controller.abort();
          return { status: 'oversized' };
        }
      }

      await fsp.mkdir(targetDir, { recursive: true });
      this.tempSeq += 1;
      tempFilePath = path.join(targetDir, `.part-${process.pid}-${Date.now()}-${this.tempSeq}`);
      fh = await fsp.open(tempFilePath, 'w');

      let totalBytes = 0;
      const headChunks: Buffer[] = [];
      let headBytesCount = 0;

      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (!value || value.byteLength === 0) {
            continue;
          }

          totalBytes += value.byteLength;
          if (totalBytes > this.maxBytes) {
            await reader.cancel().catch(() => {});
            controller.abort();
            return { status: 'oversized' };
          }

          const chunkBuf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          if (headBytesCount < MAGIC_SNIFF_BYTES) {
            const needed = MAGIC_SNIFF_BYTES - headBytesCount;
            const slice = chunkBuf.subarray(0, needed);
            headChunks.push(slice);
            headBytesCount += slice.length;
          }

          await fh.write(chunkBuf);
        }
      } else {
        const ab = await response.arrayBuffer();
        if (ab.byteLength > this.maxBytes) {
          return { status: 'oversized' };
        }
        const fullBuf = Buffer.from(ab);
        totalBytes = fullBuf.byteLength;
        if (totalBytes > 0) {
          headChunks.push(fullBuf.subarray(0, MAGIC_SNIFF_BYTES));
          await fh.write(fullBuf);
        }
      }

      await fh.close();
      fh = null;

      const headBytes = Buffer.concat(headChunks);
      if (attachment.type !== 'file' && looksLikeHtmlDocument(headBytes)) {
        this.logger?.warn('Attachment download payload looks like HTML instead of media', {
          url,
          attachmentType: attachment.type
        });
        return { status: 'error' };
      }

      const { fileName, originalName } = resolveDownloadNames({
        attachment,
        url,
        contentType: response.headers.get('content-type'),
        headBytes,
        index
      });

      const finalPath = await this.moveToUniqueFinalPath(tempFilePath, targetDir, fileName);
      moved = true;

      return {
        status: 'ok',
        attachment: {
          mediaType: mapAttachmentKindToMediaType(attachment.type),
          filePath: finalPath,
          fileSize: totalBytes,
          originalName
        }
      };
    } catch (err) {
      this.logger?.warn('Failed to download attachment', {
        url,
        error: err instanceof Error ? err.message : String(err)
      });
      return { status: 'error' };
    } finally {
      clearTimeout(timeoutHandle);
      if (fh !== null) {
        await fh.close().catch(() => {});
      }
      if (!moved && tempFilePath) {
        await fsp.unlink(tempFilePath).catch(() => {});
      }
    }
  }

  private async moveToUniqueFinalPath(
    tempPath: string,
    targetDir: string,
    desiredFileName: string
  ): Promise<string> {
    const parsed = path.parse(desiredFileName);
    let counter = 1;
    while (true) {
      const candidateName =
        counter === 1 ? desiredFileName : `${parsed.name}-${counter}${parsed.ext}`;
      const candidatePath = path.resolve(targetDir, candidateName);
      if (!this.isInsideDir(this.mediaCacheDir, candidatePath) || !this.isInsideDir(targetDir, candidatePath)) {
        throw new Error('Unsafe attachment file path');
      }
      if (!this.reservedPaths.has(candidatePath) && !fs.existsSync(candidatePath)) {
        this.reservedPaths.add(candidatePath);
        try {
          await fsp.rename(tempPath, candidatePath);
          return candidatePath;
        } finally {
          this.reservedPaths.delete(candidatePath);
        }
      }
      counter += 1;
    }
  }

  private isInsideDir(baseDir: string, targetPath: string): boolean {
    const rel = path.relative(baseDir, targetPath);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  private async withSemaphore<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquireSlot();
    try {
      return await fn();
    } finally {
      this.releaseSlot();
    }
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeDownloads < this.maxConcurrent) {
      this.activeDownloads += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
  }

  private releaseSlot(): void {
    const next = this.waitQueue.shift();
    if (next) {
      next();
    } else {
      this.activeDownloads = Math.max(0, this.activeDownloads - 1);
    }
  }
}
