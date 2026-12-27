import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppDatabase } from '../../src/storage/database.js';
import type { AppLogger, RuntimeStatus } from '../../src/shared/types.js';
import {
  buildAppStateFromQuickFields,
  formatErrorDetail,
  isFatalFacebookAuthError,
  normalizeAppStateInput,
  normalizeFcaCookieEntry,
  type FcaCookieEntry,
  type MessengerApiClient,
  type MessengerTransport,
  type MqttIncomingEvent,
  type MqttThreadSummary
} from '../../src/messenger/mqtt-types.js';
import {
  Ws3FcaTransport,
  normalizeRawWs3Attachment
} from '../../src/messenger/ws3-transport.js';
import { SessionManager } from '../../src/messenger/session-manager.js';
import {
  GroupDiscoveryService,
  parseMessengerGroupUrl
} from '../../src/messenger/group-discovery.js';
import type { Ws3FcaApi, Ws3FcaLoginFn } from '../../src/types/ws3-fca.js';

function makeValidC3CCookies(cUser = '100001234567890', xs = 'abc%3Adef%3A1'): FcaCookieEntry[] {
  return [
    { key: 'c_user', value: cUser, domain: '.facebook.com', path: '/' },
    { key: 'xs', value: xs, domain: '.facebook.com', path: '/' },
    { key: 'datr', value: 'datr_val', domain: '.facebook.com', path: '/' }
  ];
}

function createMemoryLogger(): AppLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  };
}

function createMockClient(overrides: Partial<MessengerApiClient> = {}): MessengerApiClient {
  return {
    getCurrentUserId: vi.fn(() => '100001234567890'),
    getUserInfo: vi.fn(async (ids: string[]) =>
      Object.fromEntries(ids.map((id) => [id, { name: `User ${id}` }]))
    ),
    getThreadList: vi.fn(async (): Promise<MqttThreadSummary[]> => []),
    sendMessage: vi.fn(async () => ({ messageId: 'mid.sent.1' })),
    getAppState: vi.fn(() => makeValidC3CCookies()),
    listen: vi.fn(() => () => {}),
    disconnect: vi.fn(async () => {}),
    ...overrides
  };
}

describe('normalizeAppStateInput & isFatalFacebookAuthError', () => {
  it('accepts C3C FbState JSON array with { key, value }', () => {
    const raw = JSON.stringify([
      {
        key: 'c_user',
        value: '10000999888777',
        domain: '.facebook.com',
        path: '/',
        hostOnly: false,
        creation: '2026-01-01T00:00:00.000Z',
        lastAccessed: '2026-01-02T00:00:00.000Z'
      },
      {
        key: 'xs',
        value: 'token_xs_value',
        domain: '.facebook.com',
        path: '/'
      }
    ]);

    const res = normalizeAppStateInput(raw);
    expect(res.cUserId).toBe('10000999888777');
    expect(res.cookies).toHaveLength(2);
    expect(res.cookies[0]).toEqual({
      key: 'c_user',
      value: '10000999888777',
      domain: '.facebook.com',
      path: '/',
      hostOnly: false,
      creation: '2026-01-01T00:00:00.000Z',
      lastAccessed: '2026-01-02T00:00:00.000Z'
    });
  });

  it('normalizes Cookie-Editor JSON array { name, value } with default domain and path', () => {
    const raw = JSON.stringify([
      { name: 'c_user', value: '10000555666777' },
      { name: 'xs', value: 'xs_cookie_secret', domain: '.messenger.com', path: '/t' }
    ]);

    const res = normalizeAppStateInput(raw);
    expect(res.cUserId).toBe('10000555666777');
    expect(res.cookies).toEqual([
      {
        key: 'c_user',
        value: '10000555666777',
        domain: '.facebook.com',
        path: '/'
      },
      {
        key: 'xs',
        value: 'xs_cookie_secret',
        domain: '.messenger.com',
        path: '/t'
      }
    ]);
  });

  it('accepts wrapper objects { cookies: [...] } and { appState: [...] }', () => {
    const cookiesPayload = JSON.stringify({
      cookies: [
        { name: 'c_user', value: '10000111222333' },
        { name: 'xs', value: 'xs_val_1' }
      ]
    });
    const appStatePayload = JSON.stringify({
      appState: makeValidC3CCookies('10000444555666', 'xs_val_2')
    });

    expect(normalizeAppStateInput(cookiesPayload).cUserId).toBe('10000111222333');
    expect(normalizeAppStateInput(appStatePayload).cUserId).toBe('10000444555666');
  });

  it('accepts base64-encoded JSON strings of arrays or wrapper objects', () => {
    const json = JSON.stringify({
      cookies: [
        { name: 'c_user', value: '10000777888999' },
        { name: 'xs', value: 'xs_b64_ok' }
      ]
    });
    const b64 = Buffer.from(json, 'utf8').toString('base64');

    const res = normalizeAppStateInput(`  ${b64.slice(0, 20)}\n${b64.slice(20)}  `);
    expect(res.cUserId).toBe('10000777888999');
    expect(res.cookies.find((c) => c.key === 'xs')?.value).toBe('xs_b64_ok');
  });

  it('throws clear Vietnamese errors on empty, malformed, missing c_user/xs, or invalid c_user', () => {
    expect(() => normalizeAppStateInput('')).toThrow(/AppState/i);
    expect(() => normalizeAppStateInput('   ')).toThrow(/AppState/i);
    expect(() => normalizeAppStateInput('not-json-or-base64!!!')).toThrow(/AppState|JSON|Base64/i);
    expect(() => normalizeAppStateInput(JSON.stringify({ foo: 'bar' }))).toThrow(/AppState|cookies/i);

    expect(() =>
      normalizeAppStateInput(JSON.stringify([{ key: 'xs', value: 'abc' }]))
    ).toThrow(/c_user/);

    expect(() =>
      normalizeAppStateInput(
        JSON.stringify([
          { key: 'c_user', value: '0' },
          { key: 'xs', value: 'abc' }
        ])
      )
    ).toThrow(/c_user/);

    expect(() =>
      normalizeAppStateInput(
        JSON.stringify([
          { key: 'c_user', value: 'not-a-uid' },
          { key: 'xs', value: 'abc' }
        ])
      )
    ).toThrow(/c_user/);

    expect(() =>
      normalizeAppStateInput(
        JSON.stringify([
          { key: 'c_user', value: '10000123456' },
          { key: 'xs', value: '   ' }
        ])
      )
    ).toThrow(/xs/);
  });

  it('identifies fatal Facebook auth errors vs transient network errors', () => {
    expect(isFatalFacebookAuthError(new Error('Not logged in'))).toBe(true);
    expect(isFatalFacebookAuthError(new Error('Account Checkpoint required'))).toBe(true);
    expect(isFatalFacebookAuthError(new Error('Facebook blocked the login'))).toBe(true);
    expect(isFatalFacebookAuthError(new Error('Account locked by security'))).toBe(true);
    expect(isFatalFacebookAuthError(new Error('Session expired, please re-auth'))).toBe(true);
    expect(
      isFatalFacebookAuthError(
        new Error('Failed to get sequence ID. This is often caused by an invalid appstate.')
      )
    ).toBe(true);
    expect(isFatalFacebookAuthError({ error: 1357001 })).toBe(true);
    expect(isFatalFacebookAuthError({ code: 1357004 })).toBe(true);
    expect(
      isFatalFacebookAuthError(
        Object.assign(new Error('getSeqID failed'), { originalError: { error: 1357001 } })
      )
    ).toBe(true);

    expect(isFatalFacebookAuthError(new Error('ECONNRESET socket hang up'))).toBe(false);
    expect(isFatalFacebookAuthError(new Error('ETIMEDOUT connecting to edge-chat'))).toBe(false);
    expect(isFatalFacebookAuthError({ type: 'stop_listen', error: 'Connection refused' })).toBe(
      false
    );
    expect(isFatalFacebookAuthError(null)).toBe(false);
  });

  it('inspects ws3-fca getSeqID wrapper originalError before flagging fatal auth', () => {
    const wrapperMsg =
      'Failed to get sequence ID. This is often caused by an invalid appstate. Please try generating a new appstate.json file.';

    // Transient network originalError must NOT be misclassified as fatal auth
    expect(
      isFatalFacebookAuthError({
        message: wrapperMsg,
        originalError: new Error('ECONNRESET')
      })
    ).toBe(false);
    expect(
      isFatalFacebookAuthError(
        Object.assign(new Error(wrapperMsg), { originalError: new Error('ETIMEDOUT') })
      )
    ).toBe(false);

    // Real auth originalError inside wrapper MUST return true
    expect(
      isFatalFacebookAuthError({
        message: wrapperMsg,
        originalError: { error: 1357001 }
      })
    ).toBe(true);
    expect(
      isFatalFacebookAuthError({
        message: wrapperMsg,
        originalError: 'Not logged in'
      })
    ).toBe(true);

    // Bare wrapper without originalError falls back to wrapper message -> true
    expect(isFatalFacebookAuthError(new Error(wrapperMsg))).toBe(true);
  });

  it('flags ws3-fca ERROR_RETRIEVING / unknown-location / blocked login messages as fatal auth', () => {
    expect(
      isFatalFacebookAuthError(
        new Error(
          'Error retrieving userID. This can be caused by many factors, including being blocked by Facebook for logging in from an unknown location. Try logging in with a browser to verify.'
        )
      )
    ).toBe(true);
    expect(isFatalFacebookAuthError(new Error('Error retrieving userID'))).toBe(true);
    expect(isFatalFacebookAuthError(new Error('Blocked by Facebook'))).toBe(true);
    expect(isFatalFacebookAuthError(new Error('Logging in from an unknown location'))).toBe(true);
  });

  it('falls back from whitespace-only key to name in normalizeFcaCookieEntry', () => {
    expect(
      normalizeFcaCookieEntry({ key: '   ', name: 'c_user', value: '10000123456' })
    ).toEqual({
      key: 'c_user',
      value: '10000123456',
      domain: '.facebook.com',
      path: '/'
    });
  });

  it('does not misclassify parseAndCheckLogin transient HTTP codes as fatal auth, and formats nested/object errors without [object Object]', () => {
    expect(isFatalFacebookAuthError(new Error('parseAndCheckLogin got status code: 502'))).toBe(false);
    expect(isFatalFacebookAuthError(new Error('parseAndCheckLogin got status code: 429'))).toBe(false);
    expect(isFatalFacebookAuthError(new Error('Facebook blocked the login'))).toBe(true);

    const opaqueSendErr = new Error('[object Object]');
    Object.assign(opaqueSendErr, {
      error: 1545012,
      errorSummary: 'Cannot send message',
      errorDescription: 'You are not a participant of this conversation.'
    });
    expect(formatErrorDetail(opaqueSendErr)).toContain('1545012');
    expect(formatErrorDetail(opaqueSendErr)).toContain(
      'You are not a participant of this conversation.'
    );
    expect(formatErrorDetail(opaqueSendErr)).not.toContain('[object Object]');

    const wrapped = new Error('Failed to get sequence ID');
    (wrapped as unknown as { originalError: unknown }).originalError = {
      error: 1357004,
      errorDescription: 'Please refresh cookie'
    };
    expect(formatErrorDetail(wrapped)).toContain('Failed to get sequence ID');
    expect(formatErrorDetail(wrapped)).toContain('Please refresh cookie');
    expect(formatErrorDetail({})).not.toContain('[object Object]');
  });
});

describe('Ws3FcaTransport', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws3-transport-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('verifies real ws3-fca CJS module exports login via createRequire', () => {
    const require = createRequire(import.meta.url);
    const mod = require('ws3-fca') as { login?: unknown };
    expect(typeof mod.login).toBe('function');
  });

  it('connects with required safe login options and maps ws3-fca API methods accurately', async () => {
    const stopEmitter = vi.fn();
    let capturedListenCb: ((err: unknown, event: unknown) => void) | null = null;
    const sentPayloads: Array<{ msg: unknown; threadId: string; argCount: number }> = [];

    const fakeApi: Ws3FcaApi = {
      getCurrentUserID: () => '100001234567890',
      getAppState: () => [
        {
          key: 'c_user',
          value: '100001234567890',
          domain: '.facebook.com',
          path: '/',
          hostOnly: false
        },
        {
          key: 'xs',
          value: 'xs_refreshed',
          domain: '.facebook.com',
          path: '/'
        }
      ],
      getUserInfo: vi.fn((ids: string | string[], cb?: unknown) => {
        const list = Array.isArray(ids) ? ids : [ids];
        const result = list.map((id) => ({ id, name: `Nguyễn ${id}` }));
        if (typeof cb === 'function') {
          (cb as (e: null, r: unknown) => void)(null, result);
        }
        return Promise.resolve(result);
      }),
      getThreadList: vi.fn(async () => [
        {
          threadID: '888111',
          name: 'Nhóm Lớp',
          isGroup: true,
          imageSrc: 'https://cdn.fb.test/group.jpg',
          userInfo: []
        },
        {
          threadID: '888222',
          name: '',
          threadName: '',
          isGroup: true,
          imageSrc: undefined,
          userInfo: [
            { id: '1', name: 'An' },
            { id: '2', name: 'Bình' }
          ]
        },
        {
          threadID: '888333',
          name: '',
          isGroup: false,
          userInfo: []
        }
      ]),
      sendMessage: vi.fn(async function (this: unknown, msg: unknown, threadId: string) {
        sentPayloads.push({ msg, threadId, argCount: arguments.length });
        return { threadID: threadId, messageID: 'mid.out.42', timestamp: Date.now() };
      }),
      listenMqtt: vi.fn(async (cb) => {
        capturedListenCb = cb;
        return { stop: stopEmitter };
      })
    };

    const loginSpy = vi.fn<Ws3FcaLoginFn>((_creds, _opts, cb) => {
      cb(null, fakeApi);
    });

    const transport = new Ws3FcaTransport({ login: loginSpy });
    const appState = makeValidC3CCookies();
    const client = await transport.connect(appState);

    expect(loginSpy).toHaveBeenCalledTimes(1);
    expect(loginSpy).toHaveBeenCalledWith(
      { appState },
      {
        listenEvents: true,
        selfListen: false,
        updatePresence: false,
        autoMarkDelivery: false,
        autoMarkRead: false,
        online: false,
        autoReconnect: false,
        userAgent: expect.stringContaining('Windows NT 10.0')
      },
      expect.any(Function)
    );

    expect(client.getCurrentUserId()).toBe('100001234567890');
    expect(client.getAppState()).toHaveLength(2);

    const userMap = await client.getUserInfo(['100', '200']);
    expect(userMap).toEqual({
      '100': { name: 'Nguyễn 100' },
      '200': { name: 'Nguyễn 200' }
    });

    const threads = await client.getThreadList(25);
    expect(fakeApi.getThreadList).toHaveBeenCalledWith(25, null, ['INBOX'], expect.any(Function));
    expect(threads).toEqual([
      {
        threadId: '888111',
        name: 'Nhóm Lớp',
        isGroup: true,
        avatarUrl: 'https://cdn.fb.test/group.jpg'
      },
      {
        threadId: '888222',
        name: 'An, Bình',
        isGroup: true,
        avatarUrl: null
      },
      {
        threadId: '888333',
        name: 'Nhóm 888333',
        isGroup: false,
        avatarUrl: null
      }
    ]);

    const filePath = path.join(tempDir, 'sample.txt');
    fs.writeFileSync(filePath, 'hello attachment', 'utf8');
    const sendRes = await client.sendMessage('888111', {
      body: 'Xin chào',
      sticker: '369239263222822',
      attachmentPaths: [filePath]
    });
    expect(sendRes).toEqual({ messageId: 'mid.out.42' });
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0].threadId).toBe('888111');
    expect(sentPayloads[0].argCount).toBe(2);
    const sentMsg = sentPayloads[0].msg as {
      body?: string;
      sticker?: string;
      attachment?: fs.ReadStream[];
    };
    expect(sentMsg.body).toBe('Xin chào');
    expect(sentMsg.sticker).toBe('369239263222822');
    expect(sentMsg.attachment).toHaveLength(1);
    expect(sentMsg.attachment![0]).toBeInstanceOf(fs.ReadStream);
    for (const s of sentMsg.attachment!) {
      s.destroy();
    }

    const receivedEvents: MqttIncomingEvent[] = [];
    const receivedErrors: Error[] = [];
    const stopListen = client.listen(
      (ev) => receivedEvents.push(ev),
      (err) => receivedErrors.push(err)
    );
    await vi.waitFor(() => expect(capturedListenCb).not.toBeNull());

    capturedListenCb!(null, {
      type: 'typ',
      isTyping: true,
      from: '1',
      threadID: '888111'
    });
    capturedListenCb!(null, {
      type: 'message',
      threadID: '888111',
      messageID: 'm1',
      senderID: '222',
      body: 'Ảnh đẹp',
      timestamp: '1730000000123',
      attachments: [
        {
          type: 'photo',
          ID: 'p1',
          largePreviewUrl: 'https://cdn.fb.test/large.jpg',
          filename: 'pic.jpg',
          fileSize: 4096
        },
        {
          type: 'sticker',
          stickerID: '369239263222822',
          url: 'https://cdn.fb.test/sticker.png'
        },
        {
          type: 'share',
          ID: 'share1',
          url: 'https://example.com'
        }
      ]
    });
    capturedListenCb!(null, {
      type: 'message_reply',
      threadID: '888111',
      messageID: 'm2',
      senderID: '333',
      body: 'Reply gif',
      timestamp: 1730000000500,
      attachments: [
        {
          type: 'animated_image',
          ID: 'g1',
          previewUrl: 'https://cdn.fb.test/gif.webp',
          name: 'funny.gif'
        }
      ]
    });
    capturedListenCb!(null, {
      type: 'message_unsend',
      threadID: '888111',
      messageID: 'm1',
      senderID: '222',
      deletionTimestamp: '1730000001000'
    });
    capturedListenCb!({ error: 1357001, type: 'auth_fail' }, null);

    expect(receivedEvents).toEqual([
      {
        type: 'message',
        threadId: '888111',
        messageId: 'm1',
        senderId: '222',
        body: 'Ảnh đẹp',
        timestampMs: 1730000000123,
        attachments: [
          {
            type: 'photo',
            id: 'p1',
            url: 'https://cdn.fb.test/large.jpg',
            filename: 'pic.jpg',
            fileSize: 4096
          },
          {
            type: 'sticker',
            id: '369239263222822',
            url: 'https://cdn.fb.test/sticker.png',
            filename: null,
            fileSize: null
          },
          {
            type: 'share',
            id: 'share1',
            url: 'https://example.com',
            filename: null,
            fileSize: null
          }
        ]
      },
      {
        type: 'message',
        threadId: '888111',
        messageId: 'm2',
        senderId: '333',
        body: 'Reply gif',
        timestampMs: 1730000000500,
        attachments: [
          {
            type: 'animated_image',
            id: 'g1',
            url: 'https://cdn.fb.test/gif.webp',
            filename: 'funny.gif',
            fileSize: null
          }
        ]
      },
      {
        type: 'message_unsend',
        threadId: '888111',
        messageId: 'm1',
        senderId: '222',
        deletionTimestampMs: 1730000001000
      }
    ]);
    expect(receivedErrors).toHaveLength(1);
    expect(receivedErrors[0]).toBeInstanceOf(Error);
    expect(isFatalFacebookAuthError(receivedErrors[0])).toBe(true);

    stopListen();
    expect(stopEmitter).toHaveBeenCalledTimes(1);
    await client.disconnect();
    expect(stopEmitter).toHaveBeenCalledTimes(1);
  });

  it('closes attachment ReadStreams cleanly when sendMessage fails', async () => {
    const filePath = path.join(tempDir, 'broken.bin');
    fs.writeFileSync(filePath, 'payload', 'utf8');
    let capturedStreams: fs.ReadStream[] = [];

    const fakeApi: Ws3FcaApi = {
      getCurrentUserID: () => '10001',
      getAppState: () => [],
      getUserInfo: async () => [],
      getThreadList: async () => [],
      sendMessage: async (msg) => {
        capturedStreams = (msg as { attachment?: fs.ReadStream[] }).attachment ?? [];
        throw new Error('Upload failed');
      },
      listenMqtt: async () => ({ stop: () => {} })
    };

    const transport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => cb(null, fakeApi)
    });
    const client = await transport.connect(makeValidC3CCookies());

    await expect(
      client.sendMessage('888111', { attachmentPaths: [filePath] })
    ).rejects.toThrow('Upload failed');

    expect(capturedStreams).toHaveLength(1);
    expect(capturedStreams[0].destroyed).toBe(true);
  });

  it('disconnect() stops active listenMqtt handle even when called directly', async () => {
    const stopEmitter = vi.fn();
    const listenMqtt = vi.fn(async () => ({ stop: stopEmitter }));
    const fakeApi: Ws3FcaApi = {
      getCurrentUserID: () => '10001',
      getAppState: () => [],
      getUserInfo: async () => [],
      getThreadList: async () => [],
      sendMessage: async () => ({ messageID: 'm1' }),
      listenMqtt
    };

    const transport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => cb(null, fakeApi)
    });
    const client = await transport.connect(makeValidC3CCookies());
    client.listen(
      () => {},
      () => {}
    );
    await vi.waitFor(() => expect(listenMqtt).toHaveBeenCalledTimes(1));
    await client.disconnect();
    expect(stopEmitter).toHaveBeenCalledTimes(1);
  });

  it('stops listenMqtt emitter immediately when stop() is called before listenMqtt resolves, and supports Record-shaped getUserInfo', async () => {
    const stopEmitter = vi.fn();
    let resolveListen!: (handle: { stop: () => void }) => void;

    const fakeApi: Ws3FcaApi = {
      getCurrentUserID: () => '10001',
      getAppState: () => [],
      getUserInfo: async () => ({
        '100': { name: 'Record User' }
      }),
      getThreadList: async () => [],
      sendMessage: async () => ({ messageID: 'm1' }),
      listenMqtt: () =>
        new Promise((resolve) => {
          resolveListen = resolve;
        })
    };

    const transport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => cb(null, fakeApi)
    });
    const client = await transport.connect(makeValidC3CCookies());

    expect(await client.getUserInfo(['100'])).toEqual({
      '100': { name: 'Record User' }
    });

    const stop = client.listen(
      () => {},
      () => {}
    );
    stop();
    expect(stopEmitter).not.toHaveBeenCalled();

    resolveListen({ stop: stopEmitter });
    await vi.waitFor(() => expect(stopEmitter).toHaveBeenCalledTimes(1));
  });

  it('isolates ws3-fca module singletons (CookieJar/api/ctx) across resolveLoginFn() and connect() while keeping third-party deps cached', async () => {
    const require = createRequire(import.meta.url);
    const transport = new Ws3FcaTransport();
    const resolveLogin = () =>
      (transport as unknown as { resolveLoginFn(): Ws3FcaLoginFn }).resolveLoginFn();

    const login1 = resolveLogin();
    const axiosPkgKey = require.resolve('axios');
    const cachedAxiosBefore = require.cache[axiosPkgKey];
    const ws3UtilsKey = Object.keys(require.cache).find((k) =>
      /[\\/]node_modules[\\/]ws3-fca[\\/]src[\\/]utils[\\/]index\.js$/i.test(k)
    );
    expect(ws3UtilsKey).toBeDefined();
    const utils1 = require.cache[ws3UtilsKey!]!.exports as {
      getJar(): { setCookieSync(cookie: string, url: string): void; getCookiesSync(url: string): unknown[] };
    };
    const jar1 = utils1.getJar();
    jar1.setCookieSync('c_user=100001111111111; Domain=.facebook.com; Path=/', 'https://www.facebook.com');
    expect(jar1.getCookiesSync('https://www.facebook.com')).toHaveLength(1);

    const login2 = resolveLogin();
    expect(login2).not.toBe(login1);
    expect(require.cache[axiosPkgKey]).toBe(cachedAxiosBefore);

    const utils2 = require.cache[ws3UtilsKey!]!.exports as typeof utils1;
    const jar2 = utils2.getJar();
    expect(jar2).not.toBe(jar1);
    expect(jar2.getCookiesSync('https://www.facebook.com')).toHaveLength(0);

    // connect() also clears ws3-fca cache before login()
    const clientKey = Object.keys(require.cache).find((k) =>
      /[\\/]node_modules[\\/]ws3-fca[\\/]src[\\/]core[\\/]client\.js$/i.test(k)
    );
    expect(clientKey).toBeDefined();
    const clientModuleBeforeConnect = require.cache[clientKey!];

    await expect(
      transport.connect({} as unknown as FcaCookieEntry[])
    ).rejects.toThrow(/Invalid appState format/i);
    expect(require.cache[clientKey!]).not.toBe(clientModuleBeforeConnect);
  });

  it('rejects missing attachmentPath immediately in sendMessage before calling ws3-fca sendMessage', async () => {
    const sendMessageSpy = vi.fn(async () => ({ messageID: 'm.never' }));
    const fakeApi: Ws3FcaApi = {
      getCurrentUserID: () => '10001',
      getAppState: () => [],
      getUserInfo: async () => [],
      getThreadList: async () => [],
      sendMessage: sendMessageSpy,
      listenMqtt: async () => ({ stop: () => {} })
    };

    const transport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => cb(null, fakeApi)
    });
    const client = await transport.connect(makeValidC3CCookies());
    const missingFile = path.join(tempDir, 'does-not-exist.png');

    await expect(
      client.sendMessage('888111', { body: 'Test', attachmentPaths: [missingFile] })
    ).rejects.toThrow(/does-not-exist\.png/);
    expect(sendMessageSpy).not.toHaveBeenCalled();
  });

  it('normalizes ws3-fca generic fallback names (Facebook User, Unknown) to empty string in getUserInfo', async () => {
    const fakeApi: Ws3FcaApi = {
      getCurrentUserID: () => '10001',
      getAppState: () => [],
      getUserInfo: async () => ({
        '100': { name: 'Facebook User' },
        '200': { name: 'Unknown' },
        '300': { name: 'Nguyễn Văn Thật' }
      }),
      getThreadList: async () => [],
      sendMessage: async () => ({ messageID: 'm1' }),
      listenMqtt: async () => ({ stop: () => {} })
    };

    const transport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => cb(null, fakeApi)
    });
    const client = await transport.connect(makeValidC3CCookies());

    expect(await client.getUserInfo(['100', '200', '300'])).toEqual({
      '100': { name: '' },
      '200': { name: '' },
      '300': { name: 'Nguyễn Văn Thật' }
    });
  });

  it('extracts real photo, video, audio, animated_image, and file URLs from Facebook mercury / mercuryJSON deltas', () => {
    // 1. Modern Facebook NewMessage photo delta that unpatched ws3-fca returned as { type: "share", isUnrecognized: true } or url: null
    const photoAtt = normalizeRawWs3Attachment({
      id: 'att-photo-1',
      fbid: '9001',
      filename: 'anh-test.jpg',
      fileSize: '42000',
      imageMetadata: { width: 800, height: 600 },
      mercury: {
        blob_attachment: {
          __typename: 'MessageImage',
          legacy_attachment_id: '9001',
          filename: 'anh-test.jpg',
          large_preview: { uri: 'https://scontent.xx.fbcdn.net/v/photo-large.jpg' },
          preview: { uri: 'https://scontent.xx.fbcdn.net/v/photo-prev.jpg' },
          thumbnail: { uri: 'https://scontent.xx.fbcdn.net/v/photo-thumb.jpg' }
        }
      }
    });
    expect(photoAtt).toMatchObject({
      type: 'photo',
      ID: '9001',
      filename: 'anh-test.jpg',
      url: 'https://scontent.xx.fbcdn.net/v/photo-large.jpg'
    });

    // 2. Video delta encoded in mercuryJSON string — MUST use playable_url and NEVER fall back to thumbnail
    const videoWithPlayable = normalizeRawWs3Attachment({
      id: 'att-video-1',
      fbid: '9002',
      mercuryJSON: JSON.stringify({
        blob_attachment: {
          __typename: 'MessageVideo',
          legacy_attachment_id: '9002',
          filename: 'clip.mp4',
          playable_url: 'https://video.xx.fbcdn.net/v/clip.mp4',
          large_image: { uri: 'https://scontent.xx.fbcdn.net/v/video-thumb.jpg' }
        }
      })
    });
    expect(videoWithPlayable).toMatchObject({
      type: 'video',
      ID: '9002',
      filename: 'clip.mp4',
      url: 'https://video.xx.fbcdn.net/v/clip.mp4'
    });

    const videoMissingPlayable = normalizeRawWs3Attachment({
      id: 'att-video-2',
      fbid: '9003',
      mercuryJSON: JSON.stringify({
        blob_attachment: {
          __typename: 'MessageVideo',
          legacy_attachment_id: '9003',
          filename: 'clip2.mp4',
          large_image: { uri: 'https://scontent.xx.fbcdn.net/v/video-thumb-only.jpg' }
        }
      })
    });
    expect(videoMissingPlayable).toMatchObject({
      type: 'video',
      ID: '9003',
      url: undefined
    });

    // 3. Voice recording (MessageAudio) in mercuryJSON
    const audioAtt = normalizeRawWs3Attachment({
      id: 'att-audio-1',
      mercuryJSON: JSON.stringify({
        blob_attachment: {
          __typename: 'MessageAudio',
          url_shimhash: 'aud-9004',
          filename: 'audioclip-123.mp4',
          playable_url: 'https://cdn.fbsbx.com/v/t59.3654-21/voice.mp4'
        }
      })
    });
    expect(audioAtt).toMatchObject({
      type: 'audio',
      ID: 'aud-9004',
      filename: 'audioclip-123.mp4',
      url: 'https://cdn.fbsbx.com/v/t59.3654-21/voice.mp4'
    });

    // 4. Document file (MessageFile) in mercuryJSON
    const fileAtt = normalizeRawWs3Attachment({
      id: 'att-file-1',
      mercuryJSON: JSON.stringify({
        blob_attachment: {
          __typename: 'MessageFile',
          message_file_fbid: 'file-9005',
          filename: 'bao-cao.pdf',
          url: 'https://cdn.fbsbx.com/v/t59.2708-21/bao-cao.pdf'
        }
      })
    });
    expect(fileAtt).toMatchObject({
      type: 'file',
      ID: 'file-9005',
      filename: 'bao-cao.pdf',
      url: 'https://cdn.fbsbx.com/v/t59.2708-21/bao-cao.pdf'
    });
  });

  it('hydrates missing photo/video/audio URLs via resolvePhotoUrl & getThreadHistory and preserves unsend ordering', async () => {
    let mqttCb: ((err: unknown, ev: Record<string, unknown> | null) => void) | null = null;
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });

    const resolvePhotoUrl = vi.fn(async (photoId: string) => `https://scontent.fbcdn.net/${photoId}.jpg`);
    const getThreadHistory = vi.fn(async () => {
      await historyGate;
      return [
        {
          type: 'message',
          messageID: 'mid.media.2',
          threadID: 'grp-1',
          senderID: '20001',
          body: '',
          attachments: [
            {
              type: 'video',
              ID: 'vid-1',
              filename: 'demo.mp4',
              url: 'https://video.fbcdn.net/demo.mp4',
              previewUrl: 'https://scontent.fbcdn.net/thumb.jpg'
            },
            {
              type: 'audio',
              ID: 'aud-1',
              filename: 'voice.mp4',
              url: 'https://cdn.fbsbx.com/voice.mp4'
            }
          ]
        }
      ];
    });

    const fakeApi: Ws3FcaApi = {
      getCurrentUserID: () => '10001',
      getAppState: () => [],
      getUserInfo: async () => [],
      getThreadList: async () => [],
      sendMessage: async () => ({ messageID: 'm1' }),
      resolvePhotoUrl,
      getThreadHistory,
      listenMqtt: async (cb) => {
        mqttCb = cb as never;
        return { stop: () => {} };
      }
    };

    const transport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => cb(null, fakeApi)
    });
    const client = await transport.connect(makeValidC3CCookies());

    const received: MqttIncomingEvent[] = [];
    client.listen(
      (ev) => received.push(ev),
      () => {}
    );
    await vi.waitFor(() => expect(mqttCb).not.toBeNull());

    // Case A: photo with url: null hydrated via resolvePhotoUrl
    mqttCb!(null, {
      type: 'message',
      threadID: 'grp-1',
      messageID: 'mid.photo.1',
      senderID: '20001',
      body: '',
      timestamp: '1700000000100',
      attachments: [{ type: 'photo', ID: 'fbid-77', filename: 'p.jpg', url: null }]
    });
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(resolvePhotoUrl).toHaveBeenCalledWith('fbid-77', expect.any(Function));
    expect(received[0]).toMatchObject({
      type: 'message',
      messageId: 'mid.photo.1',
      attachments: [
        { type: 'photo', id: 'fbid-77', url: 'https://scontent.fbcdn.net/fbid-77.jpg' }
      ]
    });

    // Case B: unrecognized video/audio delta hydrated via getThreadHistory, and fast unsend MUST wait behind hydration
    mqttCb!(null, {
      type: 'message',
      threadID: 'grp-1',
      messageID: 'mid.media.2',
      senderID: '20001',
      body: '',
      timestamp: '1700000000200',
      attachments: [
        { type: 'video', ID: 'vid-1', previewUrl: 'https://scontent.fbcdn.net/thumb.jpg', url: null },
        { type: 'share', ID: 'aud-1', isUnrecognized: true }
      ]
    });
    // Fire unsend BEFORE getThreadHistory finishes!
    mqttCb!(null, {
      type: 'message_unsend',
      threadID: 'grp-1',
      messageID: 'mid.media.2',
      senderID: '20001',
      deletionTimestamp: '1700000000300'
    });

    // Neither mid.media.2 nor its unsend should have overtaken hydration yet
    await new Promise((r) => setTimeout(r, 20));
    expect(received).toHaveLength(1);

    releaseHistory();
    await vi.waitFor(() => expect(received).toHaveLength(3));
    expect(received[1]).toMatchObject({
      type: 'message',
      messageId: 'mid.media.2',
      attachments: [
        { type: 'video', id: 'vid-1', url: 'https://video.fbcdn.net/demo.mp4' },
        { type: 'audio', id: 'aud-1', url: 'https://cdn.fbsbx.com/voice.mp4' }
      ]
    });
    expect(received[2]).toMatchObject({
      type: 'message_unsend',
      messageId: 'mid.media.2'
    });
  });

  it('uploads photo, video, voice audio, and pdf via Mercury with bracketed *_ids[i] keys and audio-only voice_clip', async () => {
    const photoPath = path.join(tempDir, 'pic.jpg');
    const videoPath = path.join(tempDir, 'clip.mp4');
    const audioPath = path.join(tempDir, 'voice.ogg');
    const pdfPath = path.join(tempDir, 'doc.pdf');
    fs.writeFileSync(photoPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    fs.writeFileSync(videoPath, Buffer.from('video-bytes'));
    fs.writeFileSync(audioPath, Buffer.from('OggS-audio'));
    fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4'));

    const uploadCalls: Array<{ url: string; form: Record<string, unknown> }> = [];
    const postCalls: Array<{ url: string; form: Record<string, unknown> }> = [];
    const uploadResponses = [
      // Note filename BEFORE image_id to verify key-order independence!
      'for (;;);' + JSON.stringify({ payload: { metadata: [{ filename: 'pic.jpg', image_id: '111' }] } }),
      // Object-keyed metadata {"0": {...}} as returned by Facebook!
      'for (;;);' + JSON.stringify({ payload: { metadata: { '0': { filetype: 'video/mp4', video_id: '222' } } } }),
      'for (;;);' + JSON.stringify({ payload: { metadata: { upload_1024: { audio_id: '333', filename: 'voice.ogg' } } } }),
      'for (;;);' + JSON.stringify({ payload: { metadata: [{ file_id: '444', filename: 'doc.pdf' }] } })
    ];

    const fakeApi: Ws3FcaApi = {
      getCurrentUserID: () => '10001',
      getAppState: () => [],
      getUserInfo: async () => [],
      getThreadList: async () => [],
      sendMessage: vi.fn(async () => {
        throw new Error('legacy ws3-fca sendMessage should not be called when ctx+defaultFuncs exist');
      }),
      listenMqtt: async () => ({ stop: () => {} }),
      ctx: {
        userID: '10001',
        clientID: 'client-xyz',
        jar: {},
        globalOptions: {}
      },
      defaultFuncs: {
        postFormData: vi.fn(async (url: string, _jar: unknown, form: Record<string, unknown>) => {
          uploadCalls.push({ url, form });
          const body = uploadResponses.shift()!;
          return { statusCode: 200, body };
        }),
        post: vi.fn(async (url: string, _jar: unknown, form: Record<string, unknown>) => {
          postCalls.push({ url, form });
          return {
            statusCode: 200,
            body:
              'for (;;);' +
              JSON.stringify({
                payload: {
                  actions: [{ thread_fbid: '888111', message_id: 'mid.mercury.99', timestamp: 1700000 }]
                }
              })
          };
        })
      }
    };

    const transport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => cb(null, fakeApi)
    });
    const client = await transport.connect(makeValidC3CCookies());

    const res = await client.sendMessage('888111', {
      body: '[Minh] vừa thu hồi:',
      attachmentPaths: [photoPath, videoPath, audioPath, pdfPath]
    });

    expect(res).toEqual({ messageId: 'mid.mercury.99' });
    expect(uploadCalls).toHaveLength(4);
    // voice_clip MUST be set ONLY for audio (.ogg), NOT for jpg/mp4/pdf!
    expect(uploadCalls[0].form.voice_clip).toBeUndefined();
    expect(uploadCalls[1].form.voice_clip).toBeUndefined();
    expect(uploadCalls[2].form.voice_clip).toBe('true');
    expect(uploadCalls[3].form.voice_clip).toBeUndefined();

    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].url).toBe('https://www.facebook.com/messaging/send/');
    expect(postCalls[0].form).toMatchObject({
      thread_fbid: '888111',
      body: '[Minh] vừa thu hồi:',
      has_attachment: true,
      'image_ids[0]': '111',
      'video_ids[0]': '222',
      'audio_ids[0]': '333',
      'file_ids[0]': '444'
    });
    // Must NOT include bare/empty unindexed array keys
    expect(postCalls[0].form.image_ids).toBeUndefined();
    expect(postCalls[0].form.gif_ids).toBeUndefined();
  });

  it('patches real ws3-fca formatDeltaMessage and upload headers at runtime without modifying node_modules', () => {
    const transport = new Ws3FcaTransport();
    (transport as unknown as { resolveLoginFn(): Ws3FcaLoginFn }).resolveLoginFn();

    const req = createRequire(import.meta.url);
    const utils = req('ws3-fca/src/utils') as {
      formatDeltaMessage(m: unknown): { attachments: Array<Record<string, unknown>> };
      getHeaders(url: string, options: unknown, ctx: unknown, custom?: unknown): Record<string, string>;
    };

    const deltaMsg = utils.formatDeltaMessage({
      delta: {
        messageMetadata: {
          actorFbId: '20001',
          threadKey: { threadFbId: '1822946325426245' },
          messageId: 'mid.real.photo.1',
          timestamp: '1796547232297'
        },
        body: '',
        attachments: [
          {
            id: 'att-1',
            fbid: '555111',
            filename: 'img.jpg',
            imageMetadata: { width: 1080, height: 1920 },
            mercury: {
              blob_attachment: {
                __typename: 'MessageImage',
                legacy_attachment_id: '555111',
                filename: 'img.jpg',
                large_preview: { uri: 'https://scontent.fbcdn.net/real-photo.jpg' }
              }
            }
          },
          {
            id: 'att-2',
            mercuryJSON: JSON.stringify({
              blob_attachment: {
                __typename: 'MessageAudio',
                url_shimhash: 'aud-555',
                filename: 'audioclip-1.mp4',
                playable_url: 'https://cdn.fbsbx.com/real-voice.mp4'
              }
            })
          }
        ]
      }
    });

    expect(deltaMsg.attachments).toHaveLength(2);
    expect(deltaMsg.attachments[0]).toMatchObject({
      type: 'photo',
      ID: '555111',
      url: 'https://scontent.fbcdn.net/real-photo.jpg'
    });
    expect(deltaMsg.attachments[1]).toMatchObject({
      type: 'audio',
      ID: 'aud-555',
      url: 'https://cdn.fbsbx.com/real-voice.mp4'
    });

    const uploadHeaders = utils.getHeaders(
      'https://upload.facebook.com/ajax/mercury/upload.php',
      {},
      {}
    );
    expect(uploadHeaders.Origin).toBe('https://www.facebook.com');
    expect(uploadHeaders.Referer).toBe('https://www.facebook.com/');
  });

  it('normalizes ExtensibleAttachment share (including null title_with_entities/properties) and MessageLocation safely', () => {
    const storyShare = normalizeRawWs3Attachment({
      id: 'ext-1',
      mercury: {
        extensible_attachment: {
          legacy_attachment_id: 'ext-1',
          story_attachment: {
            url: 'https://www.facebook.com/story.php?story_fbid=10242420235436471&id=1661156663',
            title_with_entities: { text: 'Bài viết mới' },
            description: { text: 'Nội dung tóm tắt' },
            properties: null
          }
        }
      }
    });
    expect(storyShare).toMatchObject({
      type: 'share',
      ID: 'ext-1',
      url: 'https://www.facebook.com/story.php?story_fbid=10242420235436471&id=1661156663',
      title: 'Bài viết mới',
      description: 'Nội dung tóm tắt'
    });

    const minimalShare = normalizeRawWs3Attachment({
      id: 'ext-2',
      mercuryJSON: JSON.stringify({
        extensible_attachment: {
          story_attachment: {
            url: 'https://www.facebook.com/reel/123456'
          }
        }
      })
    });
    expect(minimalShare).toMatchObject({
      type: 'share',
      url: 'https://www.facebook.com/reel/123456'
    });

    const locationAtt = normalizeRawWs3Attachment({
      id: 'loc-1',
      mercury: {
        extensible_attachment: {
          legacy_attachment_id: 'loc-1',
          story_attachment: {
            url: 'https://l.facebook.com/l.php?u=https%3A%2F%2Fwww.bing.com%2Fmaps%3Fwhere1%3D21.02%2C%2B105.85',
            title_with_entities: { text: 'Hà Nội' },
            target: { __typename: 'MessageLocation' }
          }
        }
      }
    });
    expect(locationAtt).toMatchObject({
      type: 'location',
      ID: 'loc-1',
      title: 'Hà Nội',
      address: '21.02, 105.85'
    });
  });

  it('logs safe structural warning without leaking tokens/cookies when an attachment is dropped', async () => {
    let mqttCb: ((err: unknown, ev: Record<string, unknown> | null) => void) | null = null;
    const logger = createMemoryLogger();

    const fakeApi: Ws3FcaApi = {
      getCurrentUserID: () => '10001',
      getAppState: () => [],
      getUserInfo: async () => [],
      getThreadList: async () => [],
      sendMessage: async () => ({ messageID: 'm1' }),
      listenMqtt: async (cb) => {
        mqttCb = cb as never;
        return { stop: () => {} };
      }
    };

    const transport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => cb(null, fakeApi),
      logger
    });
    const client = await transport.connect(makeValidC3CCookies());
    const received: MqttIncomingEvent[] = [];
    client.listen(
      (ev) => received.push(ev),
      () => {}
    );
    await vi.waitFor(() => expect(mqttCb).not.toBeNull());

    mqttCb!(null, {
      type: 'message',
      threadID: 'grp-drop',
      messageID: 'mid.drop.1',
      senderID: '20001',
      body: '',
      timestamp: '1700000000500',
      attachments: [
        {
          type: 'future_xma_card',
          secretToken: 'should_not_appear_in_logs',
          url: 'https://secret.example.com?access_token=TOPSECRET'
        }
      ]
    });

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify((logger.warn as ReturnType<typeof vi.fn>).mock.calls[0]);
    expect(serialized).toContain('future_xma_card');
    expect(serialized).not.toContain('should_not_appear_in_logs');
    expect(serialized).not.toContain('TOPSECRET');
  });

  it('locks ws3-fca user-agent consistently across requests, skips unsolicited markAsReadAll when autoMarkRead is false, and throws descriptive /messaging/send/ errors', async () => {
    const transport = new Ws3FcaTransport();
    (transport as unknown as { resolveLoginFn(): Ws3FcaLoginFn }).resolveLoginFn();

    const req = createRequire(import.meta.url);
    const userAgents = req('ws3-fca/src/utils/user-agents.js') as {
      defaultUserAgent: string;
      randomUserAgent(): {
        userAgent: string;
        secChUaPlatform: string;
      };
    };

    const uaSamples = Array.from({ length: 12 }, () => userAgents.randomUserAgent());
    for (const sample of uaSamples) {
      expect(sample.userAgent).toBe(userAgents.defaultUserAgent);
      expect(sample.userAgent).toContain('Windows NT 10.0');
      expect(sample.secChUaPlatform).toBe('"Windows"');
    }

    const markAsReadAllFactory = req(
      'ws3-fca/src/deltas/apis/messaging/markAsReadAll.js'
    ) as (defaultFuncs: unknown, api: unknown, ctx: unknown) => () => Promise<void>;
    const postSpy = vi.fn(async () => ({ statusCode: 200, body: '{}' }));
    const markFn = markAsReadAllFactory(
      { post: postSpy },
      {},
      { globalOptions: { autoMarkRead: false }, jar: {} }
    );
    await markFn();
    expect(postSpy).not.toHaveBeenCalled();

    const clients = req('ws3-fca/src/utils/clients.js') as {
      parseAndCheckLogin(ctx: unknown, http: unknown): (data: unknown) => Promise<unknown>;
    };
    const parser = clients.parseAndCheckLogin({}, {});
    await expect(
      parser({
        statusCode: 200,
        body:
          'for (;;);' +
          JSON.stringify({
            error: 1545012,
            errorSummary: 'Action Blocked',
            errorDescription: 'Thread blocked or removed'
          }),
        request: {
          method: 'POST',
          uri: new URL('https://www.facebook.com/messaging/send/')
        }
      })
    ).rejects.toThrow(/Thread blocked or removed/);
  });

  it('preserves non-empty mentions on incoming messages and omits mentions when empty or missing', async () => {
    let capturedListenCb: ((err: unknown, event: unknown) => void) | null = null;
    const fakeApi: Ws3FcaApi = {
      getCurrentUserID: () => '10001',
      getAppState: () => [],
      getUserInfo: async () => [],
      getThreadList: async () => [],
      sendMessage: async () => ({ messageID: 'm1' }),
      listenMqtt: async (cb) => {
        capturedListenCb = cb;
        return { stop: () => {} };
      }
    };

    const transport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => cb(null, fakeApi)
    });
    const client = await transport.connect(makeValidC3CCookies());

    const received: MqttIncomingEvent[] = [];
    client.listen(
      (ev) => received.push(ev),
      () => {}
    );
    await vi.waitFor(() => expect(capturedListenCb).not.toBeNull());

    capturedListenCb!(null, {
      type: 'message',
      threadID: '888111',
      messageID: 'm.mentions.1',
      senderID: '222',
      body: '@阮俊平 hi',
      timestamp: 1730000002000,
      attachments: [],
      mentions: { u1: '@阮俊平', u2: '   ', u3: '' }
    });
    capturedListenCb!(null, {
      type: 'message',
      threadID: '888111',
      messageID: 'm.mentions.2',
      senderID: '222',
      body: 'empty mentions',
      timestamp: 1730000002001,
      attachments: [],
      mentions: {}
    });
    capturedListenCb!(null, {
      type: 'message',
      threadID: '888111',
      messageID: 'm.mentions.3',
      senderID: '222',
      body: 'missing mentions',
      timestamp: 1730000002002,
      attachments: []
    });

    await vi.waitFor(() => expect(received).toHaveLength(3));
    expect(received[0]).toEqual({
      type: 'message',
      threadId: '888111',
      messageId: 'm.mentions.1',
      senderId: '222',
      body: '@阮俊平 hi',
      timestampMs: 1730000002000,
      attachments: [],
      mentions: { u1: '@阮俊平' }
    });
    expect('mentions' in received[1]).toBe(false);
    expect('mentions' in received[2]).toBe(false);
  });

  it('passes trimmed replyToMessageId as 3rd argument to sendMessage and sets replied_to_message_id on Mercury send', async () => {
    const sendMessageSpy = vi.fn(async () => ({ messageID: 'mid.reply.1' }));
    const fakeApi: Ws3FcaApi = {
      getCurrentUserID: () => '10001',
      getAppState: () => [],
      getUserInfo: async () => [],
      getThreadList: async () => [],
      sendMessage: sendMessageSpy,
      listenMqtt: async () => ({ stop: () => {} })
    };

    const transport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => cb(null, fakeApi)
    });
    const client = await transport.connect(makeValidC3CCookies());

    const res = await client.sendMessage('888111', {
      body: 'Xin chào',
      replyToMessageId: 'mid.orig.1'
    });
    expect(res).toEqual({ messageId: 'mid.reply.1' });
    expect(sendMessageSpy).toHaveBeenCalledWith(
      { body: 'Xin chào' },
      '888111',
      'mid.orig.1'
    );

    // Mercury attachment send path
    const photoPath = path.join(tempDir, 'reply-pic.jpg');
    fs.writeFileSync(photoPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    const postCalls: Array<{ url: string; form: Record<string, unknown> }> = [];

    const mercuryApi: Ws3FcaApi = {
      getCurrentUserID: () => '10001',
      getAppState: () => [],
      getUserInfo: async () => [],
      getThreadList: async () => [],
      sendMessage: vi.fn(async () => ({ messageID: 'mid.never' })),
      listenMqtt: async () => ({ stop: () => {} }),
      ctx: { userID: '10001', clientID: 'c1', jar: {}, globalOptions: {} },
      defaultFuncs: {
        postFormData: vi.fn(async () => ({
          statusCode: 200,
          body: 'for (;;);' + JSON.stringify({ payload: { metadata: [{ image_id: '777' }] } })
        })),
        post: vi.fn(async (url: string, _jar: unknown, form: Record<string, unknown>) => {
          postCalls.push({ url, form });
          return {
            statusCode: 200,
            body: 'for (;;);' + JSON.stringify({ payload: { actions: [{ message_id: 'mid.mercury.reply' }] } })
          };
        })
      }
    };
    const mercuryTransport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => cb(null, mercuryApi)
    });
    const mercuryClient = await mercuryTransport.connect(makeValidC3CCookies());

    await mercuryClient.sendMessage('888111', {
      body: 'Reply with image',
      attachmentPaths: [photoPath],
      replyToMessageId: '  mid.orig.2  '
    });
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].form.replied_to_message_id).toBe('mid.orig.2');
  });
});

describe('SessionManager (MQTT)', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    db = await AppDatabase.open(':memory:');
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
  });

  it('returns AUTH_REQUIRED when no appState is configured in DB or env', async () => {
    const transport: MessengerTransport = {
      connect: vi.fn()
    };
    const sm = new SessionManager({ db, transport, logger: createMemoryLogger() });

    expect(sm.hasConfiguredAppState()).toBe(false);
    const ok = await sm.startHeadlessSession();
    expect(ok).toBe(false);
    expect(sm.getStatus()).toBe('AUTH_REQUIRED');
    expect(sm.getClient()).toBeNull();
    expect(transport.connect).not.toHaveBeenCalled();
  });

  it('connects via transport, populates botSenderKey + botName, clears groups on account switch, and notifies listeners', async () => {
    await db.updateSettings({ botSenderKey: '100001111111111', botName: 'Old Bot' });
    await db.upsertGroups([
      {
        threadId: '999001',
        threadUrl: 'https://www.messenger.com/t/999001',
        name: 'Old Account Group',
        avatarUrl: null,
        isGroup: true
      }
    ]);

    const client1 = createMockClient({
      getCurrentUserId: vi.fn(() => '100002222222222'),
      getUserInfo: vi.fn(async () => ({ '100002222222222': { name: 'Phạm Minh Bot' } }))
    });
    const transport: MessengerTransport = {
      connect: vi.fn(async () => client1)
    };

    const statuses: RuntimeStatus[] = [];
    const clients: Array<MessengerApiClient | null> = [];
    const sm = new SessionManager({
      db,
      transport,
      onStatusChange: (s) => statuses.push(s),
      logger: createMemoryLogger()
    });
    const unsubClient = sm.addClientListener((c) => clients.push(c));

    const cookieEditorJson = JSON.stringify([
      { name: 'c_user', value: '100002222222222' },
      { name: 'xs', value: 'xs_secret_abc' }
    ]);

    const ok = await sm.connectWithAppState(cookieEditorJson);
    expect(ok).toBe(true);
    expect(sm.getStatus()).toBe('MONITORING');
    expect(sm.getClient()).toBe(client1);
    expect(sm.hasConfiguredAppState()).toBe(true);
    expect(db.getSettings().botSenderKey).toBe('100002222222222');
    expect(db.getSettings().botName).toBe('Phạm Minh Bot');
    expect(db.listGroups()).toEqual([]);
    expect(JSON.parse(db.getFbAppStateJson())).toHaveLength(2);
    expect(statuses).toEqual(['MONITORING']);
    expect(clients).toEqual([client1]);

    // Invalid cookie passed to connectWithAppState MUST throw BEFORE disconnecting current session
    await expect(sm.connectWithAppState('{"invalid":true}')).rejects.toThrow();
    expect(sm.getStatus()).toBe('MONITORING');
    expect(sm.getClient()).toBe(client1);
    expect(client1.disconnect).not.toHaveBeenCalled();

    unsubClient();
    await sm.stop();
    expect(sm.getStatus()).toBe('STOPPED');
    expect(sm.getClient()).toBeNull();
    expect(client1.disconnect).toHaveBeenCalledTimes(1);
  });

  it('halts reconnects and enters AUTH_REQUIRED on fatal auth errors (both connect and stream)', async () => {
    vi.useFakeTimers();

    const client = createMockClient({
      getCurrentUserId: vi.fn(() => '100001234567890')
    });
    const connectMock = vi
      .fn<MessengerTransport['connect']>()
      .mockResolvedValueOnce(client)
      .mockRejectedValueOnce(new Error('Checkpoint required (1357004)'));

    const sm = new SessionManager({
      db,
      transport: { connect: connectMock },
      envAppState: JSON.stringify(makeValidC3CCookies()),
      reconnectDelaysMs: [100, 200, 400],
      logger: createMemoryLogger()
    });

    expect(sm.hasConfiguredAppState()).toBe(true);
    expect(await sm.startHeadlessSession()).toBe(true);
    expect(sm.getStatus()).toBe('MONITORING');

    // Fatal stream error immediately enters AUTH_REQUIRED and does NOT retry
    sm.handleStreamError(new Error('Not logged in (1357001)'));
    expect(sm.getStatus()).toBe('AUTH_REQUIRED');
    expect(sm.getClient()).toBeNull();
    expect(client.disconnect).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(connectMock).toHaveBeenCalledTimes(1);

    // Fatal auth error during connect() also enters AUTH_REQUIRED without retry
    expect(await sm.startHeadlessSession()).toBe(false);
    expect(sm.getStatus()).toBe('AUTH_REQUIRED');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(connectMock).toHaveBeenCalledTimes(2);
  });

  it('reconnects with exponential backoff on transient stream errors and resets backoff on recovery', async () => {
    vi.useFakeTimers();

    const client1 = createMockClient();
    const client2 = createMockClient();
    const connectMock = vi
      .fn<MessengerTransport['connect']>()
      .mockResolvedValueOnce(client1)
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockRejectedValueOnce(new Error('ETIMEDOUT'))
      .mockResolvedValueOnce(client2);

    const sm = new SessionManager({
      db,
      transport: { connect: connectMock },
      envAppState: JSON.stringify(makeValidC3CCookies()),
      reconnectDelaysMs: [100, 250, 500],
      jitterRatio: 0,
      logger: createMemoryLogger()
    });

    expect(await sm.startHeadlessSession()).toBe(true);
    expect(sm.getStatus()).toBe('MONITORING');

    // Transient disconnect -> schedules attempt 1 at 100ms
    sm.handleStreamError(new Error('Socket closed unexpectedly'));
    expect(sm.getStatus()).toBe('STOPPED');
    expect(sm.getClient()).toBeNull();
    expect(client1.disconnect).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(99);
    expect(connectMock).toHaveBeenCalledTimes(1);

    // At 100ms -> attempt 1 fails with ECONNRESET -> schedules attempt 2 at 250ms
    await vi.advanceTimersByTimeAsync(1);
    expect(connectMock).toHaveBeenCalledTimes(2);
    expect(sm.getStatus()).toBe('STOPPED');

    await vi.advanceTimersByTimeAsync(249);
    expect(connectMock).toHaveBeenCalledTimes(2);

    // At +250ms -> attempt 2 fails with ETIMEDOUT -> schedules attempt 3 at 500ms
    await vi.advanceTimersByTimeAsync(1);
    expect(connectMock).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(499);
    expect(connectMock).toHaveBeenCalledTimes(3);

    // At +500ms -> attempt 3 succeeds with client2
    await vi.advanceTimersByTimeAsync(1);
    expect(connectMock).toHaveBeenCalledTimes(4);
    expect(sm.getStatus()).toBe('MONITORING');
    expect(sm.getClient()).toBe(client2);

    await sm.stop();
  });

  it('persists refreshed appState every 30 minutes and supports pause/resume/clearAppStateAndStop', async () => {
    vi.useFakeTimers();

    const refreshedCookies = makeValidC3CCookies('100001234567890', 'xs_rotated_token');
    const client = createMockClient({
      getAppState: vi.fn(() => refreshedCookies)
    });

    const sm = new SessionManager({
      db,
      transport: { connect: vi.fn(async () => client) },
      logger: createMemoryLogger()
    });

    await sm.connectWithAppState(JSON.stringify(makeValidC3CCookies()));
    expect(sm.getStatus()).toBe('MONITORING');

    await sm.pauseMonitoring();
    expect(sm.getStatus()).toBe('PAUSED');
    expect(db.getSettings().listeningEnabled).toBe(false);

    await sm.resumeMonitoring();
    expect(sm.getStatus()).toBe('MONITORING');
    expect(db.getSettings().listeningEnabled).toBe(true);

    // Advance 30 minutes to verify periodic cookie persistence
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(client.getAppState).toHaveBeenCalled();
    expect(db.getFbAppStateJson()).toContain('xs_rotated_token');

    await sm.clearAppStateAndStop();
    expect(sm.getStatus()).toBe('STOPPED');
    expect(sm.getClient()).toBeNull();
    expect(db.getFbAppStateJson()).toBe('');
    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });

  it('starts in PAUSED when listeningEnabled is false, tolerates getUserInfo failure, and handles stop() mid-connect', async () => {
    await db.updateSettings({ listeningEnabled: false });

    const client1 = createMockClient({
      getCurrentUserId: vi.fn(() => ''),
      getUserInfo: vi.fn(async () => {
        throw new Error('GraphQL user info timeout');
      })
    });

    let resolveSecondConnect!: (c: MessengerApiClient) => void;
    const client2 = createMockClient();
    const connectMock = vi
      .fn<MessengerTransport['connect']>()
      .mockResolvedValueOnce(client1)
      .mockImplementationOnce(
        () =>
          new Promise<MessengerApiClient>((resolve) => {
            resolveSecondConnect = resolve;
          })
      );

    const sm = new SessionManager({
      db,
      transport: { connect: connectMock },
      envAppState: JSON.stringify(makeValidC3CCookies('100009876543210')),
      logger: createMemoryLogger()
    });

    expect(await sm.startHeadlessSession()).toBe(true);
    expect(sm.getStatus()).toBe('PAUSED');
    expect(db.getSettings().botSenderKey).toBe('100009876543210');

    // Start a slow connect, then stop() before it completes
    const pendingConnect = sm.startHeadlessSession();
    await vi.waitFor(() => expect(connectMock).toHaveBeenCalledTimes(2));
    const pendingStop = sm.stop();
    resolveSecondConnect(client2);

    expect(await pendingConnect).toBe(false);
    await pendingStop;
    expect(sm.getStatus()).toBe('STOPPED');
    expect(sm.getClient()).toBeNull();
    expect(client2.disconnect).toHaveBeenCalled();
  });

  it('clamps reconnect backoff at last delay and cancels pending reconnect on stop()', async () => {
    vi.useFakeTimers();

    const client = createMockClient();
    const connectMock = vi
      .fn<MessengerTransport['connect']>()
      .mockResolvedValueOnce(client)
      .mockRejectedValue(new Error('Network unreachable'));

    const sm = new SessionManager({
      db,
      transport: { connect: connectMock },
      envAppState: JSON.stringify(makeValidC3CCookies()),
      reconnectDelaysMs: [50, 100],
      jitterRatio: 0,
      logger: createMemoryLogger()
    });

    expect(await sm.startHeadlessSession()).toBe(true);
    sm.handleStreamError(new Error('ECONNRESET'));

    await vi.advanceTimersByTimeAsync(50);
    expect(connectMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(100);
    expect(connectMock).toHaveBeenCalledTimes(3);

    // Clamped at 100ms
    await vi.advanceTimersByTimeAsync(100);
    expect(connectMock).toHaveBeenCalledTimes(4);

    await sm.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(connectMock).toHaveBeenCalledTimes(4);
  });

  it('ignores generic Facebook User fallback for botName, cancels late reconnect timers before attaching client, and preserves STOPPED when stopped mid-connect with fatal auth error', async () => {
    vi.useFakeTimers();

    // 1. Facebook User fallback must not overwrite/set botName; late handleStreamError during connect must not arm stray timer
    let sm!: SessionManager;
    let connectCallCount = 0;
    const client1 = createMockClient({
      getCurrentUserId: vi.fn(() => '100001234567890'),
      getUserInfo: vi.fn(async () => ({
        '100001234567890': { name: 'Facebook User' }
      }))
    });

    let rejectSecondConnect!: (err: Error) => void;
    const smTransport: MessengerTransport = {
      connect: vi.fn(async () => {
        connectCallCount += 1;
        if (connectCallCount === 1) {
          // Simulate a late transient stream error firing while connect() is resolving
          sm.handleStreamError(new Error('Late transient socket drop'));
          return client1;
        }
        return new Promise<MessengerApiClient>((_resolve, reject) => {
          rejectSecondConnect = reject;
        });
      })
    };

    sm = new SessionManager({
      db,
      transport: smTransport,
      envAppState: JSON.stringify(makeValidC3CCookies('100001234567890')),
      reconnectDelaysMs: [50, 100],
      logger: createMemoryLogger()
    });

    expect(await sm.startHeadlessSession()).toBe(true);
    expect(sm.getStatus()).toBe('MONITORING');
    expect(db.getSettings().botName).toBeNull();

    // Advancing timers must NOT trigger a stray reconnect from the late handleStreamError
    await vi.advanceTimersByTimeAsync(500);
    expect(connectCallCount).toBe(1);

    // 2. Calling stop() mid-connect when transport rejects with fatal auth error must keep STOPPED (not AUTH_REQUIRED)
    const pendingConnect = sm.startHeadlessSession();
    await vi.waitFor(() => expect(connectCallCount).toBe(2));
    const pendingStop = sm.stop();
    rejectSecondConnect(new Error('Not logged in (1357001)'));

    expect(await pendingConnect).toBe(false);
    await pendingStop;
    expect(sm.getStatus()).toBe('STOPPED');
  });

  it('tracks getLastError / getLastErrorAt across transient/auth failures and clears upon active session', async () => {
    let shouldFail = true;
    const client = createMockClient();
    const transport: MessengerTransport = {
      connect: vi.fn(async () => {
        if (shouldFail) {
          const err = new Error('Failed to get sequence ID');
          (err as unknown as { originalError: unknown }).originalError = {
            errorDescription: 'Sequence ID endpoint blocked temporarily'
          };
          throw err;
        }
        return client;
      })
    };

    const sm = new SessionManager({
      db,
      transport,
      envAppState: JSON.stringify(makeValidC3CCookies('100001234567890')),
      reconnectDelaysMs: [20],
      logger: createMemoryLogger()
    });

    expect(sm.getLastError()).toBeNull();
    expect(sm.getLastErrorAt()).toBeNull();

    // 1. Failed connect records readable error
    expect(await sm.startHeadlessSession()).toBe(false);
    expect(sm.getStatus()).toBe('STOPPED');
    expect(sm.getLastError()).toContain('Sequence ID endpoint blocked temporarily');
    expect(sm.getLastErrorAt()).toBeTypeOf('number');

    // 2. Successful connect clears previous error
    shouldFail = false;
    expect(await sm.startHeadlessSession()).toBe(true);
    expect(sm.getStatus()).toBe('MONITORING');
    expect(sm.getLastError()).toBeNull();
    expect(sm.getLastErrorAt()).toBeNull();

    // 3. Stream error records exact disconnect reason (e.g. Connection refused)
    sm.handleStreamError(new Error('Connection refused'));
    expect(sm.getStatus()).toBe('STOPPED');
    expect(sm.getLastError()).toContain('Connection refused');
    expect(sm.getLastErrorAt()).toBeTypeOf('number');

    await sm.stop();
    expect(sm.getLastError()).toBeNull();
  });
});

describe('GroupDiscoveryService', () => {
  let db: AppDatabase;
  let discovery: GroupDiscoveryService;

  beforeEach(async () => {
    db = await AppDatabase.open(':memory:');
    discovery = new GroupDiscoveryService(db, createMemoryLogger());
  });

  afterEach(() => {
    db.close();
  });

  it('parses and normalizes valid Messenger group URLs and rejects invalid ones', () => {
    expect(parseMessengerGroupUrl('https://www.messenger.com/t/123456789/')).toEqual({
      threadId: '123456789',
      threadUrl: 'https://www.messenger.com/t/123456789'
    });
    expect(parseMessengerGroupUrl('messenger.com/e2ee/t/987654321')).toEqual({
      threadId: '987654321',
      threadUrl: 'https://www.messenger.com/e2ee/t/987654321'
    });
    expect(parseMessengerGroupUrl('https://www.facebook.com/messages/t/555666777')).toEqual({
      threadId: '555666777',
      threadUrl: 'https://www.messenger.com/t/555666777'
    });
    expect(parseMessengerGroupUrl('https://www.messenger.com/t/not-numeric')).toBeNull();
    expect(parseMessengerGroupUrl('https://evil.com/t/123456')).toBeNull();
  });

  it('adds manual group URL asynchronously and updates custom name', async () => {
    const added = await discovery.addManualGroupUrl(
      'https://www.messenger.com/t/777888999',
      'Nhóm Thử Nghiệm'
    );
    expect(added.threadId).toBe('777888999');
    expect(added.threadUrl).toBe('https://www.messenger.com/t/777888999');
    expect(added.name).toBe('Nhóm Thử Nghiệm');

    const updated = await discovery.addManualGroupUrl('https://www.messenger.com/t/777888999');
    expect(updated.name).toBe('Nhóm Thử Nghiệm');
  });

  it('scans threads via MessengerApiClient, preserves monitoring & feature flags, and tracks scan summary', async () => {
    await db.upsertGroups([
      {
        threadId: '111222',
        threadUrl: 'https://www.messenger.com/t/111222',
        name: 'Old Name',
        avatarUrl: 'https://cdn.fb.test/old.jpg',
        isGroup: true
      }
    ]);
    await db.updateGroupSettings('111222', {
      isMonitored: true,
      antiUnsendEnabled: false,
      botCommandsEnabled: true
    });

    const client = createMockClient({
      getThreadList: vi.fn(async () => [
        {
          threadId: '111222',
          name: 'Nhóm Công Việc',
          isGroup: true,
          avatarUrl: null
        },
        {
          threadId: '333444',
          name: '   ',
          isGroup: true,
          avatarUrl: 'https://cdn.fb.test/333.jpg'
        },
        {
          threadId: '555666',
          name: 'Bạn Bè 1-1',
          isGroup: false,
          avatarUrl: null
        }
      ])
    });

    const groups = await discovery.scanGroups(client);
    expect(client.getThreadList).toHaveBeenCalledWith(50);
    expect(discovery.getLastScanSummary()).toEqual({
      discoveredCount: 3,
      groupCount: 2
    });

    const g1 = groups.find((g) => g.threadId === '111222');
    expect(g1).toMatchObject({
      threadId: '111222',
      threadUrl: 'https://www.messenger.com/t/111222',
      name: 'Nhóm Công Việc',
      avatarUrl: 'https://cdn.fb.test/old.jpg',
      isMonitored: true,
      isGroup: true,
      antiUnsendEnabled: false,
      botCommandsEnabled: true
    });

    const g2 = groups.find((g) => g.threadId === '333444');
    expect(g2).toMatchObject({
      threadId: '333444',
      threadUrl: 'https://www.messenger.com/t/333444',
      name: 'Nhóm 333444',
      avatarUrl: 'https://cdn.fb.test/333.jpg',
      isGroup: true,
      isMonitored: false
    });

    const g3 = groups.find((g) => g.threadId === '555666');
    expect(g3).toMatchObject({
      threadId: '555666',
      isGroup: false
    });
  });

  it('returns existing groups cleanly when scanGroups finds zero threads', async () => {
    await discovery.addManualGroupUrl('https://www.messenger.com/t/101010', 'Saved Group');
    const client = createMockClient({
      getThreadList: vi.fn(async () => [])
    });

    const groups = await discovery.scanGroups(client);
    expect(discovery.getLastScanSummary()).toEqual({ discoveredCount: 0, groupCount: 0 });
    expect(groups).toHaveLength(1);
    expect(groups[0].name).toBe('Saved Group');
  });
});

describe('Multi-format cookie parsing & buildAppStateFromQuickFields', () => {
  it('parses raw HTTP Cookie header string and preserves = padding inside values (Review Focus #1)', () => {
    const raw =
      'Cookie: datr=ab==; c_user=1000555666777; xs=44%3Axyz=123==; sb=sb_tok; fr=0abc=def==; wd=1920x953';
    const res = normalizeAppStateInput(raw);
    expect(res.cUserId).toBe('1000555666777');
    expect(res.cookies).toEqual(
      expect.arrayContaining([
        { key: 'datr', value: 'ab==', domain: '.facebook.com', path: '/' },
        { key: 'c_user', value: '1000555666777', domain: '.facebook.com', path: '/' },
        { key: 'xs', value: '44%3Axyz=123==', domain: '.facebook.com', path: '/' },
        { key: 'sb', value: 'sb_tok', domain: '.facebook.com', path: '/' },
        { key: 'fr', value: '0abc=def==', domain: '.facebook.com', path: '/' }
      ])
    );

    // Also supports raw header without leading "Cookie:" prefix
    const withoutPrefix = normalizeAppStateInput('c_user=1000555666778; xs=44%3Anoprefix=99==');
    expect(withoutPrefix.cUserId).toBe('1000555666778');
    expect(withoutPrefix.cookies.find((c) => c.key === 'xs')?.value).toBe('44%3Anoprefix=99==');
  });

  it('parses Netscape cookies.txt including #HttpOnly_.facebook.com lines while ignoring comments (Review Focus #2)', () => {
    const netscape = [
      '# Netscape HTTP Cookie File',
      '# https://curl.se/docs/http-cookies.html',
      '',
      '.facebook.com\tTRUE\t/\tTRUE\t1799999999\tc_user\t1000888777666',
      '#HttpOnly_.facebook.com\tTRUE\t/\tTRUE\t1799999999\txs\t29%3AhttpOnlyXs%3D%3D',
      '#HttpOnly_.messenger.com\tTRUE\t/chat\tTRUE\t1799999999\tdatr\tdatr_netscape'
    ].join('\n');

    const res = normalizeAppStateInput(netscape);
    expect(res.cUserId).toBe('1000888777666');
    expect(res.cookies).toEqual([
      { key: 'c_user', value: '1000888777666', domain: '.facebook.com', path: '/' },
      { key: 'xs', value: '29%3AhttpOnlyXs%3D%3D', domain: '.facebook.com', path: '/' },
      { key: 'datr', value: 'datr_netscape', domain: '.messenger.com', path: '/chat' }
    ]);
  });

  it('builds normalized cookies via buildAppStateFromQuickFields and rejects invalid c_user or empty xs', () => {
    const built = buildAppStateFromQuickFields({
      cUser: ' 1000123987654 ',
      xs: ' xs_quick_val== ',
      datr: ' datr_q ',
      sb: '   ',
      fr: ' fr_q=1== '
    });
    expect(built.cUserId).toBe('1000123987654');
    expect(built.cookies).toEqual([
      { key: 'c_user', value: '1000123987654', domain: '.facebook.com', path: '/' },
      { key: 'xs', value: 'xs_quick_val==', domain: '.facebook.com', path: '/' },
      { key: 'datr', value: 'datr_q', domain: '.facebook.com', path: '/' },
      { key: 'fr', value: 'fr_q=1==', domain: '.facebook.com', path: '/' }
    ]);

    expect(() => buildAppStateFromQuickFields({ cUser: '', xs: 'ok' })).toThrow(/c_user/);
    expect(() => buildAppStateFromQuickFields({ cUser: '0', xs: 'ok' })).toThrow(/c_user/);
    expect(() => buildAppStateFromQuickFields({ cUser: 'abc', xs: 'ok' })).toThrow(/c_user/);
    expect(() => buildAppStateFromQuickFields({ cUser: '1000123', xs: '   ' })).toThrow(/xs/);
  });
});

describe('Ws3FcaTransport.connectWithCredentials & SessionManager.connectWithCredentials', () => {
  it('invokes ws3-fca login with { email, password } and translates Wrong password / email into Vietnamese', async () => {
    const capturedCreds: unknown[] = [];
    const okTransport = new Ws3FcaTransport({
      login: (creds, _opts, cb) => {
        capturedCreds.push(creds);
        cb(null, {
          getCurrentUserID: () => '1000333222111',
          getAppState: () => makeValidC3CCookies('1000333222111', 'xs_from_login'),
          getUserInfo: async () => ({ '1000333222111': { name: 'Clone Cred' } }),
          getThreadList: async () => [],
          sendMessage: async () => ({ messageID: 'm1' }),
          listenMqtt: () => () => {}
        });
      }
    });

    const client = await okTransport.connectWithCredentials({
      email: 'bot@example.com',
      password: '  spaced pass  '
    });
    expect(capturedCreds[0]).toEqual({
      email: 'bot@example.com',
      password: '  spaced pass  '
    });
    expect(client.getCurrentUserId()).toBe('1000333222111');

    const badTransport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => {
        cb(new Error('Wrong password / email'));
      }
    });
    let capturedErr: unknown;
    try {
      await badTransport.connectWithCredentials({ email: 'bot@example.com', password: 'bad' });
    } catch (err) {
      capturedErr = err;
    }
    expect(capturedErr).toBeInstanceOf(Error);
    expect((capturedErr as Error).message).toMatch(/sai email\/mật khẩu[\s\S]*2FA\/checkpoint/i);
    expect(isFatalFacebookAuthError(capturedErr)).toBe(true);
  });

  it('preserves active MONITORING session on failed credential login, recovers from AUTH_REQUIRED on valid login, clears stale groups on UID switch, and never logs or stores password (Review Focus #3 & #4)', async () => {
    const db = await AppDatabase.open(':memory:');
    const logger = createMemoryLogger();
    const activeClient = createMockClient({
      getCurrentUserId: vi.fn(() => '1000111111111'),
      getAppState: vi.fn(() => makeValidC3CCookies('1000111111111', 'xs_active_1'))
    });
    const newAccountClient = createMockClient({
      getCurrentUserId: vi.fn(() => '1000222222222'),
      getUserInfo: vi.fn(async () => ({ '1000222222222': { name: 'Tài Khoản Mới' } })),
      getAppState: vi.fn(() => makeValidC3CCookies('1000222222222', 'xs_new_2'))
    });

    const connectWithCredentialsMock = vi.fn<
      (creds: { email: string; password: string }) => Promise<MessengerApiClient>
    >();
    const transport: MessengerTransport = {
      connect: vi.fn(async () => activeClient),
      connectWithCredentials: connectWithCredentialsMock
    };

    const manager = new SessionManager({ db, transport, logger });

    try {
      await manager.connectWithAppState(
        JSON.stringify(makeValidC3CCookies('1000111111111', 'xs_active_1'))
      );
      await db.upsertGroups([
        {
          threadId: 'g-old',
          threadUrl: 'https://www.messenger.com/t/g-old',
          name: 'Nhóm Cũ',
          avatarUrl: null
        }
      ]);
      expect(manager.getStatus()).toBe('MONITORING');

      // Empty email / empty password rejected before touching session
      await expect(manager.connectWithCredentials('   ', 'secret')).rejects.toThrow(/Email/i);
      await expect(manager.connectWithCredentials('user@example.com', '')).rejects.toThrow(/mật khẩu/i);

      // Failed credential login while MONITORING leaves activeClient, status, lastError, and cookies untouched
      const secretPw = '  my super secret pw  ';
      connectWithCredentialsMock.mockRejectedValueOnce(
        new Error(
          'Đăng nhập Facebook thất bại: sai email/mật khẩu, tài khoản bật 2FA/checkpoint, hoặc bị chặn từ IP server.'
        )
      );
      await expect(
        manager.connectWithCredentials('  user@example.com  ', secretPw)
      ).rejects.toThrow(/2FA\/checkpoint/);

      expect(connectWithCredentialsMock).toHaveBeenCalledWith({
        email: 'user@example.com',
        password: secretPw
      });
      expect(activeClient.disconnect).not.toHaveBeenCalled();
      expect(manager.getClient()).toBe(activeClient);
      expect(manager.getStatus()).toBe('MONITORING');
      expect(manager.getLastError()).toBeNull();
      expect(manager.getLastErrorAt()).toBeNull();
      expect(db.getFbAppStateJson()).toContain('1000111111111');
      expect(db.listGroups()).toHaveLength(1);

      // Simulate fatal stream error -> AUTH_REQUIRED (intentionallyStopped = true), then recover via valid credentials
      manager.handleStreamError(new Error('Session expired'));
      expect(manager.getStatus()).toBe('AUTH_REQUIRED');
      expect(manager.getLastError()).toContain('Session expired');

      connectWithCredentialsMock.mockResolvedValueOnce(newAccountClient);
      const ok = await manager.connectWithCredentials('newbot@example.com', secretPw);
      expect(ok).toBe(true);
      expect(manager.getStatus()).toBe('MONITORING');
      expect(manager.getClient()).toBe(newAccountClient);
      expect(manager.getLastError()).toBeNull();
      expect(manager.getLastErrorAt()).toBeNull();
      expect(db.getFbAppStateJson()).toContain('xs_new_2');
      expect(db.getSettings().botSenderKey).toBe('1000222222222');
      expect(db.getSettings().botName).toBe('Tài Khoản Mới');
      expect(db.listGroups()).toHaveLength(0); // Cleared on account switch

      const serializedLogs = JSON.stringify({
        info: (logger.info as ReturnType<typeof vi.fn>).mock.calls,
        warn: (logger.warn as ReturnType<typeof vi.fn>).mock.calls,
        error: (logger.error as ReturnType<typeof vi.fn>).mock.calls,
        dbAppState: db.getFbAppStateJson(),
        dbSettings: db.getSettings()
      });
      expect(serializedLogs).not.toContain(secretPw.trim());
      expect(serializedLogs).not.toContain('newbot@example.com');
    } finally {
      await manager.stop();
      db.close();
    }
  });

  it('rejects invalid client.getAppState() from credential login without disconnecting active client and honors stop() mid-flight via stopEpoch', async () => {
    const db = await AppDatabase.open(':memory:');
    const logger = createMemoryLogger();
    const activeClient = createMockClient({
      getCurrentUserId: vi.fn(() => '1000111111111'),
      getAppState: vi.fn(() => makeValidC3CCookies('1000111111111', 'xs_active_keep'))
    });
    const invalidAppStateClient = createMockClient({
      getCurrentUserId: vi.fn(() => '1000444444444'),
      getAppState: vi.fn(() => [{ key: 'c_user', value: '1000444444444', domain: '.facebook.com', path: '/' }]) // missing xs
    });
    const midFlightClient = createMockClient({
      getCurrentUserId: vi.fn(() => '1000555555555'),
      getAppState: vi.fn(() => makeValidC3CCookies('1000555555555', 'xs_should_not_persist'))
    });

    let resolveMidFlight!: (client: MessengerApiClient) => void;
    const connectWithCredentialsMock = vi
      .fn<(creds: { email: string; password: string }) => Promise<MessengerApiClient>>()
      .mockResolvedValueOnce(invalidAppStateClient)
      .mockImplementationOnce(
        () =>
          new Promise<MessengerApiClient>((resolve) => {
            resolveMidFlight = resolve;
          })
      );

    const transport: MessengerTransport = {
      connect: vi.fn(async () => activeClient),
      connectWithCredentials: connectWithCredentialsMock
    };

    const manager = new SessionManager({ db, transport, logger });

    try {
      await manager.connectWithAppState(
        JSON.stringify(makeValidC3CCookies('1000111111111', 'xs_active_keep'))
      );
      expect(manager.getStatus()).toBe('MONITORING');

      // 1. Invalid client.getAppState() rejects, disconnects the invalid new client, and preserves activeClient + DB
      await expect(
        manager.connectWithCredentials('badstate@example.com', 'pass123')
      ).rejects.toThrow(/xs/);
      expect(invalidAppStateClient.disconnect).toHaveBeenCalledTimes(1);
      expect(activeClient.disconnect).not.toHaveBeenCalled();
      expect(manager.getClient()).toBe(activeClient);
      expect(manager.getStatus()).toBe('MONITORING');
      expect(manager.getLastError()).toBeNull();
      expect(db.getFbAppStateJson()).toContain('xs_active_keep');

      // 2. stop() called mid-flight cancels credential login cleanly without attaching or persisting cookies
      const pendingLogin = manager.connectWithCredentials('midflight@example.com', 'pass123');
      await vi.waitFor(() => expect(connectWithCredentialsMock).toHaveBeenCalledTimes(2));
      const pendingStop = manager.stop();
      resolveMidFlight(midFlightClient);

      expect(await pendingLogin).toBe(false);
      await pendingStop;
      expect(midFlightClient.disconnect).toHaveBeenCalledTimes(1);
      expect(manager.getClient()).toBeNull();
      expect(manager.getStatus()).toBe('STOPPED');
      expect(db.getFbAppStateJson()).not.toContain('xs_should_not_persist');
    } finally {
      await manager.stop();
      db.close();
    }
  });

  it('filters out non-Facebook/Messenger domains when parsing Netscape cookies.txt', () => {
    const allSitesNetscape = [
      '# Netscape HTTP Cookie File',
      '.google.com\tTRUE\t/\tTRUE\t1799999999\tSID\tgoogle_secret_session',
      '#HttpOnly_github.com\tFALSE\t/\tTRUE\t1799999999\t_gh_sess\tgithub_secret_session',
      'evilfacebook.com\tFALSE\t/\tTRUE\t1799999999\txs\tevil_xs_spoof',
      '.facebook.com\tTRUE\t/\tTRUE\t1799999999\tc_user\t1000888777666',
      '#HttpOnly_.facebook.com\tTRUE\t/\tTRUE\t1799999999\txs\t29%3ArealFbXs%3D%3D',
      '#HttpOnly_.messenger.com\tTRUE\t/\tTRUE\t1799999999\tdatr\treal_messenger_datr'
    ].join('\n');

    const res = normalizeAppStateInput(allSitesNetscape);
    expect(res.cUserId).toBe('1000888777666');
    expect(res.cookies).toEqual([
      { key: 'c_user', value: '1000888777666', domain: '.facebook.com', path: '/' },
      { key: 'xs', value: '29%3ArealFbXs%3D%3D', domain: '.facebook.com', path: '/' },
      { key: 'datr', value: 'real_messenger_datr', domain: '.messenger.com', path: '/' }
    ]);

    const onlyThirdParty = [
      '# Netscape HTTP Cookie File',
      '.google.com\tTRUE\t/\tTRUE\t1799999999\tc_user\t1000111222333',
      '.google.com\tTRUE\t/\tTRUE\t1799999999\txs\tnot_facebook_xs'
    ].join('\n');
    expect(() => normalizeAppStateInput(onlyThirdParty)).toThrow(/AppState|JSON|Base64/i);
  });

  it('ignores stale auto-reconnect timers that fire during an in-flight connectWithCredentials()', async () => {
    const db = await AppDatabase.open(':memory:');
    const logger = createMemoryLogger();
    const initialClient = createMockClient({
      getCurrentUserId: vi.fn(() => '1000111111111'),
      getAppState: vi.fn(() => makeValidC3CCookies('1000111111111', 'xs_initial'))
    });
    const credClient = createMockClient({
      getCurrentUserId: vi.fn(() => '1000999888777'),
      getAppState: vi.fn(() => makeValidC3CCookies('1000999888777', 'xs_cred_fresh'))
    });

    let resolveCredLogin!: (client: MessengerApiClient) => void;
    const connectMock = vi.fn(async () => initialClient);
    const connectWithCredentialsMock = vi.fn(
      () =>
        new Promise<MessengerApiClient>((resolve) => {
          resolveCredLogin = resolve;
        })
    );

    const manager = new SessionManager({
      db,
      transport: {
        connect: connectMock,
        connectWithCredentials: connectWithCredentialsMock
      },
      logger,
      reconnectDelaysMs: [25]
    });

    try {
      await manager.connectWithAppState(
        JSON.stringify(makeValidC3CCookies('1000111111111', 'xs_initial'))
      );
      expect(connectMock).toHaveBeenCalledTimes(1);

      // Transient error puts SessionManager into STOPPED and schedules 25ms reconnect
      manager.handleStreamError(new Error('ECONNRESET'));
      expect(manager.getStatus()).toBe('STOPPED');

      // Start credential login before reconnect fires; wait > 45ms so reconnect timer fires and queues on transitionChain
      const pendingCred = manager.connectWithCredentials('fresh@example.com', 'pass123');
      await new Promise((r) => setTimeout(r, 60));

      resolveCredLogin(credClient);
      expect(await pendingCred).toBe(true);

      // Flush queued transitions to ensure stale reconnect does NOT tear down credClient or call transport.connect again
      await new Promise((r) => setTimeout(r, 40));

      expect(connectMock).toHaveBeenCalledTimes(1);
      expect(credClient.disconnect).not.toHaveBeenCalled();
      expect(manager.getClient()).toBe(credClient);
      expect(manager.getStatus()).toBe('MONITORING');
    } finally {
      await manager.stop();
      db.close();
    }
  });

  it('applies jitter to reconnect delays and stops after maxReconnectAttempts', async () => {
    vi.useFakeTimers();
    const db = await AppDatabase.open(':memory:');
    const logger = createMemoryLogger();
    const connectMock = vi.fn(async () => {
      throw new Error('ECONNRESET');
    });

    const manager = new SessionManager({
      db,
      transport: { connect: connectMock },
      logger,
      reconnectDelaysMs: [100, 200],
      maxReconnectAttempts: 3,
      jitterRatio: 0.25,
      randomFn: () => 0.999999 // near +25%
    });

    try {
      await db.setFbAppStateJson(JSON.stringify(makeValidC3CCookies()));
      manager.handleStreamError(new Error('ECONNRESET'));

      // At 100ms, +25% jitter means reconnect hasn't fired yet (~125ms)
      await vi.advanceTimersByTimeAsync(110);
      expect(connectMock).toHaveBeenCalledTimes(0);

      await vi.advanceTimersByTimeAsync(20);
      expect(connectMock).toHaveBeenCalledTimes(1);

      // 2nd attempt ~250ms, 3rd attempt ~250ms
      await vi.advanceTimersByTimeAsync(300);
      expect(connectMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(300);
      expect(connectMock).toHaveBeenCalledTimes(3);

      // Exceeded maxReconnectAttempts=3: no more reconnect attempts scheduled
      await vi.advanceTimersByTimeAsync(5000);
      expect(connectMock).toHaveBeenCalledTimes(3);
      expect(manager.getStatus()).toBe('STOPPED');
      expect(manager.getLastError()).toMatch(/giới hạn|liên tiếp/i);
    } finally {
      await manager.stop();
      db.close();
      vi.useRealTimers();
    }
  });

  it('connects via startLocalBrowserLogin, persists encrypted bundle with BrowserProfile, and preserves active session on cancel/error', async () => {
    const db = await AppDatabase.open(':memory:');
    const logger = createMemoryLogger();
    const activeClient = createMockClient({
      getCurrentUserId: vi.fn(() => '1000111111111'),
      getAppState: vi.fn(() => makeValidC3CCookies('1000111111111', 'xs_old'))
    });
    const nextClient = createMockClient({
      getCurrentUserId: vi.fn(() => '1000222222222'),
      getAppState: vi.fn(() => makeValidC3CCookies('1000222222222', 'xs_browser'))
    });

    const browserProfile = {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
      secChUa: '"Not/A)Brand";v="24", "Chromium";v="136", "Google Chrome";v="136"',
      secChUaFullVersionList:
        '"Not/A)Brand";v="24.0.0.0", "Chromium";v="136.0.0.0", "Google Chrome";v="136.0.0.0"',
      secChUaPlatform: '"Windows"',
      secChUaPlatformVersion: '"15.0.0"',
      capturedAt: 1700000000000
    };

    const connectMock = vi.fn(async (_cookies: FcaCookieEntry[], _opts?: unknown) => activeClient);
    let resolveLogin!: (res: {
      cookies: FcaCookieEntry[];
      cUserId: string;
      browserProfile: typeof browserProfile;
    }) => void;
    let rejectLogin!: (err: Error) => void;
    const browserLoginMock = vi.fn(
      (opts: { signal?: AbortSignal; onProgress?: (s: string) => void }) =>
        new Promise<{
          cookies: FcaCookieEntry[];
          cUserId: string;
          browserProfile: typeof browserProfile;
        }>((resolve, reject) => {
          opts.onProgress?.('waiting_login');
          resolveLogin = resolve;
          rejectLogin = reject;
          opts.signal?.addEventListener('abort', () => {
            reject(new Error('Đã huỷ đăng nhập bằng trình duyệt.'));
          });
        })
    );

    const statusHistory: RuntimeStatus[] = [];
    const manager = new SessionManager({
      db,
      transport: { connect: connectMock },
      logger,
      profileDir: os.tmpdir(),
      browserLoginFn: browserLoginMock,
      onStatusChange: (s) => statusHistory.push(s)
    });

    try {
      await manager.connectWithAppState(JSON.stringify(makeValidC3CCookies('1000111111111', 'xs_old')));
      expect(manager.getStatus()).toBe('MONITORING');

      // 1. Cancel while active session exists preserves activeClient and MONITORING
      const cancelRun = manager.startLocalBrowserLogin();
      await vi.waitFor(() => expect(browserLoginMock).toHaveBeenCalledTimes(1));
      expect(manager.getStatus()).toBe('LOGIN_OPEN');
      expect(manager.getBrowserLoginStage()).toBe('waiting_login');

      // Prevent duplicate concurrent window
      await expect(manager.startLocalBrowserLogin()).rejects.toThrow(/đang mở/i);

      manager.cancelLocalBrowserLogin();
      await expect(cancelRun).rejects.toThrow(/huỷ/i);
      expect(activeClient.disconnect).not.toHaveBeenCalled();
      expect(manager.getClient()).toBe(activeClient);
      expect(manager.getStatus()).toBe('MONITORING');
      expect(manager.getBrowserLoginStage()).toBeNull();

      // 2. Successful browser login persists BrowserProfile and passes it to transport.connect
      connectMock.mockResolvedValueOnce(nextClient);
      const okRun = manager.startLocalBrowserLogin();
      await vi.waitFor(() => expect(browserLoginMock).toHaveBeenCalledTimes(2));
      resolveLogin({
        cookies: makeValidC3CCookies('1000222222222', 'xs_browser'),
        cUserId: '1000222222222',
        browserProfile
      });
      expect(await okRun).toBe(true);
      expect(manager.getStatus()).toBe('MONITORING');
      expect(manager.getBrowserProfile()?.userAgent).toBe(browserProfile.userAgent);
      expect(db.getBrowserProfile()?.userAgent).toBe(browserProfile.userAgent);
      expect(connectMock).toHaveBeenLastCalledWith(
        expect.arrayContaining([expect.objectContaining({ key: 'xs', value: 'xs_browser' })]),
        { browserProfile }
      );
      expect(statusHistory).toContain('LOGIN_OPEN');
      void rejectLogin;
    } finally {
      await manager.stop();
      db.close();
    }
  });
});
