import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Page } from 'playwright';
import { TabActionLock } from '../core/tab-action-lock.js';
import type { CachedAttachment, MediaType } from '../shared/types.js';
import type { DomMediaCandidate, ObservedDomMessage } from './dom-probe.js';
import {
  installInPageMediaHooks,
  type BrowserMediaReadResult,
  type InPageHooksApi
} from './in-page-media-hooks.js';
import { encodeRgbaFramesToGif, isWebpBuffer } from './webp-transcoder.js';

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const DISPLAYED_SIZE_RE = /^(\d+(?:[.,]\d+)?)\s*(B|KB|MB|GB|TB)$/i;

const UNIT_MULTIPLIERS: Record<string, number> = {
  B: 1,
  KB: 1024,
  MB: 1024 * 1024,
  GB: 1024 * 1024 * 1024,
  TB: 1024 * 1024 * 1024 * 1024
};

const MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/ogg': '.ogv',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/x-m4a': '.m4a',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/webm': '.webm',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'text/plain': '.txt',
  'application/json': '.json'
};

const DEFAULT_EXT_BY_MEDIA_TYPE: Record<MediaType, string> = {
  image: '.jpg',
  sticker: '.png',
  video: '.mp4',
  audio: '.ogg',
  file: '.bin'
};

export function parseDisplayedByteSize(label: string | null): number | null {
  if (typeof label !== 'string') {
    return null;
  }
  const trimmed = label.trim();
  if (!trimmed) {
    return null;
  }
  const match = DISPLAYED_SIZE_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const numericValue = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(numericValue) || numericValue < 0) {
    return null;
  }
  const unit = match[2].toUpperCase();
  const multiplier = UNIT_MULTIPLIERS[unit];
  if (!multiplier) {
    return null;
  }
  return Math.round(numericValue * multiplier);
}

function buildPageHookScript(maxAttachmentBytes: number): string {
  return `(function() { const __name = (fn) => fn; (${installInPageMediaHooks.toString()})(${maxAttachmentBytes}); })();`;
}

function sniffExtensionFromBytes(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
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
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return '.ogg';
  }
  if (buf.length >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return '.mp4';
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') {
    return '.pdf';
  }
  return null;
}

function sanitizePathSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 120);
}

function extractUrlBasename(rawUrl: string | null): string | null {
  if (!rawUrl || /^(?:blob:|data:)/i.test(rawUrl)) {
    return null;
  }
  try {
    const cleanPath = rawUrl.split('?')[0].split('#')[0];
    const seg = decodeURIComponent(cleanPath.split('/').pop() ?? '').trim();
    if (seg && /\.[a-z0-9]{1,8}$/i.test(seg)) {
      return seg;
    }
  } catch {
    // Ignore malformed URI encoding
  }
  return null;
}

function resolveFileName(params: {
  candidate: DomMediaCandidate;
  mimeType?: string;
  suggestedName?: string;
  bytes?: Buffer;
  forcedExt?: string;
  index: number;
}): string {
  const { candidate, mimeType, suggestedName, bytes, forcedExt, index } = params;
  const normalizedMime = (mimeType ?? '').split(';')[0].trim().toLowerCase();
  const mimeExt = MIME_EXTENSIONS[normalizedMime] ?? null;
  const sniffedExt = bytes ? sniffExtensionFromBytes(bytes) : null;
  const fallbackExt = forcedExt ?? mimeExt ?? sniffedExt ?? DEFAULT_EXT_BY_MEDIA_TYPE[candidate.mediaType];

  const rawPreferred =
    suggestedName?.trim() ||
    (candidate.altOrName && /\.[a-z0-9]{1,8}$/i.test(candidate.altOrName.trim())
      ? candidate.altOrName.trim()
      : '') ||
    extractUrlBasename(candidate.src) ||
    candidate.altOrName?.trim() ||
    `${candidate.mediaType}-${index + 1}`;

  const safeRaw = sanitizePathSegment(rawPreferred, `${candidate.mediaType}-${index + 1}`);
  const parsed = path.parse(safeRaw);
  if (forcedExt) {
    const stem =
      parsed.ext && /^\.[a-z0-9]{1,8}$/i.test(parsed.ext)
        ? sanitizePathSegment(parsed.name, `${candidate.mediaType}-${index + 1}`)
        : safeRaw;
    return `${stem}${forcedExt.toLowerCase()}`;
  }
  if (parsed.ext && /^\.[a-z0-9]{1,8}$/i.test(parsed.ext)) {
    return `${sanitizePathSegment(parsed.name, `${candidate.mediaType}-${index + 1}`)}${parsed.ext.toLowerCase()}`;
  }
  return `${safeRaw}${fallbackExt}`;
}

function allocateUniqueFilePath(dirPath: string, desiredFileName: string): string {
  const parsed = path.parse(desiredFileName);
  let candidatePath = path.join(dirPath, desiredFileName);
  let counter = 2;
  while (fs.existsSync(candidatePath)) {
    candidatePath = path.join(dirPath, `${parsed.name}-${counter}${parsed.ext}`);
    counter++;
  }
  return candidatePath;
}

function parseDataUrl(dataUrl: string): { bytes: Buffer; mimeType: string } | null {
  const match = /^data:([^;,]*)(;base64)?,(.*)$/is.exec(dataUrl);
  if (!match) {
    return null;
  }
  const mimeType = match[1]?.trim() || 'application/octet-stream';
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? '';
  const bytes = isBase64
    ? Buffer.from(payload, 'base64')
    : Buffer.from(decodeURIComponent(payload), 'utf-8');
  return { bytes, mimeType };
}

export class MediaHarvester {
  private readonly mediaCacheDir: string;
  private readonly actionLock: TabActionLock;
  private readonly downloadTimeoutMs: number;
  private readonly hookedPages = new WeakSet<Page>();
  private readonly hookScript: string;
  private dlSeq = 0;

  constructor(
    mediaCacheDir: string,
    actionLock: TabActionLock,
    options?: { downloadTimeoutMs?: number }
  ) {
    this.mediaCacheDir = path.resolve(mediaCacheDir);
    this.actionLock = actionLock;
    this.downloadTimeoutMs = options?.downloadTimeoutMs ?? 10_000;
    this.hookScript = buildPageHookScript(MAX_ATTACHMENT_BYTES);
  }

  async installPageHooks(page: Page): Promise<void> {
    if (!this.hookedPages.has(page)) {
      await page.addInitScript(this.hookScript);
      this.hookedPages.add(page);
    }
    try {
      await page.evaluate(this.hookScript);
    } catch {
      // Page may still be on an initial/navigating frame; addInitScript will run on document creation
    }
  }

  async harvestForMessage(
    page: Page,
    threadId: string,
    msg: ObservedDomMessage
  ): Promise<{ attachments: Array<Omit<CachedAttachment, 'id'>>; hasOversizedMedia: boolean }> {
    if (!msg.media || msg.media.length === 0) {
      return { attachments: [], hasOversizedMedia: false };
    }

    await this.installPageHooks(page);

    const attachments: Array<Omit<CachedAttachment, 'id'>> = [];
    let hasOversizedMedia = false;

    const targetDir = path.join(
      this.mediaCacheDir,
      sanitizePathSegment(threadId, 'thread'),
      sanitizePathSegment(msg.localMsgId, 'msg')
    );

    const typeCounters: Record<MediaType, number> = {
      image: 0,
      sticker: 0,
      video: 0,
      audio: 0,
      file: 0
    };

    for (let i = 0; i < msg.media.length; i++) {
      const candidate = msg.media[i];
      const mediaIndexInType = typeCounters[candidate.mediaType]++;

      const estimatedBytes = parseDisplayedByteSize(candidate.displayedSizeText);
      if (estimatedBytes !== null && estimatedBytes > MAX_ATTACHMENT_BYTES) {
        hasOversizedMedia = true;
        continue;
      }

      if (candidate.mediaType === 'file') {
        const fileOutcome = await this.harvestFileCandidate(
          page,
          threadId,
          msg.localMsgId,
          candidate,
          mediaIndexInType,
          i,
          targetDir
        );
        if (fileOutcome.oversized) {
          hasOversizedMedia = true;
        } else if (fileOutcome.attachment) {
          attachments.push(fileOutcome.attachment);
        }
        continue;
      }

      const harvested = await this.harvestInlineMediaCandidate(
        page,
        threadId,
        msg.localMsgId,
        msg.senderName,
        candidate,
        mediaIndexInType,
        i,
        targetDir
      );
      if (harvested.oversized) {
        hasOversizedMedia = true;
      } else if (harvested.attachment) {
        attachments.push(harvested.attachment);
      }
    }

    return { attachments, hasOversizedMedia };
  }

  private async harvestInlineMediaCandidate(
    page: Page,
    threadId: string,
    localMsgId: string,
    senderName: string,
    candidate: DomMediaCandidate,
    mediaIndexInType: number,
    overallIndex: number,
    targetDir: string
  ): Promise<{ attachment?: Omit<CachedAttachment, 'id'>; oversized: boolean }> {
    let rawSrc = candidate.src?.trim() || null;

    if (!rawSrc) {
      rawSrc = await page
        .evaluate(
          (args) => {
            const hooks = (window as unknown as { __auMediaHooks?: InPageHooksApi }).__auMediaHooks;
            return hooks
              ? hooks.inspectRowMediaSrc(
                  args.localMsgId,
                  args.mediaType,
                  args.mediaIndex,
                  args.senderName
                )
              : null;
          },
          {
            localMsgId,
            mediaType: candidate.mediaType,
            mediaIndex: mediaIndexInType,
            senderName
          }
        )
        .catch(() => null);
    }

    if (!rawSrc && (candidate.mediaType === 'video' || candidate.mediaType === 'audio')) {
      rawSrc = await this.actionLock.runExclusive(threadId, async () => {
        return page
          .evaluate(
            (args) => {
              const hooks = (window as unknown as { __auMediaHooks?: InPageHooksApi }).__auMediaHooks;
              return hooks
                ? hooks.activateDeferredMedia(args.localMsgId, args.mediaType, args.mediaIndex)
                : null;
            },
            { localMsgId, mediaType: candidate.mediaType, mediaIndex: mediaIndexInType }
          )
          .catch(() => null);
      });
    }

    if (!rawSrc) {
      return { oversized: false };
    }

    const fetched = await this.fetchBufferWithPageOrContext(page, rawSrc);
    if (fetched.status === 'oversized') {
      return { oversized: true };
    }
    if (fetched.status !== 'ok' || !fetched.bytes) {
      return { oversized: false };
    }

    let finalBytes = fetched.bytes;
    let finalMimeType = fetched.mimeType;
    let forcedExt: string | undefined;

    // Pre-transcode .webp stickers/GIFs/images at harvest time into .gif (animated) or .png/.jpg (static)
    // so Messenger Web NEVER stalls 20-40s with "Rất tiếc, đã xảy ra lỗi khi phát video này" on resend
    if (
      (candidate.mediaType === 'sticker' || candidate.mediaType === 'image') &&
      isWebpBuffer(finalBytes, finalMimeType)
    ) {
      const transcoded = await this.transcodeWebpForResend(page, finalBytes, candidate.mediaType);
      if (transcoded && transcoded.bytes.byteLength <= MAX_ATTACHMENT_BYTES) {
        finalBytes = transcoded.bytes;
        finalMimeType = transcoded.mimeType;
        forcedExt = transcoded.ext;
      }
    }

    const originalName = resolveFileName({
      candidate,
      mimeType: finalMimeType,
      suggestedName: fetched.fileName,
      bytes: finalBytes,
      forcedExt,
      index: overallIndex
    });

    await fsp.mkdir(targetDir, { recursive: true });
    const filePath = allocateUniqueFilePath(targetDir, originalName);
    await fsp.writeFile(filePath, finalBytes);

    return {
      oversized: false,
      attachment: {
        localMsgId,
        mediaType: candidate.mediaType,
        filePath,
        fileSize: finalBytes.byteLength,
        originalName
      }
    };
  }

  private async transcodeWebpForResend(
    page: Page,
    webpBytes: Buffer,
    mediaType: MediaType
  ): Promise<{ bytes: Buffer; mimeType: string; ext: '.gif' | '.png' | '.jpg' } | null> {
    try {
      const decoded = await page
        .evaluate(
          (args) => {
            const hooks = (window as unknown as { __auMediaHooks?: InPageHooksApi }).__auMediaHooks;
            if (!hooks || typeof hooks.decodeWebpForResend !== 'function') {
              return Promise.resolve(null);
            }
            return hooks.decodeWebpForResend(args.base64Webp, {
              maxFrames: 30,
              maxAnimatedDim: 240,
              preferJpegForLargeStatic: args.preferJpegForLargeStatic
            });
          },
          {
            base64Webp: webpBytes.toString('base64'),
            preferJpegForLargeStatic: mediaType === 'image'
          }
        )
        .catch(() => null);

      if (!decoded) {
        return null;
      }

      if (decoded.kind === 'png' && decoded.imageBase64) {
        return {
          bytes: Buffer.from(decoded.imageBase64, 'base64'),
          mimeType: 'image/png',
          ext: '.png'
        };
      }

      if (decoded.kind === 'jpeg' && decoded.imageBase64) {
        return {
          bytes: Buffer.from(decoded.imageBase64, 'base64'),
          mimeType: 'image/jpeg',
          ext: '.jpg'
        };
      }

      if (decoded.kind === 'rgba-frames' && decoded.frames && decoded.frames.length > 0) {
        const rgbaFrames = decoded.frames.map((f) => ({
          rgba: new Uint8Array(Buffer.from(f.rgbaBase64, 'base64')),
          delayMs: f.delayMs
        }));
        const gifBytes = encodeRgbaFramesToGif(decoded.width, decoded.height, rgbaFrames);
        return {
          bytes: gifBytes,
          mimeType: 'image/gif',
          ext: '.gif'
        };
      }

      return null;
    } catch {
      return null;
    }
  }

  private isTrustedFileUrl(rawUrl: string | null, pageUrl: string): boolean {
    if (!rawUrl) return true;
    const trimmed = rawUrl.trim();
    if (!trimmed) return true;
    if (/^javascript:/i.test(trimmed)) return false;
    if (/^https?:\/\/l\.(?:messenger|facebook)\.com\/l\.php/i.test(trimmed)) return false;
    if (/^(?:blob:|data:|\/|\?|\.)/i.test(trimmed)) return true;
    try {
      const parsed = new URL(trimmed, pageUrl || 'https://www.messenger.com/');
      let pageOrigin = '';
      try {
        pageOrigin = pageUrl ? new URL(pageUrl).origin : '';
      } catch {
        pageOrigin = '';
      }
      if (pageOrigin && parsed.origin === pageOrigin) return true;
      const h = parsed.hostname.toLowerCase();
      if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
      if (h === 'l.messenger.com' || h === 'l.facebook.com') return false;
      return (
        h === 'messenger.com' ||
        h.endsWith('.messenger.com') ||
        h === 'facebook.com' ||
        h.endsWith('.facebook.com') ||
        h.endsWith('.fbsbx.com') ||
        h.endsWith('.fbcdn.net')
      );
    } catch {
      return false;
    }
  }

  private async harvestFileCandidate(
    page: Page,
    threadId: string,
    localMsgId: string,
    candidate: DomMediaCandidate,
    fileIndex: number,
    overallIndex: number,
    targetDir: string
  ): Promise<{ attachment?: Omit<CachedAttachment, 'id'>; oversized: boolean }> {
    if (!this.isTrustedFileUrl(candidate.src, page.url())) {
      return { oversized: false };
    }
    return this.actionLock.runExclusive(threadId, async () => {
      const token = `au-dl-${Date.now()}-${++this.dlSeq}`;
      let tagged = false;
      try {
        tagged = await page
          .evaluate(
            (args) => {
              const hooks = (window as unknown as { __auMediaHooks?: InPageHooksApi }).__auMediaHooks;
              if (!hooks) return false;
              return hooks.tagFileDownloadTarget(
                args.localMsgId,
                args.fileIndex,
                args.candidateSrc,
                args.altOrName,
                args.displayedSizeText,
                args.token
              );
            },
            {
              localMsgId,
              fileIndex,
              candidateSrc: candidate.src,
              altOrName: candidate.altOrName,
              displayedSizeText: candidate.displayedSizeText,
              token
            }
          )
          .catch(() => false);

        if (tagged) {
          const downloadPromise = page.waitForEvent('download', { timeout: this.downloadTimeoutMs });
          await page.locator(`[data-au-dl-target="${token}"]`).first().click({ timeout: 5_000 });
          const download = await downloadPromise;

          const suggested = download.suggestedFilename();
          const originalName = resolveFileName({
            candidate,
            suggestedName: suggested,
            index: overallIndex
          });

          await fsp.mkdir(targetDir, { recursive: true });
          const destPath = allocateUniqueFilePath(targetDir, originalName);
          await download.saveAs(destPath);

          const st = await fsp.stat(destPath);
          if (st.size > MAX_ATTACHMENT_BYTES) {
            await fsp.rm(destPath, { force: true });
            return { oversized: true };
          }

          return {
            oversized: false,
            attachment: {
              localMsgId,
              mediaType: 'file',
              filePath: destPath,
              fileSize: st.size,
              originalName
            }
          };
        }

        if (candidate.src) {
          const fetched = await this.fetchBufferWithPageOrContext(page, candidate.src);
          if (fetched.status === 'oversized') {
            return { oversized: true };
          }
          if (fetched.status === 'ok' && fetched.bytes) {
            const originalName = resolveFileName({
              candidate,
              mimeType: fetched.mimeType,
              suggestedName: fetched.fileName,
              bytes: fetched.bytes,
              index: overallIndex
            });
            await fsp.mkdir(targetDir, { recursive: true });
            const destPath = allocateUniqueFilePath(targetDir, originalName);
            await fsp.writeFile(destPath, fetched.bytes);
            return {
              oversized: false,
              attachment: {
                localMsgId,
                mediaType: 'file',
                filePath: destPath,
                fileSize: fetched.bytes.byteLength,
                originalName
              }
            };
          }
        }

        return { oversized: false };
      } catch {
        return { oversized: false };
      } finally {
        if (tagged) {
          await page
            .evaluate((t) => {
              const hooks = (window as unknown as { __auMediaHooks?: InPageHooksApi }).__auMediaHooks;
              hooks?.clearFileDownloadTarget(t);
            }, token)
            .catch(() => {});
        }
      }
    });
  }

  private resolveCandidateHttpUrl(rawUrl: string, pageUrl: string): string | null {
    if (/^(?:blob:|data:)/i.test(rawUrl)) {
      return null;
    }
    if (/^https?:\/\//i.test(rawUrl)) {
      return rawUrl;
    }
    try {
      const resolved = new URL(rawUrl, pageUrl).href;
      return /^https?:\/\//i.test(resolved) ? resolved : null;
    } catch {
      return null;
    }
  }

  private async fetchDirectHttpInNode(
    page: Page,
    httpUrl: string
  ): Promise<{
    status: 'ok' | 'oversized' | 'error';
    bytes?: Buffer;
    mimeType?: string;
  }> {
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), this.downloadTimeoutMs);
    try {
      const cookies = await page
        .context()
        .cookies(httpUrl)
        .catch(() => [] as Array<{ name: string; value: string }>);
      const headers: Record<string, string> = {};
      if (cookies.length > 0) {
        headers.cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }

      const resp = await fetch(httpUrl, {
        headers,
        redirect: 'follow',
        signal: controller.signal
      });
      if (!resp.ok) {
        controller.abort();
        return { status: 'error' };
      }

      const cl = resp.headers.get('content-length');
      if (cl !== null) {
        const parsedCl = Number(cl);
        if (Number.isFinite(parsedCl) && parsedCl > MAX_ATTACHMENT_BYTES) {
          controller.abort();
          return { status: 'oversized' };
        }
      }

      const mimeType = (resp.headers.get('content-type') ?? '').split(';')[0].trim();

      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > MAX_ATTACHMENT_BYTES) {
              await reader.cancel().catch(() => {});
              controller.abort();
              return { status: 'oversized' };
            }
            chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          }
        }
        return { status: 'ok', bytes: Buffer.concat(chunks, total), mimeType };
      }

      const ab = await resp.arrayBuffer();
      if (ab.byteLength > MAX_ATTACHMENT_BYTES) {
        return { status: 'oversized' };
      }
      return { status: 'ok', bytes: Buffer.from(ab), mimeType };
    } catch {
      return { status: 'error' };
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  private async fetchBufferWithPageOrContext(
    page: Page,
    rawUrl: string
  ): Promise<{
    status: 'ok' | 'oversized' | 'error';
    bytes?: Buffer;
    mimeType?: string;
    fileName?: string;
  }> {
    if (/^data:/i.test(rawUrl)) {
      const parsed = parseDataUrl(rawUrl);
      if (!parsed) {
        return { status: 'error' };
      }
      if (parsed.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        return { status: 'oversized' };
      }
      return { status: 'ok', bytes: parsed.bytes, mimeType: parsed.mimeType };
    }

    // 1. Prefer direct Node HTTP download via cookie-sharing Playwright request context
    //    (avoids in-browser base64 encoding + CDP copy overhead for HTTP media)
    const directHttpUrl = this.resolveCandidateHttpUrl(rawUrl, page.url());
    if (directHttpUrl) {
      const directResult = await this.fetchDirectHttpInNode(page, directHttpUrl);
      if (directResult.status === 'ok' || directResult.status === 'oversized') {
        return directResult;
      }
    }

    // 2. Use in-page reader for blob:/MSE URLs or if direct Node HTTP failed
    const inPage = await page
      .evaluate(
        (args) => {
          const hooks = (window as unknown as { __auMediaHooks?: InPageHooksApi }).__auMediaHooks;
          if (!hooks) {
            return Promise.resolve<BrowserMediaReadResult>({
              status: 'fetch_failed',
              resolvedUrl: args.url,
              reason: 'hooks_missing'
            });
          }
          return hooks.readMediaUrl(args.url, args.maxBytes);
        },
        { url: rawUrl, maxBytes: MAX_ATTACHMENT_BYTES }
      )
      .catch(
        (): BrowserMediaReadResult => ({
          status: 'fetch_failed',
          resolvedUrl: rawUrl,
          reason: 'evaluate_failed'
        })
      );

    if (inPage.status === 'oversized') {
      return { status: 'oversized' };
    }

    if (inPage.status === 'ok' && typeof inPage.base64 === 'string') {
      const bytes = Buffer.from(inPage.base64, 'base64');
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        return { status: 'oversized' };
      }
      return {
        status: 'ok',
        bytes,
        mimeType: inPage.mimeType,
        fileName: inPage.fileName
      };
    }

    return { status: 'error' };
  }
}
