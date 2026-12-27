import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaDownloader } from '../../src/messenger/media-downloader.js';
import {
  buildBrowserProfileFromUserAgent,
  DEFAULT_BROWSER_PROFILE,
  type BrowserProfile,
  type FcaCookieEntry
} from '../../src/messenger/mqtt-types.js';
import { Ws3FcaTransport } from '../../src/messenger/ws3-transport.js';

const sampleCookies: FcaCookieEntry[] = [
  { key: 'c_user', value: '1000012345', domain: '.facebook.com', path: '/' },
  { key: 'xs', value: 'secret-xs', domain: '.facebook.com', path: '/' }
];

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('BrowserProfile fingerprint synchronization', () => {
  it('derives matching sec-ch-ua brands and full version list from a Chrome user-agent', () => {
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.7103.49 Safari/537.36';
    const profile = buildBrowserProfileFromUserAgent(ua, { capturedAt: 12345 });

    expect(profile.userAgent).toBe(ua);
    expect(profile.secChUa).toContain('"Chromium";v="136"');
    expect(profile.secChUa).toContain('"Google Chrome";v="136"');
    expect(profile.secChUaFullVersionList).toContain('"Chromium";v="136.0.7103.49"');
    expect(profile.secChUaPlatform).toBe('"Windows"');
    expect(profile.capturedAt).toBe(12345);
  });

  it('uses Edge brand hints when user-agent identifies Edg/', () => {
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36 Edg/135.0.3179.54';
    const profile = buildBrowserProfileFromUserAgent(ua);

    expect(profile.secChUa).toContain('"Microsoft Edge";v="135"');
    expect(profile.secChUaFullVersionList).toContain('"Microsoft Edge";v="135.0.3179.54"');
  });

  it('passes explicit browserProfile.userAgent and fallback DEFAULT_BROWSER_PROFILE.userAgent in Ws3FcaTransport', async () => {
    const capturedOptions: Array<{ userAgent?: string }> = [];
    const transport = new Ws3FcaTransport({
      login: (_creds, options, cb) => {
        capturedOptions.push({ userAgent: options.userAgent });
        cb(null, {
          getCurrentUserId: () => '1000012345',
          getUserInfo: (_ids, ucb) => ucb(null, {}),
          getThreadList: (_l, _t, _tg, tcb) => tcb(null, []),
          sendMessage: async () => ({}),
          getAppState: () => sampleCookies,
          listenMqtt: () => () => {}
        });
      }
    });

    await transport.connect(sampleCookies);
    expect(capturedOptions[0]?.userAgent).toBe(DEFAULT_BROWSER_PROFILE.userAgent);

    const customProfile: BrowserProfile = buildBrowserProfileFromUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.1.2 Safari/537.36'
    );
    await transport.connect(sampleCookies, { browserProfile: customProfile });
    expect(capturedOptions[1]?.userAgent).toBe(customProfile.userAgent);
  });

  it('uses DEFAULT_BROWSER_PROFILE.userAgent by default and honors override userAgent in MediaDownloader', async () => {
    const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'au-ua-sync-'));
    tempDirs.push(mediaDir);

    const seenUserAgents: string[] = [];
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenUserAgents.push(headers['User-Agent'] ?? '');
      return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), {
        status: 200,
        headers: { 'content-type': 'image/png' }
      });
    }) as unknown as typeof fetch;

    const downloader = new MediaDownloader({ mediaCacheDir: mediaDir, fetchFn });
    const attachment = {
      type: 'photo' as const,
      id: 'p1',
      url: 'https://scontent.fbcdn.net/photo.png',
      filename: 'photo.png',
      fileSize: null
    };

    await downloader.downloadAttachments('t1', 'm1', [attachment], {
      cookieHeader: 'c_user=1; xs=abc'
    });
    expect(seenUserAgents[0]).toBe(DEFAULT_BROWSER_PROFILE.userAgent);

    const customUa =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.1.2 Safari/537.36';
    await downloader.downloadAttachments('t1', 'm2', [attachment], {
      cookieHeader: 'c_user=1; xs=abc',
      userAgent: customUa
    });
    expect(seenUserAgents[1]).toBe(customUa);
  });

  it('deduplicates appState preferring .facebook.com cookies before passing to ws3-fca loginFn', async () => {
    let seenAppState: FcaCookieEntry[] = [];
    const transport = new Ws3FcaTransport({
      login: (creds, _options, cb) => {
        seenAppState = creds.appState ?? [];
        cb(null, {
          getCurrentUserId: () => '1000012345',
          getUserInfo: (_ids, ucb) => ucb(null, {}),
          getThreadList: (_l, _t, _tg, tcb) => tcb(null, []),
          sendMessage: async () => ({}),
          getAppState: () => sampleCookies,
          listenMqtt: () => () => {}
        });
      }
    });

    await transport.connect([
      { key: 'c_user', value: '1000012345', domain: '.facebook.com', path: '/' },
      { key: 'xs', value: 'fb_real_xs', domain: '.facebook.com', path: '/' },
      { key: 'xs', value: 'messenger_stale_xs', domain: '.messenger.com', path: '/' }
    ]);

    const xsEntries = seenAppState.filter((c) => c.key === 'xs');
    expect(xsEntries).toHaveLength(1);
    expect(xsEntries[0]?.value).toBe('fb_real_xs');
  });
});
