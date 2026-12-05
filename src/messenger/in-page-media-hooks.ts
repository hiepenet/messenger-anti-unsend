import type { MediaType } from '../shared/types.js';

export interface BrowserMediaReadResult {
  status: 'ok' | 'oversized' | 'error' | 'fetch_failed';
  resolvedUrl: string;
  base64?: string;
  mimeType?: string;
  fileName?: string;
  reason?: string;
}

export interface BrowserDecodedWebpPayload {
  kind: 'png' | 'jpeg' | 'rgba-frames';
  width: number;
  height: number;
  imageBase64?: string;
  frames?: Array<{ rgbaBase64: string; delayMs: number }>;
}

export interface InPageHooksApi {
  readMediaUrl(rawUrl: string, maxBytes: number): Promise<BrowserMediaReadResult>;
  inspectRowMediaSrc(
    localMsgId: string,
    mediaType: MediaType,
    mediaIndex: number,
    senderName?: string
  ): Promise<string | null> | string | null;
  activateDeferredMedia(
    localMsgId: string,
    mediaType: MediaType,
    mediaIndex: number
  ): Promise<string | null>;
  decodeWebpForResend?: (
    base64Webp: string,
    options?: {
      maxFrames?: number;
      maxAnimatedDim?: number;
      preferJpegForLargeStatic?: boolean;
    }
  ) => Promise<BrowserDecodedWebpPayload | null>;
  tagFileDownloadTarget(
    localMsgId: string,
    fileIndex: number,
    candidateSrc: string | null,
    altOrName: string,
    displayedSizeText: string | null,
    token: string
  ): boolean;
  clearFileDownloadTarget(token: string): void;
  getRetainedCount?: () => number;
}

/**
 * Self-contained browser hook installer serialized via `.toString()` into Messenger tabs.
 * MUST NOT reference any module-level runtime symbols (only `import type` is allowed).
 */
export function installInPageMediaHooks(MAX_BYTES: number): void {
  interface BlobRegistryRecord {
    kind: 'blob';
    oversized: boolean;
    blob?: Blob;
    size: number;
    mimeType: string;
    fileName: string;
  }

  interface MseRegistryRecord {
    kind: 'mse';
    oversized: boolean;
    chunks: Uint8Array[];
    size: number;
    mimeType: string;
    fileName: string;
  }

  type RegistryRecord = BlobRegistryRecord | MseRegistryRecord;

  const win = window as unknown as {
    __auMediaHooksInstalled?: boolean;
    __auMediaHooks?: InPageHooksApi;
  };

  if (win.__auMediaHooksInstalled && win.__auMediaHooks) {
    return;
  }
  win.__auMediaHooksInstalled = true;

  const MAX_TRACKED_ENTRIES = 64;
  const registry = new Map<string, RegistryRecord>();
  const mseByObject = typeof WeakMap !== 'undefined' ? new WeakMap<MediaSource, MseRegistryRecord>() : null;
  const mseBySourceBuffer =
    typeof WeakMap !== 'undefined' ? new WeakMap<SourceBuffer, MseRegistryRecord>() : null;

  const enforceMute = (el: unknown): void => {
    if (el && typeof HTMLMediaElement !== 'undefined' && el instanceof HTMLMediaElement) {
      try {
        if (!el.muted) el.muted = true;
        if (!el.defaultMuted) el.defaultMuted = true;
        if (el.volume !== 0) el.volume = 0;
      } catch {
        // Ignore read-only media state errors
      }
    }
  };

  try {
    if (typeof document !== 'undefined' && document.querySelectorAll) {
      document.querySelectorAll('audio, video').forEach((el) => enforceMute(el));
    }
  } catch {
    // Ignore early DOM errors
  }

  if (typeof HTMLMediaElement !== 'undefined' && HTMLMediaElement.prototype) {
    const origPlay = HTMLMediaElement.prototype.play;
    if (typeof origPlay === 'function') {
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement): Promise<void> {
        enforceMute(this);
        return origPlay.apply(this);
      };
    }
  }

  for (const evtName of ['play', 'playing', 'volumechange', 'loadedmetadata', 'loadstart']) {
    window.addEventListener(
      evtName,
      (e) => {
        enforceMute(e?.target);
      },
      true
    );
  }

  const trimRegistry = (): void => {
    while (registry.size > MAX_TRACKED_ENTRIES) {
      const oldestKey = registry.keys().next().value;
      if (oldestKey === undefined) break;
      registry.delete(oldestKey);
    }
  };

  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const origCreateObjectURL = URL.createObjectURL;
    URL.createObjectURL = function (obj: Blob | MediaSource): string {
      const objectUrl = origCreateObjectURL.call(this, obj);
      try {
        if (typeof Blob !== 'undefined' && obj instanceof Blob) {
          const fileName = typeof File !== 'undefined' && obj instanceof File ? obj.name : '';
          if (obj.size > MAX_BYTES) {
            registry.set(objectUrl, {
              kind: 'blob',
              oversized: true,
              size: obj.size,
              mimeType: obj.type || '',
              fileName
            });
          } else {
            registry.set(objectUrl, {
              kind: 'blob',
              oversized: false,
              blob: obj,
              size: obj.size,
              mimeType: obj.type || '',
              fileName
            });
          }
          trimRegistry();
        } else if (typeof MediaSource !== 'undefined' && obj instanceof MediaSource && mseByObject) {
          const mseRec: MseRegistryRecord = {
            kind: 'mse',
            oversized: false,
            chunks: [],
            size: 0,
            mimeType: '',
            fileName: ''
          };
          mseByObject.set(obj, mseRec);
          registry.set(objectUrl, mseRec);
          trimRegistry();
        }
      } catch {
        // Ignore capture errors
      }
      return objectUrl;
    };
  }

  if (
    typeof MediaSource !== 'undefined' &&
    MediaSource.prototype &&
    typeof SourceBuffer !== 'undefined' &&
    SourceBuffer.prototype &&
    mseByObject &&
    mseBySourceBuffer
  ) {
    const origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (
      this: MediaSource,
      mimeType: string
    ): SourceBuffer {
      const sb = origAddSourceBuffer.call(this, mimeType);
      try {
        const rec = mseByObject.get(this);
        if (rec) {
          if (!rec.mimeType && mimeType) {
            rec.mimeType = String(mimeType).split(';')[0].trim();
          }
          mseBySourceBuffer.set(sb, rec);
        }
      } catch {
        // Ignore MSE hook errors
      }
      return sb;
    };

    const origAppendBuffer = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = function (
      this: SourceBuffer,
      data: BufferSource
    ): void {
      try {
        const rec = mseBySourceBuffer.get(this);
        if (rec && !rec.oversized && data) {
          const view =
            data instanceof ArrayBuffer
              ? new Uint8Array(data.slice(0))
              : ArrayBuffer.isView(data)
                ? new Uint8Array(
                    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
                  )
                : null;
          if (view) {
            if (rec.size + view.byteLength > MAX_BYTES) {
              rec.oversized = true;
              rec.chunks = [];
            } else {
              rec.chunks.push(view);
              rec.size += view.byteLength;
            }
          }
        }
      } catch {
        // Ignore MSE capture errors
      }
      return origAppendBuffer.call(this, data);
    };
  }

  const toBase64 = (bytes: Uint8Array): string => {
    const chunks: string[] = [];
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
    }
    return btoa(chunks.join(''));
  };

  const escapeAttr = (val: string): string => {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(val);
    }
    return String(val).replace(/["\\]/g, '\\$&');
  };

  const findRow = (localMsgId: string): Element | null => {
    if (!localMsgId || typeof document === 'undefined') return null;
    return document.querySelector(`[data-au-id="${escapeAttr(localMsgId)}"]`);
  };

  const resolveUrl = (rawUrl: string): string => {
    if (!rawUrl) return '';
    if (/^(?:blob:|data:)/i.test(rawUrl)) return rawUrl;
    try {
      return new URL(rawUrl, window.location.href).href;
    } catch {
      return rawUrl;
    }
  };

  const readMediaUrl = async (rawUrl: string, maxBytes: number): Promise<BrowserMediaReadResult> => {
    const resolvedUrl = resolveUrl(rawUrl);
    if (!resolvedUrl) {
      return { status: 'error', resolvedUrl: '', reason: 'empty_url' };
    }

    if (/^blob:/i.test(resolvedUrl)) {
      const rec = registry.get(resolvedUrl);
      if (rec) {
        if (rec.oversized) {
          return { status: 'oversized', resolvedUrl };
        }
        if (rec.kind === 'blob' && rec.blob) {
          const ab = await rec.blob.arrayBuffer();
          if (ab.byteLength > maxBytes) {
            registry.delete(resolvedUrl);
            return { status: 'oversized', resolvedUrl };
          }
          const mimeType = rec.mimeType || '';
          const fileName = rec.fileName || '';
          registry.delete(resolvedUrl);
          return {
            status: 'ok',
            resolvedUrl,
            base64: toBase64(new Uint8Array(ab)),
            mimeType,
            fileName
          };
        }
        if (rec.kind === 'mse') {
          if (rec.size > maxBytes) {
            registry.delete(resolvedUrl);
            return { status: 'oversized', resolvedUrl };
          }
          const merged = new Uint8Array(rec.size);
          let offset = 0;
          for (const c of rec.chunks) {
            merged.set(c, offset);
            offset += c.byteLength;
          }
          const mimeType = rec.mimeType || '';
          const fileName = rec.fileName || '';
          registry.delete(resolvedUrl);
          return {
            status: 'ok',
            resolvedUrl,
            base64: toBase64(merged),
            mimeType,
            fileName
          };
        }
      }
    }

    const controller = new AbortController();
    try {
      const resp = await fetch(resolvedUrl, {
        credentials: 'include',
        signal: controller.signal
      });
      if (!resp.ok) {
        return { status: 'error', resolvedUrl, reason: `http_${resp.status}` };
      }
      const clHeader = resp.headers.get('content-length');
      if (clHeader !== null) {
        const parsedCl = Number(clHeader);
        if (Number.isFinite(parsedCl) && parsedCl > maxBytes) {
          controller.abort();
          return { status: 'oversized', resolvedUrl };
        }
      }

      const mimeType = (resp.headers.get('content-type') || '').split(';')[0].trim();

      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        const parts: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > maxBytes) {
              try {
                await reader.cancel();
              } catch {
                // Ignore cancel errors
              }
              controller.abort();
              return { status: 'oversized', resolvedUrl };
            }
            parts.push(value);
          }
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          merged.set(part, offset);
          offset += part.byteLength;
        }
        return {
          status: 'ok',
          resolvedUrl,
          base64: toBase64(merged),
          mimeType,
          fileName: ''
        };
      }

      const ab = await resp.arrayBuffer();
      if (ab.byteLength > maxBytes) {
        return { status: 'oversized', resolvedUrl };
      }
      return {
        status: 'ok',
        resolvedUrl,
        base64: toBase64(new Uint8Array(ab)),
        mimeType,
        fileName: ''
      };
    } catch (err) {
      return {
        status: 'fetch_failed',
        resolvedUrl,
        reason: err instanceof Error ? err.message : String(err)
      };
    }
  };

  const SEEN_BY_HOOK_RE = /^(?:đã xem bởi|seen by)\b/i;
  const REACTION_HOOK_RE = /bày tỏ cảm xúc|react|trả lời|reply|xem thêm|more actions/i;
  const STICKER_HOOK_RE = /sticker|nhãn dán/i;

  const hasStickerMarkerBeforeRow = (el: Element, row: Element): boolean => {
    let cur: Element | null = el;
    while (cur && cur !== row && row.contains(cur)) {
      const aria = (cur.getAttribute('aria-label') || '').trim();
      const alt = (cur.getAttribute('alt') || '').trim();
      const testId = cur.getAttribute('data-testid') || '';
      const mediaAttr = cur.getAttribute('data-media-type') || '';
      const cls = typeof cur.className === 'string' ? cur.className : '';
      if (
        cur.hasAttribute('data-sticker') ||
        STICKER_HOOK_RE.test(aria) ||
        STICKER_HOOK_RE.test(alt) ||
        STICKER_HOOK_RE.test(testId) ||
        STICKER_HOOK_RE.test(mediaAttr) ||
        STICKER_HOOK_RE.test(cls)
      ) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  };

  const isNonContentImg = (
    img: HTMLImageElement,
    row: Element,
    senderName?: string
  ): boolean => {
    if (!img) return true;
    if (
      img.hasAttribute('data-emoji') ||
      /images\/emoji\.php|\/emoji\//i.test(img.getAttribute('src') || '')
    ) {
      return true;
    }
    if (
      img.closest(
        '[data-avatar], [data-seen-avatar], [data-reactions], [data-visualcompletion="ignore-dynamic"]'
      )
    ) {
      return true;
    }
    const btn = img.closest('button, [role="button"]');
    if (
      btn &&
      (btn.tagName.toUpperCase() === 'BUTTON' ||
        REACTION_HOOK_RE.test(btn.getAttribute('aria-label') || ''))
    ) {
      return true;
    }
    const alt = (img.getAttribute('alt') || '').trim();
    const parentAria =
      (img.getAttribute('aria-label') || '').trim() ||
      (img.parentElement &&
        img.parentElement !== row &&
        (img.parentElement.getAttribute('aria-label') || '').trim()) ||
      '';
    if (SEEN_BY_HOOK_RE.test(alt) || SEEN_BY_HOOK_RE.test(parentAria)) {
      return true;
    }
    const isExplicitPhotoBubble =
      img.closest(
        '[data-message-bubble], a[href*="/photo"], [aria-label*="Mở ảnh"], [aria-label*="Open photo" i]'
      ) !== null;
    if (!isExplicitPhotoBubble && !img.hasAttribute('data-sticker')) {
      const w = Number(img.getAttribute('width') || 0);
      const h = Number(img.getAttribute('height') || 0);
      const rect =
        typeof img.getBoundingClientRect === 'function'
          ? img.getBoundingClientRect()
          : { width: 0, height: 0 };
      const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(img) : null;
      const cssW = cs ? parseFloat(cs.width || '0') : 0;
      const cssH = cs ? parseFloat(cs.height || '0') : 0;
      const normSender = String(senderName || '').trim().toLowerCase();
      const normAlt = alt.toLowerCase();
      const matchesSenderAlt =
        Boolean(normAlt) &&
        Boolean(normSender) &&
        normSender !== 'unknown' &&
        (normAlt === normSender ||
          (normSender.length >= 2 && normAlt.split(/\s+/).includes(normSender)));

      if (
        matchesSenderAlt ||
        (w > 0 && w <= 44 && h > 0 && h <= 44) ||
        (cssW > 0 && cssW <= 44 && cssH > 0 && cssH <= 44) ||
        (rect.width > 0 && rect.width <= 44 && rect.height > 0 && rect.height <= 44)
      ) {
        return true;
      }
    }
    return false;
  };

  const rasterizeSvgToPngDataUrl = async (svg: SVGSVGElement): Promise<string | null> => {
    try {
      const clone = svg.cloneNode(true) as SVGSVGElement;
      const origNodes = [svg, ...Array.from(svg.querySelectorAll('*'))];
      const cloneNodes = [clone, ...Array.from(clone.querySelectorAll('*'))];
      for (let i = 0; i < origNodes.length; i++) {
        const orig = origNodes[i];
        const copy = cloneNodes[i] as HTMLElement | SVGElement;
        if (!orig || !copy || typeof window.getComputedStyle !== 'function') continue;
        const cs = window.getComputedStyle(orig);
        const rawFill = orig.getAttribute('fill');
        if (cs.fill && cs.fill !== 'none') {
          if (
            rawFill &&
            rawFill.includes('var(') &&
            (cs.fill === 'rgba(0, 0, 0, 0)' || cs.fill === 'transparent')
          ) {
            copy.setAttribute('fill', '#0084ff');
          } else {
            copy.setAttribute('fill', cs.fill);
          }
        }
        if (cs.stroke && cs.stroke !== 'none') {
          copy.setAttribute('stroke', cs.stroke);
        }
        if (cs.color && copy.style) {
          copy.style.color = cs.color;
        }
      }

      const size = 128;
      if (!clone.getAttribute('viewBox')) {
        const w = Number(svg.getAttribute('width') || 0) || 36;
        const h = Number(svg.getAttribute('height') || 0) || 36;
        clone.setAttribute('viewBox', `0 0 ${w} ${h}`);
      }
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.setAttribute('width', String(size));
      clone.setAttribute('height', String(size));

      const xml = new XMLSerializer().serializeToString(clone);
      const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;

      return await new Promise<string | null>((resolve) => {
        const img = new Image();
        img.onload = () => {
          try {
            const canvas = document.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const ctx2d = canvas.getContext('2d');
            if (!ctx2d) {
              resolve(null);
              return;
            }
            ctx2d.drawImage(img, 0, 0, size, size);
            resolve(canvas.toDataURL('image/png'));
          } catch {
            resolve(null);
          }
        };
        img.onerror = () => resolve(null);
        img.src = svgDataUrl;
      });
    } catch {
      return null;
    }
  };

  const inspectRowMediaSrc = async (
    localMsgId: string,
    mediaType: MediaType,
    mediaIndex: number,
    senderName?: string
  ): Promise<string | null> => {
    const row = findRow(localMsgId);
    if (!row) return null;
    if (mediaType === 'image' || mediaType === 'sticker') {
      const imgs = Array.from(row.querySelectorAll('img')).filter((img) => {
        if (isNonContentImg(img, row, senderName)) return false;
        if (mediaType === 'sticker') {
          return hasStickerMarkerBeforeRow(img, row);
        }
        return true;
      });
      const target = imgs[mediaIndex] || null;
      if (target) {
        return target.currentSrc || target.getAttribute('src') || null;
      }
      if (mediaType === 'sticker') {
        const svgs = Array.from(row.querySelectorAll('svg')).filter((svg) => {
          if (svg.closest('[data-avatar], [data-seen-avatar], [data-reactions]')) return false;
          const btn = svg.closest('button, [role="button"]');
          if (
            btn &&
            (btn.tagName.toUpperCase() === 'BUTTON' ||
              REACTION_HOOK_RE.test(btn.getAttribute('aria-label') || ''))
          ) {
            return false;
          }
          const inRoleImg = svg.closest('[role="img"]') !== null;
          if (!inRoleImg) {
            const w = Number(svg.getAttribute('width') || 0);
            const h = Number(svg.getAttribute('height') || 0);
            const rect =
              typeof svg.getBoundingClientRect === 'function'
                ? svg.getBoundingClientRect()
                : { width: 0, height: 0 };
            if (
              svg.getAttribute('aria-hidden') === 'true' ||
              (w > 0 && w <= 24 && h > 0 && h <= 24) ||
              (rect.width > 0 && rect.width <= 24 && rect.height > 0 && rect.height <= 24)
            ) {
              return false;
            }
          }
          return true;
        });
        const svgTarget = svgs[mediaIndex] || svgs[0] || null;
        if (svgTarget) {
          return await rasterizeSvgToPngDataUrl(svgTarget);
        }
      }
      return null;
    }
    if (mediaType === 'video') {
      const videos = Array.from(row.querySelectorAll('video'));
      videos.forEach(enforceMute);
      const target = videos[mediaIndex] || videos[0];
      if (!target) return null;
      const sourceEl = target.querySelector('source');
      return (
        target.currentSrc ||
        target.getAttribute('src') ||
        (sourceEl && sourceEl.getAttribute('src')) ||
        null
      );
    }
    if (mediaType === 'audio') {
      const audios = Array.from(row.querySelectorAll('audio'));
      audios.forEach(enforceMute);
      const target = audios[mediaIndex] || audios[0];
      if (!target) return null;
      const sourceEl = target.querySelector('source');
      return (
        target.currentSrc ||
        target.getAttribute('src') ||
        (sourceEl && sourceEl.getAttribute('src')) ||
        null
      );
    }
    return null;
  };

  const activateDeferredMedia = async (
    localMsgId: string,
    mediaType: MediaType,
    mediaIndex: number
  ): Promise<string | null> => {
    const row = findRow(localMsgId);
    if (!row) return null;
    const beforeKeys = new Set(registry.keys());
    const selector = mediaType === 'video' ? 'video' : 'audio';
    const mediaEls = Array.from(row.querySelectorAll(selector)) as HTMLMediaElement[];
    mediaEls.forEach(enforceMute);
    const targetMedia = mediaEls[mediaIndex] || mediaEls[0] || null;

    if (targetMedia) {
      try {
        const p = targetMedia.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {
        // Ignore playback errors
      }
    } else {
      const explicitSelector =
        mediaType === 'video'
          ? '[aria-label*="Phát video" i], [aria-label*="Play video" i], [data-media-type="video"]'
          : '[aria-label*="Phát tin nhắn thoại" i], [aria-label*="Play voice" i], [aria-label*="Tin nhắn thoại" i], [aria-label*="voice" i], [data-media-type="audio"]';
      let playBtn = row.querySelector(explicitSelector) as HTMLElement | null;
      if (playBtn && playBtn.tagName.toUpperCase() !== 'BUTTON' && playBtn.getAttribute('role') !== 'button') {
        const innerBtn = playBtn.querySelector('button, [role="button"]') as HTMLElement | null;
        if (innerBtn) {
          playBtn = innerBtn;
        }
      }
      if (!playBtn) {
        const btns = Array.from(row.querySelectorAll('button, [role="button"]')) as HTMLElement[];
        for (const candidateBtn of btns) {
          const aria = candidateBtn.getAttribute('aria-label') || '';
          if (REACTION_HOOK_RE.test(aria)) continue;
          const imgInside = candidateBtn.querySelector('img') as HTMLImageElement | null;
          if (imgInside && isNonContentImg(imgInside, row)) continue;
          playBtn = candidateBtn;
          break;
        }
      }
      if (playBtn && typeof playBtn.click === 'function') {
        try {
          playBtn.click();
        } catch {
          // Ignore click errors
        }
      }
    }

    const deadline = Date.now() + 2500;
    let discovered: string | null = null;
    while (Date.now() < deadline) {
      const fromDom = await inspectRowMediaSrc(localMsgId, mediaType, mediaIndex);
      if (fromDom) {
        discovered = fromDom;
        break;
      }
      for (const k of registry.keys()) {
        if (!beforeKeys.has(k)) {
          discovered = k;
          break;
        }
      }
      if (discovered) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    Array.from(row.querySelectorAll('audio, video')).forEach((el) => {
      const mediaEl = el as HTMLMediaElement;
      enforceMute(mediaEl);
      try {
        mediaEl.pause();
      } catch {
        // Ignore pause errors
      }
    });
    return discovered;
  };

  const SIZE_RE = /\b\d+(?:[.,]\d+)?\s*(?:B|KB|MB|GB|TB)\b/i;

  const resolveInnerClickable = (container: Element | null): Element | null => {
    if (!container) return null;
    const tag = container.tagName ? container.tagName.toUpperCase() : '';
    if (tag === 'A' || tag === 'BUTTON') return container;
    const inner = container.querySelector('a[download], a[href], button, [role="button"], [role="link"]');
    return inner || container;
  };

  const isProfileLink = (
    el: Element,
    candidateSrc: string | null,
    resolvedCandidateSrc: string
  ): boolean => {
    if (!el || !el.tagName || el.tagName.toUpperCase() !== 'A') return false;
    const anchor = el as HTMLAnchorElement;
    if (anchor.hasAttribute('download')) return false;
    if (anchor.closest('[data-file], [data-attachment], [data-media-type="file"]')) return false;
    const rawHref = (anchor.getAttribute('href') || '').trim();
    if (candidateSrc && (rawHref === candidateSrc || anchor.href === resolvedCandidateSrc)) {
      return false;
    }
    if (SIZE_RE.test(anchor.textContent || '')) return false;
    return /facebook\.com\/|messenger\.com\/|\/messages\/|\/profile\.php|^\/[a-z0-9._-]+$/i.test(
      rawHref
    );
  };

  const isSafeFileTargetUrl = (rawHref: string | null): boolean => {
    if (!rawHref) return true;
    const trimmed = String(rawHref).trim();
    if (!trimmed) return true;
    if (/^javascript:/i.test(trimmed)) return false;
    if (/^https?:\/\/l\.(?:messenger|facebook)\.com\/l\.php/i.test(trimmed)) return false;
    if (/^(?:blob:|data:|\/|\?|\.)/i.test(trimmed)) return true;
    try {
      const parsed = new URL(trimmed, window.location.href);
      if (parsed.origin === window.location.origin) return true;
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
  };

  const tagFileDownloadTarget = (
    localMsgId: string,
    fileIndex: number,
    candidateSrc: string | null,
    altOrName: string,
    displayedSizeText: string | null,
    token: string
  ): boolean => {
    if (candidateSrc && !isSafeFileTargetUrl(candidateSrc)) return false;
    const row = findRow(localMsgId);
    if (!row) return false;
    const resolvedCandidateSrc = candidateSrc ? resolveUrl(candidateSrc) : '';

    if (candidateSrc) {
      const anchors = Array.from(row.querySelectorAll('a[href]')) as HTMLAnchorElement[];
      for (const a of anchors) {
        const rawHref = (a.getAttribute('href') || '').trim();
        if (!isSafeFileTargetUrl(rawHref)) continue;
        if (rawHref === candidateSrc || a.href === resolvedCandidateSrc) {
          a.setAttribute('data-au-dl-target', token);
          return true;
        }
      }
    }

    const rawCards = Array.from(
      row.querySelectorAll(
        'a[download], [data-file], [data-attachment], [data-media-type="file"], a[href], button, [role="button"]'
      )
    ).filter((el) => {
      if (isProfileLink(el, candidateSrc, resolvedCandidateSrc)) return false;
      const href = el.getAttribute('href');
      if (href && !isSafeFileTargetUrl(href)) return false;
      return true;
    });

    const filtered = rawCards.filter((el) => {
      if (
        el.hasAttribute('download') ||
        el.hasAttribute('data-file') ||
        el.hasAttribute('data-attachment') ||
        el.getAttribute('data-media-type') === 'file'
      ) {
        return true;
      }
      const txt = (el.textContent || '').trim();
      if (displayedSizeText && txt.includes(displayedSizeText)) return true;
      if (altOrName && altOrName !== 'file' && txt.includes(altOrName)) return true;
      return SIZE_RE.test(txt);
    });

    const topCards = filtered.filter((c) => !filtered.some((other) => other !== c && other.contains(c)));
    const chosenCard = topCards[fileIndex] || topCards[0] || null;
    const clickable = resolveInnerClickable(chosenCard);
    if (!clickable) return false;
    clickable.setAttribute('data-au-dl-target', token);
    return true;
  };

  const clearFileDownloadTarget = (token: string): void => {
    if (!token || typeof document === 'undefined') return;
    document
      .querySelectorAll(`[data-au-dl-target="${escapeAttr(token)}"]`)
      .forEach((el) => el.removeAttribute('data-au-dl-target'));
  };

  const decodeWebpForResend = async (
    base64Webp: string,
    options?: {
      maxFrames?: number;
      maxAnimatedDim?: number;
      preferJpegForLargeStatic?: boolean;
    }
  ): Promise<BrowserDecodedWebpPayload | null> => {
    try {
      const bin = atob(base64Webp);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }

      const maxFrames = Math.max(2, Math.min(60, options?.maxFrames ?? 30));
      const maxAnimatedDim = Math.max(64, Math.min(480, options?.maxAnimatedDim ?? 240));
      const preferJpegForLargeStatic = Boolean(options?.preferJpegForLargeStatic);

      const ImageDecoderCtor = (
        window as unknown as {
          ImageDecoder?: new (init: { data: BufferSource; type: string }) => {
            tracks: {
              ready: Promise<void>;
              selectedTrack: { frameCount: number; animated: boolean } | null;
            };
            decode(opts?: { frameIndex?: number }): Promise<{
              image: {
                displayWidth?: number;
                displayHeight?: number;
                codedWidth: number;
                codedHeight: number;
                duration?: number | null;
                close(): void;
              };
            }>;
            close(): void;
          };
        }
      ).ImageDecoder;

      if (typeof ImageDecoderCtor === 'function') {
        const decoder = new ImageDecoderCtor({ data: bytes, type: 'image/webp' });
        try {
          await decoder.tracks.ready;
          const track = decoder.tracks.selectedTrack;
          const frameCount = track ? Math.max(1, track.frameCount) : 1;
          const animated = Boolean(track && track.animated && frameCount > 1);

          if (animated) {
            const firstDecoded = await decoder.decode({ frameIndex: 0 });
            const origW = firstDecoded.image.displayWidth || firstDecoded.image.codedWidth;
            const origH = firstDecoded.image.displayHeight || firstDecoded.image.codedHeight;
            const scale = Math.min(1, maxAnimatedDim / Math.max(origW, origH, 1));
            const targetW = Math.max(1, Math.round(origW * scale));
            const targetH = Math.max(1, Math.round(origH * scale));

            const canvas = document.createElement('canvas');
            canvas.width = targetW;
            canvas.height = targetH;
            const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
            if (!ctx2d) {
              firstDecoded.image.close();
              return null;
            }

            const stride = Math.max(1, Math.ceil(frameCount / maxFrames));
            const frames: Array<{ rgbaBase64: string; delayMs: number }> = [];

            for (let i = 0; i < frameCount; i += stride) {
              const decoded = i === 0 ? firstDecoded : await decoder.decode({ frameIndex: i });
              const rawUs = decoded.image.duration && decoded.image.duration > 0 ? decoded.image.duration : 80_000;
              const coveredFrames = Math.min(stride, frameCount - i);
              const delayMs = Math.max(20, Math.round((rawUs / 1000) * coveredFrames));

              ctx2d.clearRect(0, 0, targetW, targetH);
              ctx2d.drawImage(decoded.image as unknown as CanvasImageSource, 0, 0, targetW, targetH);
              decoded.image.close();

              const imgData = ctx2d.getImageData(0, 0, targetW, targetH);
              const rgbaBytes = new Uint8Array(
                imgData.data.buffer,
                imgData.data.byteOffset,
                imgData.data.byteLength
              );
              frames.push({ rgbaBase64: toBase64(rgbaBytes), delayMs });
            }

            return {
              kind: 'rgba-frames',
              width: targetW,
              height: targetH,
              frames
            };
          }

          // Static WebP (1 frame) -> PNG (or JPEG for large opaque photos)
          const decoded = await decoder.decode({ frameIndex: 0 });
          const w = decoded.image.displayWidth || decoded.image.codedWidth;
          const h = decoded.image.displayHeight || decoded.image.codedHeight;
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx2d = canvas.getContext('2d', { willReadFrequently: preferJpegForLargeStatic });
          if (!ctx2d) {
            decoded.image.close();
            return null;
          }
          ctx2d.drawImage(decoded.image as unknown as CanvasImageSource, 0, 0, w, h);
          decoded.image.close();

          let kind: 'png' | 'jpeg' = 'png';
          if (preferJpegForLargeStatic && Math.max(w, h) > 512) {
            let hasTransparency = false;
            const imgData = ctx2d.getImageData(0, 0, w, h).data;
            for (let p = 3; p < imgData.length; p += 64) {
              if (imgData[p] < 250) {
                hasTransparency = true;
                break;
              }
            }
            if (!hasTransparency) {
              kind = 'jpeg';
            }
          }

          const dataUrl =
            kind === 'jpeg' ? canvas.toDataURL('image/jpeg', 0.92) : canvas.toDataURL('image/png');
          const commaIdx = dataUrl.indexOf(',');
          if (commaIdx < 0) {
            return null;
          }
          return {
            kind,
            width: w,
            height: h,
            imageBase64: dataUrl.slice(commaIdx + 1)
          };
        } finally {
          try {
            decoder.close();
          } catch {
            // Ignore close errors
          }
        }
      }

      // Non-secure-context fallback: static decode via createImageBitmap
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/webp' }));
        try {
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx2d = canvas.getContext('2d');
          if (!ctx2d) return null;
          ctx2d.drawImage(bitmap, 0, 0);
          const dataUrl = canvas.toDataURL('image/png');
          const commaIdx = dataUrl.indexOf(',');
          if (commaIdx < 0) return null;
          return {
            kind: 'png',
            width: bitmap.width,
            height: bitmap.height,
            imageBase64: dataUrl.slice(commaIdx + 1)
          };
        } finally {
          bitmap.close();
        }
      }

      return null;
    } catch {
      return null;
    }
  };

  win.__auMediaHooks = {
    readMediaUrl,
    inspectRowMediaSrc,
    activateDeferredMedia,
    decodeWebpForResend,
    tagFileDownloadTarget,
    clearFileDownloadTarget,
    getRetainedCount: () => registry.size
  };
}
