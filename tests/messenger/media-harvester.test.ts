import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { TabActionLock } from '../../src/core/tab-action-lock.js';
import type { ObservedDomMessage } from '../../src/messenger/dom-probe.js';
import {
  MAX_ATTACHMENT_BYTES,
  MediaHarvester,
  parseDisplayedByteSize
} from '../../src/messenger/media-harvester.js';

// Deterministic minimal PNG header + payload bytes for testing
const SAMPLE_PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(248, 0x42)
]); // 256 bytes

const SAMPLE_STICKER_WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.alloc(116, 0x7a)
]); // 128 bytes

const SAMPLE_SMALL_FILE_BYTES = Buffer.alloc(1229, 0x61); // ~1.2 KB ('a' repeated)

describe('parseDisplayedByteSize', () => {
  it('defines MAX_ATTACHMENT_BYTES as exactly 25 MB (26,214,400 bytes)', () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(25 * 1024 * 1024);
    expect(MAX_ATTACHMENT_BYTES).toBe(26_214_400);
  });

  it('accurately parses B, KB (dot and comma decimals), MB, and GB labels', () => {
    expect(parseDisplayedByteSize('512 B')).toBe(512);
    expect(parseDisplayedByteSize('12.5 KB')).toBe(12_800);
    expect(parseDisplayedByteSize('12,5 KB')).toBe(12_800);
    expect(parseDisplayedByteSize('12.5 MB')).toBe(13_107_200);
    expect(parseDisplayedByteSize('24.9 MB')).toBe(Math.round(24.9 * 1024 * 1024));
    expect(parseDisplayedByteSize('24.9 MB')!).toBeLessThanOrEqual(MAX_ATTACHMENT_BYTES);
    expect(parseDisplayedByteSize('30 MB')).toBe(30 * 1024 * 1024);
    expect(parseDisplayedByteSize('30 MB')!).toBeGreaterThan(MAX_ATTACHMENT_BYTES);
    expect(parseDisplayedByteSize('1.2 GB')).toBe(Math.round(1.2 * 1024 * 1024 * 1024));
  });

  it('returns null for null, empty, or malformed size strings', () => {
    expect(parseDisplayedByteSize(null)).toBeNull();
    expect(parseDisplayedByteSize('')).toBeNull();
    expect(parseDisplayedByteSize('   ')).toBeNull();
    expect(parseDisplayedByteSize('invalid')).toBeNull();
    expect(parseDisplayedByteSize('12.5')).toBeNull();
    expect(parseDisplayedByteSize('MB')).toBeNull();
    expect(parseDisplayedByteSize('-5 MB')).toBeNull();
    expect(parseDisplayedByteSize('12.3.4 KB')).toBeNull();
    expect(parseDisplayedByteSize('99 XB')).toBeNull();
  });
});

describe('MediaHarvester (Playwright Chromium)', () => {
  let server: http.Server;
  let baseUrl: string;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let tmpCacheDir: string;
  let hugeDownloadHits = 0;
  let smallDownloadHits = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = req.url ?? '/';

      if (url === '/chat') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
          <html>
            <head><meta charset="utf-8"><title>Mock Messenger Chat</title></head>
            <body>
              <div role="main" id="chat-root"></div>
            </body>
          </html>`);
        return;
      }

      if (url === '/assets/http-photo.png') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': String(SAMPLE_PNG_BYTES.byteLength)
        });
        res.end(SAMPLE_PNG_BYTES);
        return;
      }

      if (url === '/files/huge.bin') {
        hugeDownloadHits++;
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="huge-archive.zip"',
          'Content-Length': String(31 * 1024 * 1024)
        });
        res.end(Buffer.alloc(1024));
        return;
      }

      if (url === '/assets/oversized-video.mp4') {
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': String(MAX_ATTACHMENT_BYTES + 1024 * 1024)
        });
        res.end(Buffer.alloc(512));
        return;
      }

      if (url === '/files/small.txt') {
        smallDownloadHits++;
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': 'attachment; filename="report-small.txt"',
          'Content-Length': String(SAMPLE_SMALL_FILE_BYTES.byteLength)
        });
        res.end(SAMPLE_SMALL_FILE_BYTES);
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;

    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    hugeDownloadHits = 0;
    smallDownloadHits = 0;
    tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'au-harvester-'));
    context = await browser.newContext({ acceptDownloads: true });
    page = await context.newPage();
  });

  afterEach(async () => {
    await context?.close();
    fs.rmSync(tmpCacheDir, { recursive: true, force: true });
  });

  it('captures inline <img> (both HTTP URL and E2EE blob: URL) inside [data-au-id="m1"] and saves to <mediaCacheDir>/<threadId>/m1/', async () => {
    const lock = new TabActionLock();
    const harvester = new MediaHarvester(tmpCacheDir, lock);
    await harvester.installPageHooks(page);
    await page.goto(`${baseUrl}/chat`);

    const blobBytes = Array.from(SAMPLE_STICKER_WEBP_BYTES);
    const { httpSrc, blobSrc } = await page.evaluate(
      ({ serverBase, rawBlobBytes }) => {
        const root = document.getElementById('chat-root')!;
        const row = document.createElement('div');
        row.setAttribute('role', 'row');
        row.setAttribute('data-au-id', 'm1');

        const httpImg = document.createElement('img');
        httpImg.src = `${serverBase}/assets/http-photo.png`;
        httpImg.alt = 'http-photo.png';
        row.appendChild(httpImg);

        const blob = new Blob([new Uint8Array(rawBlobBytes)], { type: 'image/webp' });
        const objectUrl = URL.createObjectURL(blob);
        const blobImg = document.createElement('img');
        blobImg.src = objectUrl;
        blobImg.alt = 'decrypted-sticker';
        row.appendChild(blobImg);

        root.appendChild(row);
        // Simulate Messenger E2EE revoking object URL right after assigning it
        URL.revokeObjectURL(objectUrl);

        return { httpSrc: httpImg.src, blobSrc: objectUrl };
      },
      { serverBase: baseUrl, rawBlobBytes: blobBytes }
    );

    const msg: ObservedDomMessage = {
      localMsgId: 'm1',
      senderName: 'Nguyễn Văn A',
      senderKey: 'user.a',
      isSelf: false,
      textContent: '',
      media: [
        {
          mediaType: 'image',
          src: httpSrc,
          altOrName: 'http-photo.png',
          displayedSizeText: null
        },
        {
          mediaType: 'sticker',
          src: blobSrc,
          altOrName: 'decrypted-sticker',
          displayedSizeText: null
        }
      ]
    };

    const result = await harvester.harvestForMessage(page, 'thread-101', msg);

    expect(result.hasOversizedMedia).toBe(false);
    expect(result.attachments).toHaveLength(2);

    const expectedDir = path.join(tmpCacheDir, 'thread-101', 'm1');

    const [imgAtt, stickerAtt] = result.attachments;
    expect(imgAtt.localMsgId).toBe('m1');
    expect(imgAtt.mediaType).toBe('image');
    expect(imgAtt.fileSize).toBe(SAMPLE_PNG_BYTES.byteLength);
    expect(path.dirname(imgAtt.filePath)).toBe(expectedDir);
    expect(fs.readFileSync(imgAtt.filePath).equals(SAMPLE_PNG_BYTES)).toBe(true);

    expect(stickerAtt.localMsgId).toBe('m1');
    expect(stickerAtt.mediaType).toBe('sticker');
    expect(stickerAtt.fileSize).toBe(SAMPLE_STICKER_WEBP_BYTES.byteLength);
    expect(path.dirname(stickerAtt.filePath)).toBe(expectedDir);
    expect(fs.readFileSync(stickerAtt.filePath).equals(SAMPLE_STICKER_WEBP_BYTES)).toBe(true);
  });

  it('forces HTMLMediaElement playback muted (muted = true, volume = 0) and captures blob: audio/video <= MAX_ATTACHMENT_BYTES while flagging oversized blobs', async () => {
    const lock = new TabActionLock();
    const harvester = new MediaHarvester(tmpCacheDir, lock);
    await harvester.installPageHooks(page);
    await page.goto(`${baseUrl}/chat`);

    const audioPayload = Buffer.from('OggS-simulated-voice-clip-payload-bytes', 'utf-8');
    const videoPayload = Buffer.from('ftypisom-simulated-video-clip-bytes-12345', 'utf-8');

    const mediaState = await page.evaluate(
      ({ audioArr, videoArr, maxBytes }) => {
        const root = document.getElementById('chat-root')!;
        const row = document.createElement('div');
        row.setAttribute('role', 'row');
        row.setAttribute('data-au-id', 'm-av');

        const audioBlob = new Blob([new Uint8Array(audioArr)], { type: 'audio/ogg' });
        const audioUrl = URL.createObjectURL(audioBlob);
        const audioEl = document.createElement('audio');
        audioEl.src = audioUrl;
        audioEl.muted = false;
        audioEl.volume = 0.85;
        row.appendChild(audioEl);

        const videoBlob = new Blob([new Uint8Array(videoArr)], { type: 'video/mp4' });
        const videoUrl = URL.createObjectURL(videoBlob);
        const videoEl = document.createElement('video');
        videoEl.src = videoUrl;
        videoEl.muted = false;
        videoEl.volume = 1.0;
        row.appendChild(videoEl);

        // Oversized blob (> 25 MB)
        const bigBlob = new Blob([new Uint8Array(maxBytes + 4096)], { type: 'video/mp4' });
        const bigVideoUrl = URL.createObjectURL(bigBlob);
        const bigVideoEl = document.createElement('video');
        bigVideoEl.src = bigVideoUrl;
        row.appendChild(bigVideoEl);

        root.appendChild(row);

        // Trigger play() on both elements (ignore browser codec rejection; hook runs synchronously)
        try {
          const p1 = audioEl.play();
          if (p1 && typeof p1.catch === 'function') p1.catch(() => {});
        } catch {}
        try {
          const p2 = videoEl.play();
          if (p2 && typeof p2.catch === 'function') p2.catch(() => {});
        } catch {}

        return {
          audioUrl,
          videoUrl,
          bigVideoUrl,
          audioMuted: audioEl.muted,
          audioVolume: audioEl.volume,
          videoMuted: videoEl.muted,
          videoVolume: videoEl.volume
        };
      },
      {
        audioArr: Array.from(audioPayload),
        videoArr: Array.from(videoPayload),
        maxBytes: MAX_ATTACHMENT_BYTES
      }
    );

    expect(mediaState.audioMuted).toBe(true);
    expect(mediaState.audioVolume).toBe(0);
    expect(mediaState.videoMuted).toBe(true);
    expect(mediaState.videoVolume).toBe(0);

    const msg: ObservedDomMessage = {
      localMsgId: 'm-av',
      senderName: 'Trần Bình',
      senderKey: 'user.b',
      isSelf: false,
      textContent: '',
      media: [
        {
          mediaType: 'audio',
          src: mediaState.audioUrl,
          altOrName: 'voice-message',
          displayedSizeText: null
        },
        {
          mediaType: 'video',
          src: mediaState.videoUrl,
          altOrName: 'clip.mp4',
          displayedSizeText: null
        },
        {
          mediaType: 'video',
          src: mediaState.bigVideoUrl,
          altOrName: 'oversized.mp4',
          displayedSizeText: null
        }
      ]
    };

    const result = await harvester.harvestForMessage(page, 'thread-av', msg);

    expect(result.hasOversizedMedia).toBe(true);
    expect(result.attachments).toHaveLength(2);

    const expectedDir = path.join(tmpCacheDir, 'thread-av', 'm-av');
    const [savedAudio, savedVideo] = result.attachments;

    expect(savedAudio.mediaType).toBe('audio');
    expect(savedAudio.fileSize).toBe(audioPayload.byteLength);
    expect(path.dirname(savedAudio.filePath)).toBe(expectedDir);
    expect(fs.readFileSync(savedAudio.filePath).equals(audioPayload)).toBe(true);

    expect(savedVideo.mediaType).toBe('video');
    expect(savedVideo.fileSize).toBe(videoPayload.byteLength);
    expect(path.dirname(savedVideo.filePath)).toBe(expectedDir);
    expect(fs.readFileSync(savedVideo.filePath).equals(videoPayload)).toBe(true);
  });

  it('sets hasOversizedMedia: true without clicking download for >25MB file, and downloads <=25MB file under actionLock.runExclusive', async () => {
    const lock = new TabActionLock();
    const runExclusiveSpy = vi.spyOn(lock, 'runExclusive');
    const harvester = new MediaHarvester(tmpCacheDir, lock);
    await harvester.installPageHooks(page);
    await page.goto(`${baseUrl}/chat`);

    await page.evaluate((serverBase) => {
      (window as unknown as { __hugeClicks: number; __smallClicks: number }).__hugeClicks = 0;
      (window as unknown as { __hugeClicks: number; __smallClicks: number }).__smallClicks = 0;

      const root = document.getElementById('chat-root')!;

      // Row 1: Oversized file (30.2 MB)
      const hugeRow = document.createElement('div');
      hugeRow.setAttribute('role', 'row');
      hugeRow.setAttribute('data-au-id', 'm-huge');
      hugeRow.innerHTML = `
        <a id="huge-link" href="${serverBase}/files/huge.bin" download="huge-archive.zip">
          <span>huge-archive.zip</span>
          <span>30.2 MB</span>
        </a>
      `;
      hugeRow.querySelector('#huge-link')!.addEventListener('click', (e) => {
        (window as unknown as { __hugeClicks: number }).__hugeClicks++;
        e.preventDefault();
      });
      root.appendChild(hugeRow);

      // Row 2: Valid <=25MB file (1.2 KB)
      const smallRow = document.createElement('div');
      smallRow.setAttribute('role', 'row');
      smallRow.setAttribute('data-au-id', 'm-small');
      smallRow.innerHTML = `
        <a href="https://www.facebook.com/sender.profile">Sender Profile</a>
        <div data-attachment="true">
          <a id="small-link" href="${serverBase}/files/small.txt" download="report-small.txt">
            <span>report-small.txt</span>
            <span>1.2 KB</span>
          </a>
        </div>
      `;
      smallRow.querySelector('#small-link')!.addEventListener('click', () => {
        (window as unknown as { __smallClicks: number }).__smallClicks++;
      });
      root.appendChild(smallRow);
    }, baseUrl);

    // 1. Oversized file must NOT click download or call server
    const hugeMsg: ObservedDomMessage = {
      localMsgId: 'm-huge',
      senderName: 'Lê C',
      senderKey: 'user.c',
      isSelf: false,
      textContent: '',
      media: [
        {
          mediaType: 'file',
          src: `${baseUrl}/files/huge.bin`,
          altOrName: 'huge-archive.zip',
          displayedSizeText: '30.2 MB'
        }
      ]
    };

    const hugeResult = await harvester.harvestForMessage(page, 'thread-files', hugeMsg);
    expect(hugeResult.hasOversizedMedia).toBe(true);
    expect(hugeResult.attachments).toEqual([]);
    expect(hugeDownloadHits).toBe(0);
    const hugeDomClicks = await page.evaluate(
      () => (window as unknown as { __hugeClicks: number }).__hugeClicks
    );
    expect(hugeDomClicks).toBe(0);

    // 2. <= 25 MB file MUST acquire actionLock.runExclusive(threadId, ...) and download via waitForEvent('download')
    runExclusiveSpy.mockClear();
    const orderEvents: string[] = [];
    let releaseExistingLock!: () => void;
    const heldLockPromise = lock.runExclusive('thread-files', async () => {
      orderEvents.push('holder-start');
      await new Promise<void>((resolve) => {
        releaseExistingLock = resolve;
      });
      orderEvents.push('holder-end');
    });

    const smallMsg: ObservedDomMessage = {
      localMsgId: 'm-small',
      senderName: 'Lê C',
      senderKey: 'user.c',
      isSelf: false,
      textContent: '',
      media: [
        {
          mediaType: 'file',
          src: `${baseUrl}/files/small.txt`,
          altOrName: 'report-small.txt',
          displayedSizeText: '1.2 KB'
        }
      ]
    };

    const smallHarvestPromise = harvester
      .harvestForMessage(page, 'thread-files', smallMsg)
      .then((res) => {
        orderEvents.push('harvest-done');
        return res;
      });

    // Give microtasks/event loop 40ms: download must still be waiting behind held lock!
    await new Promise((r) => setTimeout(r, 40));
    expect(smallDownloadHits).toBe(0);

    releaseExistingLock();
    await heldLockPromise;
    const smallResult = await smallHarvestPromise;

    expect(runExclusiveSpy).toHaveBeenCalledWith('thread-files', expect.any(Function));
    expect(orderEvents).toEqual(['holder-start', 'holder-end', 'harvest-done']);
    expect(smallDownloadHits).toBe(1);
    expect(smallResult.hasOversizedMedia).toBe(false);
    expect(smallResult.attachments).toHaveLength(1);

    const [fileAtt] = smallResult.attachments;
    expect(fileAtt.localMsgId).toBe('m-small');
    expect(fileAtt.mediaType).toBe('file');
    expect(fileAtt.fileSize).toBe(SAMPLE_SMALL_FILE_BYTES.byteLength);
    expect(fileAtt.originalName).toBe('report-small.txt');
    expect(path.dirname(fileAtt.filePath)).toBe(path.join(tmpCacheDir, 'thread-files', 'm-small'));
    expect(fs.readFileSync(fileAtt.filePath).equals(SAMPLE_SMALL_FILE_BYTES)).toBe(true);
  });

  it('captures deferred voice audio whose blob: src is created on muted play() and aborts inline HTTP media exceeding 25MB', async () => {
    const lock = new TabActionLock();
    const harvester = new MediaHarvester(tmpCacheDir, lock);
    await harvester.installPageHooks(page);
    await page.goto(`${baseUrl}/chat`);

    const deferredVoiceBytes = Buffer.from('OggS-deferred-e2ee-voice-note-bytes', 'utf-8');

    await page.evaluate((voiceArr) => {
      const root = document.getElementById('chat-root')!;
      const row = document.createElement('div');
      row.setAttribute('role', 'row');
      row.setAttribute('data-au-id', 'm-deferred');

      const playBtn = document.createElement('div');
      playBtn.setAttribute('role', 'button');
      playBtn.setAttribute('aria-label', 'Tin nhắn thoại');
      playBtn.addEventListener('click', () => {
        const blob = new Blob([new Uint8Array(voiceArr)], { type: 'audio/ogg' });
        const url = URL.createObjectURL(blob);
        const audio = document.createElement('audio');
        audio.src = url;
        audio.muted = false;
        audio.volume = 1;
        row.appendChild(audio);
        const p = audio.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      });
      row.appendChild(playBtn);
      root.appendChild(row);
    }, Array.from(deferredVoiceBytes));

    const msg: ObservedDomMessage = {
      localMsgId: 'm-deferred',
      senderName: 'Phạm D',
      senderKey: 'user.d',
      isSelf: false,
      textContent: '',
      media: [
        {
          mediaType: 'audio',
          src: null,
          altOrName: 'voice-note',
          displayedSizeText: null
        },
        {
          mediaType: 'video',
          src: `${baseUrl}/assets/oversized-video.mp4`,
          altOrName: 'oversized-video.mp4',
          displayedSizeText: null
        }
      ]
    };

    const result = await harvester.harvestForMessage(page, 'thread-def', msg);
    expect(result.hasOversizedMedia).toBe(true);
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0].mediaType).toBe('audio');
    expect(result.attachments[0].fileSize).toBe(deferredVoiceBytes.byteLength);
    expect(fs.readFileSync(result.attachments[0].filePath).equals(deferredVoiceBytes)).toBe(true);

    const audioCheck = await page.evaluate(() => {
      const a = document.querySelector('[data-au-id="m-deferred"] audio') as HTMLAudioElement | null;
      return a ? { muted: a.muted, volume: a.volume, paused: a.paused } : null;
    });
    expect(audioCheck).toEqual({ muted: true, volume: 0, paused: true });
  });

  it('refuses to click external/link-shim file candidates and releases blob memory after readMediaUrl', async () => {
    const harvester = new MediaHarvester(tmpCacheDir, new TabActionLock());
    await harvester.installPageHooks(page);
    await page.goto(`${baseUrl}/chat`);

    const blobUrl = await page.evaluate(() => {
      const root = document.getElementById('chat-root')!;
      root.innerHTML = `
        <div role="row" data-au-id="m-sec">
          <a href="https://l.messenger.com/l.php?u=https%3A%2F%2Fevil.example%2Ffile.zip">
            <span>file.zip</span><span>1.2 KB</span>
          </a>
        </div>
      `;
      const b = new Blob([new Uint8Array(4096)], { type: 'image/png' });
      const u = URL.createObjectURL(b);
      const img = document.createElement('img');
      img.src = u;
      root.querySelector('[data-au-id="m-sec"]')!.appendChild(img);
      return u;
    });

    const res = await harvester.harvestForMessage(page, 'thread-sec', {
      localMsgId: 'm-sec',
      senderName: 'Test',
      senderKey: null,
      isSelf: false,
      textContent: '',
      media: [
        {
          mediaType: 'file',
          src: 'https://l.messenger.com/l.php?u=https%3A%2F%2Fevil.example%2Ffile.zip',
          altOrName: 'file.zip',
          displayedSizeText: '1.2 KB'
        },
        {
          mediaType: 'image',
          src: blobUrl,
          altOrName: 'pic.png',
          displayedSizeText: null
        }
      ]
    });

    // External link-shim was NOT clicked/downloaded; only the image blob was saved
    expect(res.attachments).toHaveLength(1);
    expect(res.attachments[0].mediaType).toBe('image');

    // Blob buffer in registry was released after saving to disk
    const retainedCount = await page.evaluate(() => {
      const hooks = (window as unknown as { __auMediaHooks?: { getRetainedCount?: () => number } }).__auMediaHooks;
      return hooks?.getRetainedCount ? hooks.getRetainedCount() : -1;
    });
    expect(retainedCount).toBe(0);
  });

  it('rasterizes inline <svg> Like icon sticker to PNG and NEVER downloads the 28x28 sender avatar when candidate.src is null', async () => {
    const harvester = new MediaHarvester(tmpCacheDir, new TabActionLock());
    await harvester.installPageHooks(page);
    await page.goto(`${baseUrl}/chat`);

    await page.evaluate((serverBase) => {
      const root = document.getElementById('chat-root')!;
      root.innerHTML = `
        <div role="row" data-au-id="m-like-svg" style="--chat-composer-button-color: rgb(0, 132, 255);">
          <div role="button">
            <img src="${serverBase}/assets/http-photo.png" alt="Nguyễn Hoàng Hiệp" style="width: 28px; height: 28px;" />
          </div>
          <div role="img" aria-label="Like, thumbs up">
            <svg viewBox="0 0 16 16" width="36" height="36">
              <path d="M3 6h10v8H3z" fill="var(--chat-composer-button-color)"></path>
            </svg>
          </div>
        </div>
      `;
    }, baseUrl);

    const res = await harvester.harvestForMessage(page, 'thread-like', {
      localMsgId: 'm-like-svg',
      senderName: 'Hiệp',
      senderKey: '100030652008713',
      isSelf: false,
      textContent: '',
      media: [
        {
          mediaType: 'sticker',
          src: null,
          altOrName: 'Like, thumbs up',
          displayedSizeText: null
        }
      ]
    });

    expect(res.hasOversizedMedia).toBe(false);
    expect(res.attachments).toHaveLength(1);
    const att = res.attachments[0];
    expect(att.mediaType).toBe('sticker');
    expect(att.originalName.endsWith('.png')).toBe(true);

    const savedBytes = fs.readFileSync(att.filePath);
    // Must be a real rasterized PNG (PNG magic signature) and NOT the 256-byte SAMPLE_PNG_BYTES avatar!
    expect(savedBytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(savedBytes.equals(SAMPLE_PNG_BYTES)).toBe(false);
  });

  it('downloads http(s) media directly in Node via page.request.get without invoking in-page base64 readMediaUrl', async () => {
    const harvester = new MediaHarvester(tmpCacheDir, new TabActionLock());
    await harvester.installPageHooks(page);
    await page.goto(`${baseUrl}/chat`);

    await page.evaluate(() => {
      const w = window as unknown as {
        __readMediaUrlCalls: number;
        __auMediaHooks: { readMediaUrl: (...args: unknown[]) => unknown };
      };
      w.__readMediaUrlCalls = 0;
      const orig = w.__auMediaHooks.readMediaUrl;
      w.__auMediaHooks.readMediaUrl = (...args: unknown[]) => {
        w.__readMediaUrlCalls++;
        return orig(...args);
      };
    });

    const res = await harvester.harvestForMessage(page, 'thread-direct-http', {
      localMsgId: 'm-http-direct',
      senderName: 'An',
      senderKey: '10001',
      isSelf: false,
      textContent: '',
      media: [
        {
          mediaType: 'image',
          src: `${baseUrl}/assets/http-photo.png`,
          altOrName: 'http-photo.png',
          displayedSizeText: null
        },
        {
          mediaType: 'video',
          src: `${baseUrl}/assets/oversized-video.mp4`,
          altOrName: 'big.mp4',
          displayedSizeText: null
        }
      ]
    });

    const inPageCalls = await page.evaluate(
      () => (window as unknown as { __readMediaUrlCalls: number }).__readMediaUrlCalls
    );
    expect(inPageCalls).toBe(0);
    expect(res.hasOversizedMedia).toBe(true);
    expect(res.attachments).toHaveLength(1);
    expect(fs.readFileSync(res.attachments[0].filePath).equals(SAMPLE_PNG_BYTES)).toBe(true);
  });

  it('pre-transcodes real static .webp to .png and real animated .webp stickers to looping .gif (GIF89a) at harvest time', async () => {
    const harvester = new MediaHarvester(tmpCacheDir, new TabActionLock());
    await harvester.installPageHooks(page);
    await page.goto(`${baseUrl}/chat`);

    // Generate genuine VP8/VP8L static WebP frames in Chromium and assemble a real spec-compliant animated WebP (VP8X+ANIM+2xANMF)
    const { staticUrl, animatedUrl } = await page.evaluate(() => {
      const makeFrameWebp = (fill: string): Uint8Array => {
        const c = document.createElement('canvas');
        c.width = 16;
        c.height = 16;
        const ctx = c.getContext('2d')!;
        ctx.clearRect(0, 0, 16, 16);
        ctx.fillStyle = fill;
        ctx.fillRect(3, 3, 10, 10);
        const dataUrl = c.toDataURL('image/webp');
        const b64 = dataUrl.split(',')[1];
        const bin = atob(b64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      };

      const writeU24 = (arr: Uint8Array, off: number, val: number) => {
        arr[off] = val & 0xff;
        arr[off + 1] = (val >> 8) & 0xff;
        arr[off + 2] = (val >> 16) & 0xff;
      };
      const writeU32 = (arr: Uint8Array, off: number, val: number) => {
        arr[off] = val & 0xff;
        arr[off + 1] = (val >> 8) & 0xff;
        arr[off + 2] = (val >> 16) & 0xff;
        arr[off + 3] = (val >>> 24) & 0xff;
      };
      const ascii = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
      const concat = (parts: Uint8Array[]) => {
        const total = parts.reduce((n, p) => n + p.length, 0);
        const res = new Uint8Array(total);
        let pos = 0;
        for (const p of parts) {
          res.set(p, pos);
          pos += p.length;
        }
        return res;
      };

      const f1 = makeFrameWebp('#ff3b30');
      const f2 = makeFrameWebp('#007aff');

      const extractBitstreamChunks = (singleWebp: Uint8Array): Uint8Array => {
        // Walk RIFF sub-chunks after RIFF(4)+size(4)+WEBP(4) and keep ONLY frame-legal chunks (ALPH, VP8 , VP8L)
        const kept: Uint8Array[] = [];
        let offset = 12;
        while (offset + 8 <= singleWebp.length) {
          const tag = String.fromCharCode(
            singleWebp[offset],
            singleWebp[offset + 1],
            singleWebp[offset + 2],
            singleWebp[offset + 3]
          );
          const len =
            (singleWebp[offset + 4] |
              (singleWebp[offset + 5] << 8) |
              (singleWebp[offset + 6] << 16) |
              (singleWebp[offset + 7] << 24)) >>>
            0;
          const total = 8 + len + (len % 2);
          if (tag === 'ALPH' || tag === 'VP8 ' || tag === 'VP8L') {
            kept.push(singleWebp.subarray(offset, Math.min(singleWebp.length, offset + total)));
          }
          offset += total;
        }
        return concat(kept);
      };

      const buildAnmf = (singleWebp: Uint8Array, durationMs: number): Uint8Array => {
        const payload = extractBitstreamChunks(singleWebp);
        const chunkDataLen = 16 + payload.length;
        const pad = chunkDataLen % 2 === 1 ? 1 : 0;
        const anmf = new Uint8Array(8 + chunkDataLen + pad);
        anmf.set(ascii('ANMF'), 0);
        writeU32(anmf, 4, chunkDataLen);
        writeU24(anmf, 8, 0); // x
        writeU24(anmf, 11, 0); // y
        writeU24(anmf, 14, 15); // width - 1
        writeU24(anmf, 17, 15); // height - 1
        writeU24(anmf, 20, durationMs);
        anmf[23] = 0x03; // dispose to bg + no blend
        anmf.set(payload, 24);
        return anmf;
      };

      const vp8x = new Uint8Array(18);
      vp8x.set(ascii('VP8X'), 0);
      writeU32(vp8x, 4, 10);
      writeU32(vp8x, 8, 0x12); // alpha (0x10) | animation (0x02)
      writeU24(vp8x, 12, 15); // width - 1
      writeU24(vp8x, 15, 15); // height - 1

      const anim = new Uint8Array(14);
      anim.set(ascii('ANIM'), 0);
      writeU32(anim, 4, 6);
      // bg color 0,0,0,0 + loop 0

      const body = concat([ascii('WEBP'), vp8x, anim, buildAnmf(f1, 90), buildAnmf(f2, 110)]);
      const header = new Uint8Array(8);
      header.set(ascii('RIFF'), 0);
      writeU32(header, 4, body.length);
      const animatedWebp = concat([header, body]);

      const staticBlobUrl = URL.createObjectURL(new Blob([f1], { type: 'image/webp' }));
      const animBlobUrl = URL.createObjectURL(new Blob([animatedWebp], { type: 'image/webp' }));
      return { staticUrl: staticBlobUrl, animatedUrl: animBlobUrl };
    });

    const res = await harvester.harvestForMessage(page, 'thread-webp', {
      localMsgId: 'm-webp-convert',
      senderName: 'Nguyễn Hoàng Hiệp',
      senderKey: '100030652008713',
      isSelf: false,
      textContent: '',
      media: [
        {
          mediaType: 'sticker',
          src: staticUrl,
          altOrName: 'static-sticker.webp',
          displayedSizeText: null
        },
        {
          mediaType: 'sticker',
          src: animatedUrl,
          altOrName: 'animated-sticker.webp',
          displayedSizeText: null
        }
      ]
    });

    expect(res.hasOversizedMedia).toBe(false);
    expect(res.attachments).toHaveLength(2);

    const [staticAtt, animAtt] = res.attachments;
    expect(staticAtt.originalName.endsWith('.png')).toBe(true);
    expect(path.extname(staticAtt.filePath)).toBe('.png');
    const staticBytes = fs.readFileSync(staticAtt.filePath);
    expect(staticBytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      true
    );

    expect(animAtt.originalName.endsWith('.gif')).toBe(true);
    expect(path.extname(animAtt.filePath)).toBe('.gif');
    const animBytes = fs.readFileSync(animAtt.filePath);
    expect(animBytes.subarray(0, 6).toString('ascii')).toBe('GIF89a');
    expect(animBytes.includes(Buffer.from('NETSCAPE2.0', 'ascii'))).toBe(true);
  });

  it('activates deferred video widget by clicking "Phát video" button (skipping sender avatar button) while keeping video muted', async () => {
    const harvester = new MediaHarvester(tmpCacheDir, new TabActionLock());
    await harvester.installPageHooks(page);
    await page.goto(`${baseUrl}/chat`);

    const videoPayload = Buffer.from('ftypisom-deferred-video-bytes-99999', 'utf-8');

    await page.evaluate(
      ({ serverBase, vidArr }) => {
        const root = document.getElementById('chat-root')!;
        const row = document.createElement('div');
        row.setAttribute('role', 'row');
        row.setAttribute('data-au-id', 'm-def-vid');

        (window as unknown as { __avatarClicked: number }).__avatarClicked = 0;

        const avatarBtn = document.createElement('div');
        avatarBtn.setAttribute('role', 'button');
        avatarBtn.innerHTML = `<img src="${serverBase}/assets/http-photo.png" alt="Nguyễn Hoàng Hiệp" width="28" height="28" />`;
        avatarBtn.addEventListener('click', () => {
          (window as unknown as { __avatarClicked: number }).__avatarClicked++;
        });
        row.appendChild(avatarBtn);

        const playBtn = document.createElement('div');
        playBtn.setAttribute('role', 'button');
        playBtn.setAttribute('aria-label', 'Phát video');
        playBtn.addEventListener('click', () => {
          const blob = new Blob([new Uint8Array(vidArr)], { type: 'video/mp4' });
          const url = URL.createObjectURL(blob);
          const video = document.createElement('video');
          video.src = url;
          video.muted = false;
          video.volume = 1;
          row.appendChild(video);
          const p = video.play();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        });
        row.appendChild(playBtn);
        root.appendChild(row);
      },
      { serverBase: baseUrl, vidArr: Array.from(videoPayload) }
    );

    const res = await harvester.harvestForMessage(page, 'thread-def-vid', {
      localMsgId: 'm-def-vid',
      senderName: 'Nguyễn Hoàng Hiệp',
      senderKey: '100030652008713',
      isSelf: false,
      textContent: '',
      media: [
        {
          mediaType: 'video',
          src: null,
          altOrName: 'Phát video',
          displayedSizeText: null
        }
      ]
    });

    const avatarClicks = await page.evaluate(
      () => (window as unknown as { __avatarClicked: number }).__avatarClicked
    );
    expect(avatarClicks).toBe(0);
    expect(res.attachments).toHaveLength(1);
    expect(res.attachments[0].mediaType).toBe('video');
    expect(fs.readFileSync(res.attachments[0].filePath).equals(videoPayload)).toBe(true);
  });
});
