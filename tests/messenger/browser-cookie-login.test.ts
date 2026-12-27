import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  extractFacebookSessionViaBrowser,
  isLoginOrCheckpointUrl,
  type BrowserLoginStage,
} from '../../src/messenger/browser-cookie-login.js';

interface FakeChild extends EventEmitter {
  pid: number;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
}

function createFakeChild(pid = 4242): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

interface CdpMessage {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

function startMockCdpServer(
  handler: (
    msg: CdpMessage,
    reply: (payload: Record<string, unknown>) => void,
    ws: WebSocket
  ) => void
): Promise<{
  port: number;
  wsPath: string;
  wss: WebSocketServer;
  receivedMethods: string[];
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const wsPath = '/devtools/browser/test-session-id';
    const receivedMethods: string[] = [];

    wss.on('error', reject);
    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as CdpMessage;
        receivedMethods.push(msg.method);
        const reply = (payload: Record<string, unknown>) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ id: msg.id, ...payload }));
          }
        };
        handler(msg, reply, ws);
      });
    });

    wss.on('listening', () => {
      const addr = wss.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP address'));
        return;
      }
      resolve({
        port: addr.port,
        wsPath,
        wss,
        receivedMethods,
        close: () =>
          new Promise<void>((done) => {
            for (const client of wss.clients) {
              client.terminate();
            }
            wss.close(() => done());
          }),
      });
    });
  });
}

describe('isLoginOrCheckpointUrl', () => {
  it('classifies login, checkpoint, 2FA, recover, and auth_platform URLs as true', () => {
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/login')).toBe(true);
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/login.php?next=https%3A%2F%2Fwww.facebook.com%2F')).toBe(true);
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/login/device-based/regular/login/')).toBe(true);
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/checkpoint/123')).toBe(true);
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/checkpoint/?next')).toBe(true);
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/two_step_verification/authentication/')).toBe(true);
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/recover/initiate/')).toBe(true);
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/auth_platform/afad/')).toBe(true);
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/?checkpoint_src=any')).toBe(true);
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/?login_attempt=1')).toBe(true);
  });

  it('classifies normal Facebook and Messenger URLs as false', () => {
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/')).toBe(false);
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/home.php')).toBe(false);
    expect(isLoginOrCheckpointUrl('https://www.facebook.com/messages/t/100001234567890')).toBe(false);
    expect(isLoginOrCheckpointUrl('https://www.messenger.com/')).toBe(false);
    expect(isLoginOrCheckpointUrl('https://www.messenger.com/t/9988776655')).toBe(false);
    expect(isLoginOrCheckpointUrl('https://m.facebook.com/')).toBe(false);
    expect(isLoginOrCheckpointUrl('not-a-valid-url')).toBe(false);
  });
});

describe('extractFacebookSessionViaBrowser', () => {
  const tempDirs: string[] = [];
  const servers: Array<{ close: () => Promise<void> }> = [];
  const originalEnvPath = process.env.BROWSER_EXECUTABLE_PATH;

  function makeTempProfileDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mau-cdp-test-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    if (originalEnvPath === undefined) {
      delete process.env.BROWSER_EXECUTABLE_PATH;
    } else {
      process.env.BROWSER_EXECUTABLE_PATH = originalEnvPath;
    }
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('throws a Vietnamese error mentioning BROWSER_EXECUTABLE_PATH when no browser executable is found', async () => {
    delete process.env.BROWSER_EXECUTABLE_PATH;
    const profileDir = makeTempProfileDir();

    await expect(
      extractFacebookSessionViaBrowser({
        profileDir,
        findBrowserFn: () => null,
      })
    ).rejects.toThrow(/BROWSER_EXECUTABLE_PATH/);
  });

  it('launches without --enable-automation, connects only to 127.0.0.1, waits past checkpoint/2FA, extracts cookies and BrowserProfile, and sends Browser.close', async () => {
    const profileDir = makeTempProfileDir();
    // Pre-create a stale DevToolsActivePort to confirm it is removed before spawning.
    fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), '9999\n/devtools/browser/stale\n', 'utf8');

    const child = createFakeChild(5151);
    const stages: BrowserLoginStage[] = [];
    let targetPollCount = 0;
    let connectedUrl = '';
    let browserCloseReceived = false;
    let sawStaleFileAtSpawn = false;
    let spawnedArgs: string[] = [];
    let spawnedCommand = '';
    const killProcessTreeFn = vi.fn();

    const server = await startMockCdpServer((msg, reply) => {
      if (msg.method === 'Target.getTargets') {
        targetPollCount += 1;
        const url =
          targetPollCount === 1
            ? 'https://www.facebook.com/checkpoint/123'
            : targetPollCount === 2
              ? 'https://www.facebook.com/two_step_verification/two_factor/'
              : 'https://www.facebook.com/';
        reply({
          result: {
            targetInfos: [
              { targetId: 'page-1', type: 'page', title: 'Facebook', url },
            ],
          },
        });
        return;
      }

      if (msg.method === 'Network.getCookies') {
        // Return valid-looking c_user + xs even during checkpoint to verify they are ignored.
        reply({
          result: {
            cookies: [
              {
                name: 'c_user',
                value: '1000123456789',
                domain: '.facebook.com',
                path: '/',
              },
              {
                name: 'xs',
                value: '42%3Asecret%3A2',
                domain: '.facebook.com',
                path: '/',
              },
              {
                name: 'datr',
                value: 'abc_datr',
                domain: '.facebook.com',
                path: '/',
              },
            ],
          },
        });
        return;
      }

      if (msg.method === 'Target.attachToTarget') {
        reply({ result: { sessionId: 'sess-1' } });
        return;
      }

      if (msg.method === 'Runtime.evaluate') {
        reply({
          result: {
            result: {
              type: 'object',
              value: {
                userAgent:
                  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.6943.53 Safari/537.36',
                hints: {
                  brands: [
                    { brand: 'Not(A:Brand', version: '99' },
                    { brand: 'Google Chrome', version: '133' },
                    { brand: 'Chromium', version: '133' },
                  ],
                  fullVersionList: [
                    { brand: 'Not(A:Brand', version: '99.0.0.0' },
                    { brand: 'Google Chrome', version: '133.0.6943.53' },
                    { brand: 'Chromium', version: '133.0.6943.53' },
                  ],
                  platform: 'Windows',
                  platformVersion: '15.0.0',
                },
              },
            },
          },
        });
        return;
      }

      if (msg.method === 'Browser.close') {
        browserCloseReceived = true;
        reply({ result: {} });
        setTimeout(() => child.emit('exit', 0, null), 10);
        return;
      }

      reply({ result: {} });
    });
    servers.push(server);

    const { WebSocket: RealWebSocket } = await import('ws');

    const spawnFn = vi.fn(((command: string, args: readonly string[]) => {
      spawnedCommand = command;
      spawnedArgs = [...args];
      sawStaleFileAtSpawn = fs.existsSync(path.join(profileDir, 'DevToolsActivePort'));
      setTimeout(() => {
        fs.writeFileSync(
          path.join(profileDir, 'DevToolsActivePort'),
          `${server.port}\n${server.wsPath}\n`,
          'utf8'
        );
      }, 25);
      return child;
    }) as unknown as typeof spawn);

    const result = await extractFacebookSessionViaBrowser({
      profileDir,
      executablePath: 'C:\\FakeBrowser\\chrome.exe',
      pollIntervalMs: 30,
      settleDelayMs: 20,
      devToolsPortTimeoutMs: 2000,
      timeoutMs: 5000,
      onProgress: (stage) => stages.push(stage),
      spawnFn,
      killProcessTreeFn,
      webSocketFactory: (url) => {
        connectedUrl = url;
        return new RealWebSocket(url);
      },
    });

    expect(spawnedCommand).toBe('C:\\FakeBrowser\\chrome.exe');
    expect(sawStaleFileAtSpawn).toBe(false);
    expect(spawnedArgs).toContain(`--user-data-dir=${profileDir}`);
    expect(spawnedArgs).toContain('--remote-debugging-port=0');
    expect(spawnedArgs).not.toContain('--enable-automation');
    expect(connectedUrl).toBe(`ws://127.0.0.1:${server.port}${server.wsPath}`);
    expect(targetPollCount).toBeGreaterThanOrEqual(3);
    expect(browserCloseReceived).toBe(true);
    expect(killProcessTreeFn).not.toHaveBeenCalled();

    expect(result.cUserId).toBe('1000123456789');
    expect(result.cookies.map((c) => c.key)).toEqual(['c_user', 'xs', 'datr']);
    expect(result.browserProfile.userAgent).toContain('Chrome/133.0.6943.53');
    expect(result.browserProfile.secChUa).toBe(
      '"Not(A:Brand";v="99", "Google Chrome";v="133", "Chromium";v="133"'
    );
    expect(result.browserProfile.secChUaFullVersionList).toBe(
      '"Not(A:Brand";v="99.0.0.0", "Google Chrome";v="133.0.6943.53", "Chromium";v="133.0.6943.53"'
    );
    expect(result.browserProfile.secChUaPlatform).toBe('"Windows"');
    expect(result.browserProfile.secChUaPlatformVersion).toBe('"15.0.0"');

    expect(stages).toContain('launching');
    expect(stages).toContain('waiting_login');
    expect(stages).toContain('extracting');
    expect(stages[stages.length - 1]).toBe('closing');
  });

  it('falls back to page-session Network.getCookies when browser-level call is unsupported', async () => {
    const profileDir = makeTempProfileDir();
    const child = createFakeChild(6161);
    let sawSessionCookieCall = false;

    const server = await startMockCdpServer((msg, reply) => {
      if (msg.method === 'Target.getTargets') {
        reply({
          result: {
            targetInfos: [
              { targetId: 'fb-tab', type: 'page', title: 'Facebook', url: 'https://www.messenger.com/' },
            ],
          },
        });
        return;
      }

      if (msg.method === 'Network.getCookies') {
        if (!msg.sessionId) {
          reply({ error: { code: -32601, message: "'Network.getCookies' wasn't found" } });
          return;
        }
        sawSessionCookieCall = true;
        reply({
          result: {
            cookies: [
              { name: 'c_user', value: '1000999888777', domain: '.facebook.com', path: '/' },
              { name: 'xs', value: 'xs_val_here', domain: '.facebook.com', path: '/' },
            ],
          },
        });
        return;
      }

      if (msg.method === 'Target.attachToTarget') {
        reply({ result: { sessionId: 'page-session-1' } });
        return;
      }

      if (msg.method === 'Runtime.evaluate') {
        reply({
          result: {
            result: {
              type: 'object',
              value: {
                userAgent:
                  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
                hints: {},
              },
            },
          },
        });
        return;
      }

      if (msg.method === 'Browser.close') {
        reply({ result: {} });
        setTimeout(() => child.emit('exit', 0, null), 10);
        return;
      }

      reply({ result: {} });
    });
    servers.push(server);

    const spawnFn = vi.fn((() => {
      fs.writeFileSync(
        path.join(profileDir, 'DevToolsActivePort'),
        `${server.port}\n${server.wsPath}\n`,
        'utf8'
      );
      return child;
    }) as unknown as typeof spawn);

    const result = await extractFacebookSessionViaBrowser({
      profileDir,
      executablePath: 'C:\\FakeBrowser\\msedge.exe',
      pollIntervalMs: 30,
      settleDelayMs: 20,
      timeoutMs: 5000,
      spawnFn,
    });

    expect(sawSessionCookieCall).toBe(true);
    expect(result.cUserId).toBe('1000999888777');
    expect(result.browserProfile.secChUa).toContain('Microsoft Edge');
  });

  it('cancels login on AbortSignal, sends Browser.close, and rejects with Vietnamese cancel message', async () => {
    const profileDir = makeTempProfileDir();
    const child = createFakeChild(7171);
    const controller = new AbortController();
    let browserCloseReceived = false;

    const server = await startMockCdpServer((msg, reply) => {
      if (msg.method === 'Target.getTargets') {
        reply({
          result: {
            targetInfos: [
              { targetId: 'page-1', type: 'page', title: 'Facebook', url: 'https://www.facebook.com/login' },
            ],
          },
        });
        return;
      }
      if (msg.method === 'Browser.close') {
        browserCloseReceived = true;
        reply({ result: {} });
        setTimeout(() => child.emit('exit', 0, null), 10);
        return;
      }
      reply({ result: {} });
    });
    servers.push(server);

    const spawnFn = vi.fn((() => {
      fs.writeFileSync(
        path.join(profileDir, 'DevToolsActivePort'),
        `${server.port}\n${server.wsPath}\n`,
        'utf8'
      );
      return child;
    }) as unknown as typeof spawn);

    setTimeout(() => controller.abort(), 80);

    await expect(
      extractFacebookSessionViaBrowser({
        profileDir,
        executablePath: 'C:\\FakeBrowser\\chrome.exe',
        pollIntervalMs: 30,
        settleDelayMs: 20,
        timeoutMs: 5000,
        signal: controller.signal,
        spawnFn,
      })
    ).rejects.toThrow('Đã huỷ đăng nhập bằng trình duyệt.');

    expect(browserCloseReceived).toBe(true);
  });

  it('rejects with Vietnamese closed message when browser exits early before login', async () => {
    const profileDir = makeTempProfileDir();
    const child = createFakeChild(8181);

    const spawnFn = vi.fn((() => {
      setTimeout(() => child.emit('exit', 1, null), 40);
      return child;
    }) as unknown as typeof spawn);

    await expect(
      extractFacebookSessionViaBrowser({
        profileDir,
        executablePath: 'C:\\FakeBrowser\\chrome.exe',
        pollIntervalMs: 30,
        settleDelayMs: 20,
        devToolsPortTimeoutMs: 2000,
        timeoutMs: 5000,
        spawnFn,
      })
    ).rejects.toThrow('Cửa sổ trình duyệt đã đóng trước khi hoàn tất đăng nhập Facebook.');
  });

  it('drops expired cookies and prefers .facebook.com over .messenger.com duplicates', async () => {
    const profileDir = makeTempProfileDir();
    const child = createFakeChild(9292);
    const pastSec = Math.floor(Date.now() / 1000) - 3600;
    const futureSec = Math.floor(Date.now() / 1000) + 86400;

    const server = await startMockCdpServer((msg, reply) => {
      if (msg.method === 'Target.getTargets') {
        reply({
          result: {
            targetInfos: [
              { targetId: 'fb-tab', type: 'page', title: 'Facebook', url: 'https://www.facebook.com/' },
            ],
          },
        });
        return;
      }

      if (msg.method === 'Network.getCookies') {
        reply({
          result: {
            cookies: [
              { name: 'c_user', value: '1000123456789', domain: '.facebook.com', path: '/', expires: futureSec },
              { name: 'xs', value: 'real_fb_xs', domain: '.facebook.com', path: '/', expires: futureSec },
              { name: 'xs', value: 'wrong_messenger_xs', domain: '.messenger.com', path: '/', expires: futureSec },
              { name: 'fr', value: 'expired_fr', domain: '.facebook.com', path: '/', expires: pastSec },
              { name: 'fr', value: 'fresh_fb_fr', domain: '.facebook.com', path: '/', expires: futureSec },
            ],
          },
        });
        return;
      }

      if (msg.method === 'Target.attachToTarget') {
        reply({ result: { sessionId: 'page-session-1' } });
        return;
      }

      if (msg.method === 'Runtime.evaluate') {
        reply({
          result: {
            result: {
              type: 'object',
              value: {
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
                hints: {},
              },
            },
          },
        });
        return;
      }

      if (msg.method === 'Browser.close') {
        reply({ result: {} });
        setTimeout(() => child.emit('exit', 0, null), 10);
        return;
      }

      reply({ result: {} });
    });
    servers.push(server);

    const spawnFn = vi.fn((() => {
      fs.writeFileSync(
        path.join(profileDir, 'DevToolsActivePort'),
        `${server.port}\n${server.wsPath}\n`,
        'utf8'
      );
      return child;
    }) as unknown as typeof spawn);

    const result = await extractFacebookSessionViaBrowser({
      profileDir,
      executablePath: 'C:\\FakeBrowser\\chrome.exe',
      pollIntervalMs: 30,
      settleDelayMs: 20,
      timeoutMs: 5000,
      spawnFn,
    });

    const xsEntries = result.cookies.filter((c) => c.key === 'xs');
    expect(xsEntries).toHaveLength(1);
    expect(xsEntries[0]?.value).toBe('real_fb_xs');
    expect(xsEntries[0]?.domain).toBe('.facebook.com');

    const frEntries = result.cookies.filter((c) => c.key === 'fr');
    expect(frEntries).toHaveLength(1);
    expect(frEntries[0]?.value).toBe('fresh_fb_fr');
  });

  it('clears browser cookies and navigates to facebook.com/login when freshLogin is true', async () => {
    const profileDir = makeTempProfileDir();
    const child = createFakeChild(9393);
    const methodsCalled: string[] = [];
    let navigatedUrl = '';
    let launchArgs: string[] = [];

    const server = await startMockCdpServer((msg, reply) => {
      methodsCalled.push(msg.method);
      if (msg.method === 'Network.clearBrowserCookies') {
        reply({ result: {} });
        return;
      }
      if (msg.method === 'Page.navigate') {
        navigatedUrl = String((msg.params as { url?: string })?.url ?? '');
        reply({ result: {} });
        return;
      }
      if (msg.method === 'Target.getTargets') {
        reply({
          result: {
            targetInfos: [
              { targetId: 'fb-tab', type: 'page', title: 'Facebook', url: 'https://www.facebook.com/' },
            ],
          },
        });
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        reply({ result: { sessionId: 'page-session-1' } });
        return;
      }
      if (msg.method === 'Network.getCookies') {
        reply({
          result: {
            cookies: [
              { name: 'c_user', value: '1000555666777', domain: '.facebook.com', path: '/' },
              { name: 'xs', value: 'new_account_xs', domain: '.facebook.com', path: '/' },
            ],
          },
        });
        return;
      }
      if (msg.method === 'Runtime.evaluate') {
        reply({
          result: {
            result: {
              type: 'object',
              value: {
                userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
                hints: {},
              },
            },
          },
        });
        return;
      }
      if (msg.method === 'Browser.close') {
        reply({ result: {} });
        setTimeout(() => child.emit('exit', 0, null), 10);
        return;
      }
      reply({ result: {} });
    });
    servers.push(server);

    const spawnFn = vi.fn(((_exe: string, args: readonly string[]) => {
      launchArgs = [...args];
      fs.writeFileSync(
        path.join(profileDir, 'DevToolsActivePort'),
        `${server.port}\n${server.wsPath}\n`,
        'utf8'
      );
      return child;
    }) as unknown as typeof spawn);

    const result = await extractFacebookSessionViaBrowser({
      profileDir,
      executablePath: 'C:\\FakeBrowser\\chrome.exe',
      freshLogin: true,
      pollIntervalMs: 30,
      settleDelayMs: 20,
      timeoutMs: 5000,
      spawnFn,
    });

    expect(launchArgs).toContain('https://www.facebook.com/login');
    expect(methodsCalled).toContain('Network.clearBrowserCookies');
    expect(navigatedUrl).toBe('https://www.facebook.com/login');
    expect(result.cUserId).toBe('1000555666777');
  });
});
