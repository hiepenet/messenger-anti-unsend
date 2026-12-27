import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { AppDatabase } from '../../src/storage/database.js';
import { CacheCleaner } from '../../src/storage/cache-cleaner.js';
import { EventSchedulerService } from '../../src/core/event-scheduler.js';
import { SessionManager } from '../../src/messenger/session-manager.js';
import {
  normalizeAppStateInput,
  type MessengerApiClient,
  type MessengerTransport
} from '../../src/messenger/mqtt-types.js';
import type { GroupRecord, RuntimeStatus, WsServerEvent } from '../../src/shared/types.js';
import { isAuthorizedRequest, isLoopbackAddress } from '../../src/server/auth-middleware.js';
import {
  createAppServer,
  type GroupDiscoveryController,
  type SessionController,
  type WatcherPoolController
} from '../../src/server/app-server.js';

function createFakeMessengerClient(uid = '1000888999000', name = 'Nick Phụ MQTT'): MessengerApiClient {
  return {
    getCurrentUserId: () => uid,
    getUserInfo: async (ids) => {
      const out: Record<string, { name: string }> = {};
      for (const id of ids) {
        out[id] = { name: id === uid ? name : `User ${id}` };
      }
      return out;
    },
    getThreadList: async () => [],
    sendMessage: async () => ({ messageId: 'mid.fake.1' }),
    getAppState: () => [
      { key: 'c_user', value: uid, domain: '.facebook.com', path: '/' },
      { key: 'xs', value: 'refreshed_xs_secret', domain: '.facebook.com', path: '/' }
    ],
    listen: () => () => undefined,
    disconnect: async () => undefined
  };
}

describe('auth-middleware (Review Focus #5: Loopback vs Remote VPS Auth)', () => {
  it('identifies IPv4 and IPv6 loopback addresses accurately', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('203.0.113.10')).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
    expect(isLoopbackAddress('')).toBe(false);
  });

  it('allows loopback without token even when adminPassword is set, and enforces token on external IPs', () => {
    expect(
      isAuthorizedRequest({
        remoteAddress: '127.0.0.1',
        adminPassword: 'secret123'
      })
    ).toBe(true);

    expect(
      isAuthorizedRequest({
        remoteAddress: '::1',
        adminPassword: 'secret123'
      })
    ).toBe(true);

    expect(
      isAuthorizedRequest({
        remoteAddress: '::ffff:127.0.0.1',
        adminPassword: 'secret123'
      })
    ).toBe(true);

    expect(
      isAuthorizedRequest({
        remoteAddress: '203.0.113.10',
        adminPassword: 'secret123'
      })
    ).toBe(false);

    expect(
      isAuthorizedRequest({
        remoteAddress: '203.0.113.10',
        authHeader: 'Bearer wrong-pass',
        adminPassword: 'secret123'
      })
    ).toBe(false);

    expect(
      isAuthorizedRequest({
        remoteAddress: '203.0.113.10',
        authHeader: 'Bearer secret123',
        adminPassword: 'secret123'
      })
    ).toBe(true);

    expect(
      isAuthorizedRequest({
        remoteAddress: '203.0.113.10',
        queryToken: 'secret123',
        adminPassword: 'secret123'
      })
    ).toBe(true);
  });
});

describe('createAppServer REST + WebSocket integration', () => {
  let tmpDir: string;
  let db: AppDatabase;
  let cacheCleaner: CacheCleaner;
  let currentStatus: RuntimeStatus;
  let fakeClient: MessengerApiClient | null;
  let tabStatuses: Record<string, 'listening' | 'loading' | 'error' | 'off'>;
  let sessionManager: SessionController;
  let groupDiscovery: GroupDiscoveryController;
  let watcherPool: WatcherPoolController;
  let onRunOnStartupChange: ReturnType<typeof vi.fn<(enabled: boolean) => Promise<void>>>;
  let server: Awaited<ReturnType<typeof createAppServer>> | null = null;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'au-server-test-'));
    db = await AppDatabase.open(':memory:');
    cacheCleaner = new CacheCleaner(db, path.join(tmpDir, 'media-cache'));

    currentStatus = 'MONITORING';
    fakeClient = createFakeMessengerClient();
    tabStatuses = {};

    sessionManager = {
      getStatus: vi.fn(() => currentStatus),
      getClient: vi.fn(() => fakeClient),
      hasConfiguredAppState: vi.fn(() => Boolean(db.getFbAppStateJson().trim())),
      connectWithAppState: vi.fn(async (rawAppState: string) => {
        const { cookies, cUserId } = normalizeAppStateInput(rawAppState);
        await db.setFbAppStateJson(JSON.stringify(cookies));
        await db.updateSettings({ botSenderKey: cUserId, botName: 'Nick Phụ MQTT' });
        fakeClient = createFakeMessengerClient(cUserId);
        currentStatus = db.getSettings().listeningEnabled ? 'MONITORING' : 'PAUSED';
        return true;
      }),
      clearAppStateAndStop: vi.fn(async () => {
        await db.setFbAppStateJson('');
        fakeClient = null;
        currentStatus = 'STOPPED';
      }),
      startHeadlessSession: vi.fn(async () => {
        fakeClient = createFakeMessengerClient();
        currentStatus = 'MONITORING';
        return true;
      }),
      pauseMonitoring: vi.fn(async () => {
        currentStatus = 'PAUSED';
      }),
      resumeMonitoring: vi.fn(async () => {
        currentStatus = 'MONITORING';
      })
    };

    groupDiscovery = {
      scanGroups: vi.fn(async () => {
        return await db.upsertGroups([
          {
            threadId: 'g-100',
            threadUrl: 'https://www.messenger.com/t/g-100',
            name: 'Nhóm Dự Án Alpha',
            avatarUrl: null
          },
          {
            threadId: 'g-200',
            threadUrl: 'https://www.messenger.com/t/g-200',
            name: 'Nhóm Gia Đình',
            avatarUrl: null
          }
        ]);
      }),
      addManualGroupUrl: vi.fn(async (rawUrl: string, customName?: string): Promise<GroupRecord> => {
        if (!rawUrl.includes('messenger.com/')) {
          throw new Error('URL nhóm Messenger không hợp lệ');
        }
        const threadId = rawUrl.split('/').filter(Boolean).pop() ?? 'manual-1';
        const groups = await db.upsertGroups([
          {
            threadId,
            threadUrl: rawUrl,
            name: customName?.trim() || `Nhóm ${threadId}`,
            avatarUrl: null
          }
        ]);
        const found = groups.find((g) => g.threadId === threadId);
        if (!found) throw new Error('Failed to upsert group');
        return found;
      })
    };

    watcherPool = {
      syncTabs: vi.fn(async () => {
        const nextStatuses: Record<string, 'listening' | 'loading' | 'error' | 'off'> = {};
        for (const g of db.listGroups()) {
          if (g.isMonitored && currentStatus === 'MONITORING') {
            nextStatuses[g.threadId] = 'listening';
          } else {
            nextStatuses[g.threadId] = 'off';
          }
        }
        tabStatuses = nextStatuses;
      }),
      getTabStatuses: vi.fn(() => ({ ...tabStatuses }))
    };

    onRunOnStartupChange = vi.fn(async () => undefined);
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    cacheCleaner.stop();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('allows unauthenticated GET /health from external IPs with 0 SQL queries while keeping /api/overview protected', async () => {
    await db.updateSettings({ adminPassword: 'secret123' });
    const fakeUiDir = path.join(tmpDir, 'ui-dist');
    fs.mkdirSync(fakeUiDir, { recursive: true });
    fs.writeFileSync(path.join(fakeUiDir, 'index.html'), '<!doctype html><html><body>AU UI</body></html>');

    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      staticDir: fakeUiDir
    });

    const libsqlClient = (
      db as unknown as {
        client: {
          execute: (...args: unknown[]) => unknown;
          batch: (...args: unknown[]) => unknown;
        };
      }
    ).client;
    const executeSpy = vi.spyOn(libsqlClient, 'execute');
    const batchSpy = vi.spyOn(libsqlClient, 'batch');

    const healthRes = await server.fastify.inject({
      method: 'GET',
      url: '/health',
      remoteAddress: '203.0.113.10'
    });

    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json()).toMatchObject({
      ok: true,
      status: 'MONITORING',
      storageMode: 'local'
    });
    expect(typeof healthRes.json().uptimeSec).toBe('number');
    expect(healthRes.json().uptimeSec).toBeGreaterThanOrEqual(0);
    expect(executeSpy).not.toHaveBeenCalled();
    expect(batchSpy).not.toHaveBeenCalled();

    const overviewUnauth = await server.fastify.inject({
      method: 'GET',
      url: '/api/overview',
      remoteAddress: '203.0.113.10'
    });
    expect(overviewUnauth.statusCode).toBe(401);
  });

  it('manages MQTT AppState session via POST/DELETE /api/session/appstate, enforces client requirement on group scan, and never leaks fbAppStateJson or adminPassword', async () => {
    const secretAdminPassword = 'super-secret-admin-pw-99';
    const secretXsToken = 'xs_secret_cookie_value_987654321';
    const secretUid = '1000999888777';

    await db.updateSettings({ adminPassword: secretAdminPassword });

    const fakeTransport: MessengerTransport = {
      connect: vi.fn(async () => createFakeMessengerClient(secretUid, 'Tài Khoản Bot MQTT'))
    };
    const realSessionManager = new SessionManager({
      db,
      transport: fakeTransport
    });

    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager: realSessionManager,
      groupDiscovery,
      watcherPool,
      allowCredentialLogin: true
    });

    // Legacy login-window endpoint should no longer exist
    const legacyRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/login-window'
    });
    expect(legacyRes.statusCode).toBe(404);

    // Group scan fails cleanly with 400 when MQTT client is not connected
    const scanDisconnected = await server.fastify.inject({
      method: 'POST',
      url: '/api/groups/scan'
    });
    expect(scanDisconnected.statusCode).toBe(400);
    expect(String(scanDisconnected.json().error)).toContain('AppState');

    // Empty / invalid AppState returns 400
    const emptyRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/appstate',
      payload: { appStateJson: '   ' }
    });
    expect(emptyRes.statusCode).toBe(400);

    const badCookiesRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/appstate',
      payload: { appStateJson: JSON.stringify([{ name: 'datr', value: 'only-datr' }]) }
    });
    expect(badCookiesRes.statusCode).toBe(400);

    // Seed some rows to verify dbCounts in /api/overview
    await db.saveCachedMessage(
      {
        localMsgId: 'mid-seed-1',
        threadId: 'g-100',
        senderName: 'Seed User',
        senderKey: '1001',
        isSelf: false,
        textContent: 'hello',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: Date.now()
      },
      []
    );
    await db.recordUnsendLog({
      threadId: 'g-100',
      groupName: 'Nhóm Seed',
      senderName: 'Seed User',
      textContent: 'hello',
      mediaCount: 0,
      actionTaken: 'RESENT',
      errorMessage: null
    });

    // Subscribe WS to observe state_updated and groups_updated broadcasts
    await server.fastify.ready();
    const ws = await server.fastify.injectWS('/ws', {
      socket: { remoteAddress: '127.0.0.1' } as never
    });
    const wsEvents: WsServerEvent[] = [];
    ws.on('message', (raw: WebSocket.RawData) => {
      wsEvents.push(JSON.parse(raw.toString()) as WsServerEvent);
    });

    try {
      // Connect using Cookie-Editor format ({ name, value })
      const cookieEditorPayload = JSON.stringify([
        { name: 'c_user', value: secretUid, domain: '.facebook.com', path: '/' },
        { name: 'xs', value: secretXsToken, domain: '.facebook.com', path: '/' }
      ]);

      const connectRes = await server.fastify.inject({
        method: 'POST',
        url: '/api/session/appstate',
        payload: { appStateJson: cookieEditorPayload }
      });
      expect(connectRes.statusCode).toBe(200);
      expect(connectRes.json()).toEqual({
        ok: true,
        status: 'MONITORING',
        botName: 'Tài Khoản Bot MQTT',
        botSenderKey: secretUid,
        hasAppState: true,
        lastError: null,
        lastErrorAt: null
      });
      expect(watcherPool.syncTabs).toHaveBeenCalled();

      await vi.waitFor(() => {
        expect(wsEvents.some((e) => e.type === 'state_updated' && e.status === 'MONITORING')).toBe(
          true
        );
        expect(wsEvents.some((e) => e.type === 'groups_updated')).toBe(true);
      });

      // Secret leakage audit on GET /api/overview, GET /api/settings, PUT /api/settings, WS events
      const overviewRes = await server.fastify.inject({ method: 'GET', url: '/api/overview' });
      expect(overviewRes.statusCode).toBe(200);
      const overviewJson = overviewRes.json();
      expect(overviewJson).toMatchObject({
        status: 'MONITORING',
        botName: 'Tài Khoản Bot MQTT',
        botSenderKey: secretUid,
        hasAppState: true,
        hasAdminPassword: true,
        storageMode: 'local',
        dbCounts: {
          cachedMessages: 1,
          unsendLogs: 1,
          eventDeliveries: 0
        }
      });

      const settingsGetRes = await server.fastify.inject({ method: 'GET', url: '/api/settings' });
      expect(settingsGetRes.statusCode).toBe(200);
      expect(settingsGetRes.json().hasAppState).toBe(true);
      expect(settingsGetRes.json().hasAdminPassword).toBe(true);
      expect(settingsGetRes.json().settings.adminPassword).toBe('');

      const settingsPutRes = await server.fastify.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: { cacheTtlHours: 12 }
      });
      expect(settingsPutRes.statusCode).toBe(200);
      expect(settingsPutRes.json().hasAppState).toBe(true);
      expect(settingsPutRes.json().settings.adminPassword).toBe('');

      for (const serialized of [
        JSON.stringify(connectRes.json()),
        JSON.stringify(overviewJson),
        JSON.stringify(settingsGetRes.json()),
        JSON.stringify(settingsPutRes.json()),
        JSON.stringify(wsEvents)
      ]) {
        expect(serialized).not.toContain(secretXsToken);
        expect(serialized).not.toContain(secretAdminPassword);
        expect(serialized).not.toContain('fbAppStateJson');
      }

      // DELETE /api/session/appstate clears cookies & disconnects MQTT
      const deleteRes = await server.fastify.inject({
        method: 'DELETE',
        url: '/api/session/appstate'
      });
      expect(deleteRes.statusCode).toBe(200);
      expect(deleteRes.json()).toEqual({
        ok: true,
        status: 'STOPPED',
        hasAppState: false
      });
      expect(db.getFbAppStateJson()).toBe('');

      const overviewAfterDelete = await server.fastify.inject({
        method: 'GET',
        url: '/api/overview'
      });
      expect(overviewAfterDelete.json().hasAppState).toBe(false);
      expect(overviewAfterDelete.json().status).toBe('STOPPED');
    } finally {
      ws.terminate();
      await realSessionManager.stop();
    }
  });

  it('enforces adminPassword on remote REST and WebSocket requests while allowing loopback and POST /api/auth/verify', async () => {
    await db.updateSettings({ adminPassword: 'secret123' });
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      onRunOnStartupChange
    });

    // Loopback IPv4, IPv6, IPv4-mapped IPv6 succeed without token
    for (const loopbackIp of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const res = await server.fastify.inject({
        method: 'GET',
        url: '/api/overview',
        remoteAddress: loopbackIp
      });
      expect(res.statusCode).toBe(200);
    }

    // External IP without token -> 401
    const unauthRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/overview',
      remoteAddress: '203.0.113.10'
    });
    expect(unauthRes.statusCode).toBe(401);

    // External IP with wrong token -> 401
    const wrongTokenRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/overview',
      remoteAddress: '203.0.113.10',
      headers: { authorization: 'Bearer nope' }
    });
    expect(wrongTokenRes.statusCode).toBe(401);

    // External IP verifying password via POST /api/auth/verify
    const badVerify = await server.fastify.inject({
      method: 'POST',
      url: '/api/auth/verify',
      remoteAddress: '203.0.113.10',
      payload: { password: 'wrong' }
    });
    expect(badVerify.statusCode).toBe(401);

    const goodVerify = await server.fastify.inject({
      method: 'POST',
      url: '/api/auth/verify',
      remoteAddress: '203.0.113.10',
      payload: { password: 'secret123' }
    });
    expect(goodVerify.statusCode).toBe(200);
    expect(goodVerify.json()).toMatchObject({ ok: true, authorized: true });

    // External IP with valid Bearer token -> 200
    const authRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/overview',
      remoteAddress: '203.0.113.10',
      headers: { authorization: 'Bearer secret123' }
    });
    expect(authRes.statusCode).toBe(200);

    // WebSocket from external IP without token -> rejected (401)
    await expect(
      server.fastify.injectWS('/ws', {
        socket: { remoteAddress: '203.0.113.10' } as never
      })
    ).rejects.toThrow(/401/);

    // WebSocket from external IP with wrong token -> rejected (401)
    await expect(
      server.fastify.injectWS('/ws?token=wrong', {
        socket: { remoteAddress: '203.0.113.10' } as never
      })
    ).rejects.toThrow(/401/);

    // WebSocket from external IP with raw ?token=secret123 -> rejected (401) (never accept adminPassword in URL!)
    await expect(
      server.fastify.injectWS('/ws?token=secret123', {
        socket: { remoteAddress: '203.0.113.10' } as never
      })
    ).rejects.toThrow(/401/);

    // Verify password -> receives HttpOnly SameSite=Strict session cookie
    const verifyRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/auth/verify',
      remoteAddress: '203.0.113.10',
      payload: { password: 'secret123' }
    });
    expect(verifyRes.statusCode).toBe(200);
    const setCookie = String(verifyRes.headers['set-cookie'] ?? '');
    expect(setCookie).toContain('au_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookiePair = setCookie.split(';')[0]!;

    // WebSocket from external IP with valid HttpOnly session cookie -> succeeds and receives real-time broadcast
    const ws = await server.fastify.injectWS('/ws', {
      headers: { cookie: cookiePair },
      socket: { remoteAddress: '203.0.113.10' } as never
    });

    const receivedPromise = new Promise<WsServerEvent>((resolve) => {
      ws.on('message', (raw: WebSocket.RawData) => {
        const parsed = JSON.parse(raw.toString()) as WsServerEvent;
        if (parsed.type === 'unsend_logged') {
          resolve(parsed);
        }
      });
    });

    const sampleLog = await db.recordUnsendLog({
      threadId: 'g-100',
      groupName: 'Nhóm Dự Án Alpha',
      senderName: 'Nguyễn Văn A',
      textContent: 'Tin nhắn mật',
      mediaCount: 0,
      actionTaken: 'RESENT',
      errorMessage: null
    });
    server.broadcast({ type: 'unsend_logged', entry: sampleLog });

    const received = await receivedPromise;
    expect(received).toEqual({ type: 'unsend_logged', entry: sampleLog });
    ws.terminate();
  });

  it('supports full REST lifecycle: overview, groups, ignore-list, recent-senders, logs, settings, session controls, and cache clear', async () => {
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      onRunOnStartupChange
    });

    // 1. Scan & manual add groups + toggle monitoring (PATCH /api/groups/:threadId)
    const scanRes = await server.fastify.inject({ method: 'POST', url: '/api/groups/scan' });
    expect(scanRes.statusCode).toBe(200);
    expect(scanRes.json().groups).toHaveLength(2);

    const manualRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/groups/manual',
      payload: { url: 'https://www.messenger.com/t/g-300', name: 'Nhóm Marketing' }
    });
    expect(manualRes.statusCode).toBe(201);
    expect(manualRes.json().group.name).toBe('Nhóm Marketing');

    const patchRes = await server.fastify.inject({
      method: 'PATCH',
      url: '/api/groups/g-100',
      payload: { isMonitored: true }
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().group.isMonitored).toBe(true);
    expect(watcherPool.syncTabs).toHaveBeenCalledTimes(1);

    const groupsGetRes = await server.fastify.inject({ method: 'GET', url: '/api/groups' });
    expect(groupsGetRes.statusCode).toBe(200);
    expect(groupsGetRes.json().groups).toHaveLength(3);
    expect(groupsGetRes.json().tabStatuses['g-100']).toBe('listening');

    // 2. Ignore list CRUD + recent senders
    const mediaDir = path.join(tmpDir, 'media-cache', 'm-1');
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaFile = path.join(mediaDir, 'photo.jpg');
    fs.writeFileSync(mediaFile, Buffer.alloc(2048, 1));

    await db.saveCachedMessage(
      {
        localMsgId: 'm-1',
        threadId: 'g-100',
        senderName: 'Lê Thị B',
        senderKey: 'https://www.facebook.com/le.thi.b',
        isSelf: false,
        textContent: 'Ảnh họp nhóm',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: Date.now()
      },
      [
        {
          localMsgId: 'm-1',
          mediaType: 'image',
          filePath: mediaFile,
          fileSize: 2048,
          originalName: 'photo.jpg'
        }
      ]
    );

    const sendersRes = await server.fastify.inject({ method: 'GET', url: '/api/recent-senders' });
    expect(sendersRes.statusCode).toBe(200);
    expect(sendersRes.json().senders).toHaveLength(1);
    expect(sendersRes.json().senders[0]).toMatchObject({
      threadId: 'g-100',
      groupName: 'Nhóm Dự Án Alpha',
      senderName: 'Lê Thị B'
    });

    const addIgnoreRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/ignore-list',
      payload: {
        scopeThreadId: 'g-100',
        matchType: 'sender_key',
        matchValue: 'https://www.facebook.com/le.thi.b',
        note: 'Quản trị viên'
      }
    });
    expect(addIgnoreRes.statusCode).toBe(201);
    const ruleId = addIgnoreRes.json().rule.id as number;

    const listIgnoreRes = await server.fastify.inject({ method: 'GET', url: '/api/ignore-list' });
    expect(listIgnoreRes.statusCode).toBe(200);
    expect(listIgnoreRes.json().rules).toHaveLength(1);

    const delIgnoreRes = await server.fastify.inject({
      method: 'DELETE',
      url: `/api/ignore-list/${ruleId}`
    });
    expect(delIgnoreRes.statusCode).toBe(200);
    expect(db.listIgnoredUsers()).toHaveLength(0);

    // 3. Logs & Settings (verifying onRunOnStartupChange callback)
    await db.recordUnsendLog({
      threadId: 'g-100',
      groupName: 'Nhóm Dự Án Alpha',
      senderName: 'Phạm Văn C',
      textContent: 'Thu hồi thử nghiệm',
      mediaCount: 1,
      actionTaken: 'RESENT',
      errorMessage: null
    });

    const logsRes = await server.fastify.inject({ method: 'GET', url: '/api/logs' });
    expect(logsRes.statusCode).toBe(200);
    expect(logsRes.json().logs).toHaveLength(1);
    expect(logsRes.json().logs[0].senderName).toBe('Phạm Văn C');

    const getSettingsRes = await server.fastify.inject({ method: 'GET', url: '/api/settings' });
    expect(getSettingsRes.statusCode).toBe(200);
    expect(getSettingsRes.json().settings.runOnStartup).toBe(false);

    const putSettingsRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: {
        resendTemplate: '[{{sender}}] đã gỡ: {{content}}',
        cacheTtlHours: 12,
        maxCacheSizeMb: 128,
        runOnStartup: true
      }
    });
    expect(putSettingsRes.statusCode).toBe(200);
    expect(putSettingsRes.json().settings.runOnStartup).toBe(true);
    expect(putSettingsRes.json().settings.cacheTtlHours).toBe(12);
    expect(onRunOnStartupChange).toHaveBeenCalledTimes(1);
    expect(onRunOnStartupChange).toHaveBeenCalledWith(true);

    // Repeating same runOnStartup value should not re-trigger callback unnecessarily
    await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { cacheTtlHours: 18, runOnStartup: true }
    });
    expect(onRunOnStartupChange).toHaveBeenCalledTimes(1);

    // 4. Overview & Cache clear
    const overviewBefore = await server.fastify.inject({ method: 'GET', url: '/api/overview' });
    expect(overviewBefore.statusCode).toBe(200);
    expect(overviewBefore.json()).toMatchObject({
      status: 'MONITORING',
      monitoredGroupsCount: 1,
      totalGroupsCount: 3,
      storageMode: 'local',
      dbCounts: {
        cachedMessages: 1,
        unsendLogs: 1,
        eventDeliveries: 0
      }
    });
    expect(overviewBefore.json().cache.totalBytes).toBe(2048);

    const clearRes = await server.fastify.inject({ method: 'POST', url: '/api/cache/clear' });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json().cache.totalBytes).toBe(0);
    expect(clearRes.json().cache.messageCount).toBe(0);
    // Unsend log is still intact after manual media cache clear
    expect(await db.listUnsendLogs()).toHaveLength(1);

    // 5. Session controls (pause / resume / appstate / start-headless)
    const pauseRes = await server.fastify.inject({ method: 'POST', url: '/api/session/toggle-pause' });
    expect(pauseRes.statusCode).toBe(200);
    expect(pauseRes.json().status).toBe('PAUSED');
    expect(sessionManager.pauseMonitoring).toHaveBeenCalledTimes(1);

    const resumeRes = await server.fastify.inject({ method: 'POST', url: '/api/session/toggle-pause' });
    expect(resumeRes.statusCode).toBe(200);
    expect(resumeRes.json().status).toBe('MONITORING');
    expect(sessionManager.resumeMonitoring).toHaveBeenCalledTimes(1);

    const appStateRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/appstate',
      payload: {
        appStateJson: JSON.stringify([
          { key: 'c_user', value: '1000888999000', domain: '.facebook.com', path: '/' },
          { key: 'xs', value: 'valid-xs', domain: '.facebook.com', path: '/' }
        ])
      }
    });
    expect(appStateRes.statusCode).toBe(200);
    expect(appStateRes.json().hasAppState).toBe(true);

    const headlessRes = await server.fastify.inject({ method: 'POST', url: '/api/session/start-headless' });
    expect(headlessRes.statusCode).toBe(200);
    expect(headlessRes.json().status).toBe('MONITORING');
  });

  it('serves static UI index.html for remote browsers so the password modal can load while keeping /api/* protected', async () => {
    const fakeUiDir = path.join(tmpDir, 'ui-dist');
    fs.mkdirSync(fakeUiDir, { recursive: true });
    fs.writeFileSync(path.join(fakeUiDir, 'index.html'), '<!doctype html><html><body>AU UI</body></html>');

    await db.updateSettings({ adminPassword: 'secret123' });
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      staticDir: fakeUiDir
    });

    const htmlRes = await server.fastify.inject({
      method: 'GET',
      url: '/',
      remoteAddress: '203.0.113.10'
    });
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.body).toContain('AU UI');

    const apiRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/settings',
      remoteAddress: '203.0.113.10'
    });
    expect(apiRes.statusCode).toBe(401);
  });

  it('rejects external IP when adminPassword is empty/whitespace, blocks cross-origin loopback CSWSH, and toggles pause cleanly while STOPPED', async () => {
    await db.updateSettings({ adminPassword: '   ' });
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool
    });

    // External IP with blank/whitespace adminPassword MUST get 401
    const remoteBlankRes = await server.fastify.inject({
      method: 'GET',
      url: '/api/overview',
      remoteAddress: '203.0.113.10'
    });
    expect(remoteBlankRes.statusCode).toBe(401);

    // Loopback with untrusted Origin header MUST get 401 (CSWSH/CSRF protection)
    const crossOriginLoopback = await server.fastify.inject({
      method: 'GET',
      url: '/api/overview',
      remoteAddress: '127.0.0.1',
      headers: {
        host: '127.0.0.1:3789',
        origin: 'https://evil.example'
      }
    });
    expect(crossOriginLoopback.statusCode).toBe(401);

    // Loopback with localhost Origin succeeds
    const sameOriginLoopback = await server.fastify.inject({
      method: 'GET',
      url: '/api/overview',
      remoteAddress: '127.0.0.1',
      headers: {
        host: '127.0.0.1:3789',
        origin: 'http://127.0.0.1:3789'
      }
    });
    expect(sameOriginLoopback.statusCode).toBe(200);

    // Toggling pause twice while STOPPED toggles listeningEnabled true -> false -> true cleanly
    expect(db.getSettings().listeningEnabled).toBe(true);
    const p1 = await server.fastify.inject({ method: 'POST', url: '/api/session/toggle-pause' });
    expect(p1.json().listeningEnabled).toBe(false);
    const p2 = await server.fastify.inject({ method: 'POST', url: '/api/session/toggle-pause' });
    expect(p2.json().listeningEnabled).toBe(true);
  });

  it('auto-switches Facebook profile URLs to sender_key and resolves vanity URLs to numeric resolvedSenderKey on POST /api/ignore-list', async () => {
    const resolveProfileSenderKey = vi.fn(async (raw: string) =>
      raw.includes('nguyenhoang.hiep2804') ? '100030652008713' : null
    );
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager: {
        ...sessionManager,
        resolveProfileSenderKey
      },
      groupDiscovery,
      watcherPool
    });

    // Even if user leaves matchType as 'display_name', pasting a Facebook URL upgrades to 'sender_key' & resolves UID
    const res = await server.fastify.inject({
      method: 'POST',
      url: '/api/ignore-list',
      payload: {
        scopeThreadId: null,
        matchType: 'display_name',
        matchValue: 'https://www.facebook.com/nguyenhoang.hiep2804',
        note: ''
      }
    });

    expect(res.statusCode).toBe(201);
    const created = res.json().rule;
    expect(created.matchType).toBe('sender_key');
    expect(created.matchValue).toBe('https://www.facebook.com/nguyenhoang.hiep2804');
    expect(created.resolvedSenderKey).toBe('100030652008713');
    expect(resolveProfileSenderKey).toHaveBeenCalledWith(
      'https://www.facebook.com/nguyenhoang.hiep2804'
    );
  });

  it('masks adminPassword in GET/PUT /api/settings, preserves password on unrelated saves, supports clearAdminPassword, and prunes empty dirs on POST /api/cache/clear', async () => {
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool
    });

    // 1. Setting adminPassword for the first time reports requiresRestartForRemoteBind: true and masks password in response
    const setPassRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { adminPassword: 'vps-secret-99' }
    });
    expect(setPassRes.statusCode).toBe(200);
    expect(setPassRes.json().settings.adminPassword).toBe('');
    expect(setPassRes.json().hasAdminPassword).toBe(true);
    expect(setPassRes.json().requiresRestartForRemoteBind).toBe(true);
    expect(db.getSettings().adminPassword).toMatch(/^scrypt\$/);
    expect(db.getSettings().adminPassword).not.toContain('vps-secret-99');
    expect(db.verifyAdminPassword('vps-secret-99')).toBe(true);
    expect(db.verifyAdminPassword('wrong')).toBe(false);

    // 2. GET /api/settings never leaks plaintext adminPassword
    const getRes = await server.fastify.inject({ method: 'GET', url: '/api/settings' });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().settings.adminPassword).toBe('');
    expect(getRes.json().hasAdminPassword).toBe(true);

    // 3. Saving unrelated setting with blank adminPassword MUST NOT wipe existing password
    const updateTtlRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { cacheTtlHours: 6, adminPassword: '' }
    });
    expect(updateTtlRes.statusCode).toBe(200);
    expect(updateTtlRes.json().hasAdminPassword).toBe(true);
    expect(db.getSettings().adminPassword).toMatch(/^scrypt\$/);
    expect(db.getSettings().adminPassword).not.toContain('vps-secret-99');
    expect(db.verifyAdminPassword('vps-secret-99')).toBe(true);
    expect(db.verifyAdminPassword('wrong')).toBe(false);

    // 4. Explicit clearAdminPassword clears it
    const clearPassRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { clearAdminPassword: true }
    });
    expect(clearPassRes.statusCode).toBe(200);
    expect(clearPassRes.json().hasAdminPassword).toBe(false);
    expect(db.getSettings().adminPassword).toBe('');

    // 5. POST /api/cache/clear deletes files AND prunes empty nested media-cache/<thread>/<msg> dirs
    const nestedDir = path.join(tmpDir, 'media-cache', 'g-100', 'm-nested');
    fs.mkdirSync(nestedDir, { recursive: true });
    const filePath = path.join(nestedDir, 'a.jpg');
    fs.writeFileSync(filePath, Buffer.alloc(512, 9));
    await db.saveCachedMessage(
      {
        localMsgId: 'm-nested',
        threadId: 'g-100',
        senderName: 'A',
        senderKey: '1001',
        isSelf: false,
        textContent: '',
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: Date.now()
      },
      [{ localMsgId: 'm-nested', mediaType: 'image', filePath, fileSize: 512, originalName: 'a.jpg' }]
    );

    const clearCacheRes = await server.fastify.inject({ method: 'POST', url: '/api/cache/clear' });
    expect(clearCacheRes.statusCode).toBe(200);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(fs.existsSync(nestedDir)).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'media-cache', 'g-100'))).toBe(false);
  });

  it('supports full event REST lifecycle with attachments, WebSocket updates, send-now, sendImmediately, and disk cleanup on delete', async () => {
    await db.upsertGroups([
      {
        threadId: 'g-100',
        threadUrl: 'https://www.messenger.com/t/g-100',
        name: 'Nhóm Dự Án Alpha',
        avatarUrl: null
      }
    ]);
    await db.setGroupMonitored('g-100', true);

    const eventAttachmentsDir = path.join(tmpDir, 'event-attachments');
    const sentMessages: Array<{ threadId: string; text: string; attachmentPaths?: string[] }> = [];
    const eventScheduler = new EventSchedulerService({
      db,
      getSessionStatus: () => currentStatus,
      sender: {
        sendMessageToGroup: async (threadId, payload) => {
          sentMessages.push({
            threadId,
            text: payload.text,
            attachmentPaths: payload.attachmentPaths
          });
          return { sent: true };
        }
      },
      eventAttachmentsDir,
      sleepFn: async () => undefined
    });

    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      eventScheduler,
      eventAttachmentsDir
    });

    await server.fastify.ready();
    const ws = await server.fastify.injectWS('/ws', {
      socket: { remoteAddress: '127.0.0.1' } as never
    });
    const receivedWsEvents: WsServerEvent[] = [];
    ws.on('message', (raw: WebSocket.RawData) => {
      receivedWsEvents.push(JSON.parse(raw.toString()) as WsServerEvent);
    });

    try {
      // 1. POST /api/events with base64 PNG + explicit creatorName
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const futureEventAt = Date.now() + 3_600_000;
      const createRes = await server.fastify.inject({
        method: 'POST',
        url: '/api/events',
        payload: {
          title: 'Họp Sprint',
          content: 'Review tiến độ tuần này',
          creatorName: 'Nguyễn Hoàng Hiệp',
          targetScope: 'all_monitored',
          recurrence: 'weekly',
          eventAt: futureEventAt,
          remindBeforeMinutes: 15,
          uploads: [
            {
              fileName: 'agenda.png',
              base64Data: `data:image/png;base64,${pngBytes.toString('base64')}`
            }
          ]
        }
      });

      expect(createRes.statusCode).toBe(201);
      const created = createRes.json().event;
      expect(created.id).toBeGreaterThan(0);
      expect(created.title).toBe('Họp Sprint');
      expect(created.content).toBe('Review tiến độ tuần này');
      expect(created.creatorName).toBe('Nguyễn Hoàng Hiệp');
      expect(created.createdSource).toBe('dashboard');
      expect(created.targetScope).toBe('all_monitored');
      expect(created.recurrence).toBe('weekly');
      expect(created.eventAt).toBe(futureEventAt);
      expect(created.nextRunAt).toBe(futureEventAt);
      expect(created.remindBeforeMinutes).toBe(15);
      expect(created.enabled).toBe(true);
      expect(created.status).toBe('scheduled');
      expect(created.attachments).toHaveLength(1);
      const firstAttachmentPath = created.attachments[0].filePath as string;
      expect(
        firstAttachmentPath.startsWith(
          path.resolve(eventAttachmentsDir, String(created.id)) + path.sep
        )
      ).toBe(true);
      expect(fs.readFileSync(firstAttachmentPath)).toEqual(pngBytes);
      expect(await db.getEventAttachmentBlobs(created.id)).toEqual([
        { fileName: 'agenda.png', data: pngBytes }
      ]);

      // WebSocket broadcast events_updated on create
      await vi.waitFor(() => {
        expect(receivedWsEvents.some((ev) => ev.type === 'events_updated')).toBe(true);
      });

      // 2. GET /api/events
      const listRes = await server.fastify.inject({ method: 'GET', url: '/api/events' });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().events).toHaveLength(1);
      expect(listRes.json().deliveries).toEqual([]);

      // 3. PUT /api/events/:id (replace attachment, remove old file & blob, update fields)
      const updatedEventAt = futureEventAt + 7_200_000;
      const notesBytes = Buffer.from('Chi tiết cuộc họp', 'utf8');
      const updateRes = await server.fastify.inject({
        method: 'PUT',
        url: `/api/events/${created.id}`,
        payload: {
          title: 'Họp Sprint v2',
          content: 'Cập nhật lịch họp mới',
          creatorName: 'Trần Minh B',
          targetScope: 'specific',
          targetThreadIds: ['g-100'],
          recurrence: 'daily',
          eventAt: updatedEventAt,
          remindBeforeMinutes: 30,
          enabled: true,
          keepAttachmentPaths: [],
          uploads: [
            {
              fileName: 'notes.txt',
              base64Data: notesBytes.toString('base64')
            }
          ]
        }
      });

      expect(updateRes.statusCode).toBe(200);
      const updated = updateRes.json().event;
      expect(updated.title).toBe('Họp Sprint v2');
      expect(updated.creatorName).toBe('Trần Minh B');
      expect(updated.targetScope).toBe('specific');
      expect(updated.targetThreadIds).toEqual(['g-100']);
      expect(updated.recurrence).toBe('daily');
      expect(updated.eventAt).toBe(updatedEventAt);
      expect(updated.nextRunAt).toBe(updatedEventAt);
      expect(updated.lastReminderForRunAt).toBeNull();
      expect(updated.attachments).toHaveLength(1);
      expect(updated.attachments[0].originalName).toBe('notes.txt');
      expect(fs.existsSync(firstAttachmentPath)).toBe(false);
      expect(fs.readFileSync(updated.attachments[0].filePath)).toEqual(notesBytes);
      expect(await db.getEventAttachmentBlobs(created.id)).toEqual([
        { fileName: 'notes.txt', data: notesBytes }
      ]);

      // 4. PATCH /api/events/:id/toggle
      const pauseRes = await server.fastify.inject({
        method: 'PATCH',
        url: `/api/events/${created.id}/toggle`,
        payload: { enabled: false }
      });
      expect(pauseRes.statusCode).toBe(200);
      expect(pauseRes.json().event.enabled).toBe(false);
      expect(pauseRes.json().event.status).toBe('paused');

      const resumeRes = await server.fastify.inject({
        method: 'PATCH',
        url: `/api/events/${created.id}/toggle`,
        payload: { enabled: true }
      });
      expect(resumeRes.statusCode).toBe(200);
      expect(resumeRes.json().event.enabled).toBe(true);
      expect(resumeRes.json().event.status).toBe('scheduled');

      // 5. POST /api/events/:id/send-now
      const sendNowRes = await server.fastify.inject({
        method: 'POST',
        url: `/api/events/${created.id}/send-now`
      });
      expect(sendNowRes.statusCode).toBe(200);
      expect(sendNowRes.json().ok).toBe(true);
      expect(sendNowRes.json().result).toMatchObject({ ok: true, sentCount: 1, failedCount: 0 });
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0].threadId).toBe('g-100');
      expect(sentMessages[0].text).toContain('Trần Minh B');
      expect(sentMessages[0].text).toContain('Cập nhật lịch họp mới');
      expect(sentMessages[0].attachmentPaths).toEqual([updated.attachments[0].filePath]);

      const afterSendList = await server.fastify.inject({ method: 'GET', url: '/api/events' });
      expect(afterSendList.json().deliveries).toHaveLength(1);
      expect(afterSendList.json().deliveries[0].status).toBe('SENT');

      // 6. DELETE /api/events/:id removes DB row, blobs, and disk directory
      const eventDirOnDisk = path.join(eventAttachmentsDir, String(created.id));
      expect(fs.existsSync(eventDirOnDisk)).toBe(true);

      const deleteRes = await server.fastify.inject({
        method: 'DELETE',
        url: `/api/events/${created.id}`
      });
      expect(deleteRes.statusCode).toBe(200);
      expect(deleteRes.json()).toEqual({ ok: true, removedId: created.id });
      expect(fs.existsSync(eventDirOnDisk)).toBe(false);
      expect(await db.listScheduledEvents()).toHaveLength(0);
      expect(await db.getEventAttachmentBlobs(created.id)).toEqual([]);

      // 7. POST /api/events with sendImmediately + fallback creatorName to botName
      await db.updateSettings({ botName: 'Bot Thông Báo' });
      const immediateRes = await server.fastify.inject({
        method: 'POST',
        url: '/api/events',
        payload: {
          content: 'Thông báo khẩn cấp ngay bây giờ',
          targetScope: 'all_monitored',
          recurrence: 'once',
          sendImmediately: true
        }
      });
      expect(immediateRes.statusCode).toBe(201);
      expect(immediateRes.json().sendResult).toMatchObject({
        ok: true,
        sentCount: 1,
        failedCount: 0
      });
      expect(immediateRes.json().event.creatorName).toBe('Bot Thông Báo');
      expect(immediateRes.json().event.status).toBe('completed');
      expect(immediateRes.json().event.enabled).toBe(false);
      expect(immediateRes.json().event.nextRunAt).toBeNull();
    } finally {
      ws.terminate();
    }
  });

  it('persists event attachment blobs across /tmp wipes on PUT, prunes removed blobs, and enforces 3-file / 2MB-file / 4MB-total caps', async () => {
    const eventAttachmentsDir = path.join(tmpDir, 'event-attachments');
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      eventAttachmentsDir
    });

    // 1. Create event with 2 attachments (1.6 MB + 0.5 MB = 2.1 MB <= 4 MB)
    const bufA = Buffer.alloc(Math.floor(1.6 * 1024 * 1024), 0x41);
    const bufB = Buffer.alloc(Math.floor(0.5 * 1024 * 1024), 0x42);
    const createRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Sự kiện có 2 tệp đính kèm',
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000,
        uploads: [
          { fileName: 'alpha.bin', base64Data: bufA.toString('base64') },
          { fileName: 'beta.bin', base64Data: bufB.toString('base64') }
        ]
      }
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().event;
    expect(created.attachments).toHaveLength(2);

    const initialBlobs = await db.getEventAttachmentBlobs(created.id);
    expect(initialBlobs).toHaveLength(2);
    expect(initialBlobs.find((b) => b.fileName === 'alpha.bin')?.data).toEqual(bufA);
    expect(initialBlobs.find((b) => b.fileName === 'beta.bin')?.data).toEqual(bufB);

    // 2. Simulate ephemeral Render /tmp wipe
    fs.rmSync(eventAttachmentsDir, { recursive: true, force: true });

    // 3. Reject PUT when kept (1.6 MB) + new (2 x 1.5 MB = 3.0 MB) = 4.6 MB > 4 MB
    const buf15 = Buffer.alloc(Math.floor(1.5 * 1024 * 1024), 0x43);
    const overTotalPutRes = await server.fastify.inject({
      method: 'PUT',
      url: `/api/events/${created.id}`,
      payload: {
        keepAttachmentPaths: [created.attachments[0].filePath],
        uploads: [
          { fileName: 'extra1.bin', base64Data: buf15.toString('base64') },
          { fileName: 'extra2.bin', base64Data: buf15.toString('base64') }
        ]
      }
    });
    expect(overTotalPutRes.statusCode).toBe(400);
    // Original blobs remain intact on failed validation
    expect(await db.getEventAttachmentBlobs(created.id)).toHaveLength(2);

    // 4. Valid PUT keeping alpha.bin (from Turso fallback after /tmp wipe!), dropping beta.bin, and adding gamma.bin (1 MB)
    const bufGamma = Buffer.alloc(1024 * 1024, 0x44);
    const validPutRes = await server.fastify.inject({
      method: 'PUT',
      url: `/api/events/${created.id}`,
      payload: {
        keepAttachmentPaths: [created.attachments[0].filePath],
        uploads: [{ fileName: 'gamma.bin', base64Data: bufGamma.toString('base64') }]
      }
    });
    expect(validPutRes.statusCode).toBe(200);
    expect(validPutRes.json().event.attachments).toHaveLength(2);

    const updatedBlobs = await db.getEventAttachmentBlobs(created.id);
    expect(updatedBlobs.map((b) => b.fileName)).toEqual(['alpha.bin', 'gamma.bin']);
    expect(updatedBlobs.find((b) => b.fileName === 'alpha.bin')?.data).toEqual(bufA);
    expect(updatedBlobs.find((b) => b.fileName === 'gamma.bin')?.data).toEqual(bufGamma);

    // 5. PUT removing all attachments clears event_attachment_blobs for that event
    const clearBlobsRes = await server.fastify.inject({
      method: 'PUT',
      url: `/api/events/${created.id}`,
      payload: {
        keepAttachmentPaths: [],
        uploads: []
      }
    });
    expect(clearBlobsRes.statusCode).toBe(200);
    expect(clearBlobsRes.json().event.attachments).toEqual([]);
    expect(await db.getEventAttachmentBlobs(created.id)).toEqual([]);

    // 6. POST rejecting 3 files x 1.5 MB = 4.5 MB (> 4 MB combined total)
    const overTotalPostRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Vượt tổng dung lượng 4 MB',
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000,
        uploads: [
          { fileName: 'p1.bin', base64Data: buf15.toString('base64') },
          { fileName: 'p2.bin', base64Data: buf15.toString('base64') },
          { fileName: 'p3.bin', base64Data: buf15.toString('base64') }
        ]
      }
    });
    expect(overTotalPostRes.statusCode).toBe(400);
  });

  it('rolls back newly uploaded files, preserves existing disk files, and restores previous attachment blobs when updateScheduledEvent throws during PUT /api/events/:id', async () => {
    const eventAttachmentsDir = path.join(tmpDir, 'event-attachments');
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      eventAttachmentsDir
    });

    const bufAlpha = Buffer.from('alpha-original-bytes', 'utf8');
    const bufBeta = Buffer.from('beta-original-bytes', 'utf8');
    const createRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Sự kiện ban đầu',
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000,
        uploads: [
          { fileName: 'alpha.bin', base64Data: bufAlpha.toString('base64') },
          { fileName: 'beta.bin', base64Data: bufBeta.toString('base64') }
        ]
      }
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().event;
    const alphaPath = created.attachments[0].filePath as string;
    const betaPath = created.attachments[1].filePath as string;
    const gammaPath = path.join(path.dirname(alphaPath), 'gamma.bin');

    // 1. Failing PUT dropping beta.bin and adding gamma.bin -> updateScheduledEvent throws
    const updateSpy = vi
      .spyOn(db, 'updateScheduledEvent')
      .mockRejectedValueOnce(new Error('Turso transient write failure'));

    const bufGamma = Buffer.from('gamma-new-bytes', 'utf8');
    const failPutRes = await server.fastify.inject({
      method: 'PUT',
      url: `/api/events/${created.id}`,
      payload: {
        content: 'Nội dung mới không được lưu',
        keepAttachmentPaths: [alphaPath],
        uploads: [{ fileName: 'gamma.bin', base64Data: bufGamma.toString('base64') }]
      }
    });
    expect(failPutRes.statusCode).toBe(500);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // Newly uploaded gamma.bin must be rolled back; alpha.bin and beta.bin stay intact on disk
    expect(fs.existsSync(gammaPath)).toBe(false);
    expect(fs.existsSync(alphaPath)).toBe(true);
    expect(fs.existsSync(betaPath)).toBe(true);
    expect(fs.readFileSync(alphaPath)).toEqual(bufAlpha);
    expect(fs.readFileSync(betaPath)).toEqual(bufBeta);

    // DB blobs & event row must still match original [alpha.bin, beta.bin]
    const blobsAfterFail = await db.getEventAttachmentBlobs(created.id);
    expect(blobsAfterFail).toEqual([
      { fileName: 'alpha.bin', data: bufAlpha },
      { fileName: 'beta.bin', data: bufBeta }
    ]);
    expect((await db.getScheduledEvent(created.id))?.attachments).toHaveLength(2);

    // 2. Failing PUT replacing beta.bin with a different beta.bin -> old beta.bin restored on disk & DB
    updateSpy.mockRejectedValueOnce(new Error('Turso transient write failure 2'));
    const bufBetaReplacement = Buffer.from('beta-replacement-bytes', 'utf8');
    const failSameNamePutRes = await server.fastify.inject({
      method: 'PUT',
      url: `/api/events/${created.id}`,
      payload: {
        keepAttachmentPaths: [alphaPath],
        uploads: [{ fileName: 'beta.bin', base64Data: bufBetaReplacement.toString('base64') }]
      }
    });
    expect(failSameNamePutRes.statusCode).toBe(500);
    expect(fs.existsSync(betaPath)).toBe(true);
    expect(fs.readFileSync(betaPath)).toEqual(bufBeta);
    expect(await db.getEventAttachmentBlobs(created.id)).toEqual([
      { fileName: 'alpha.bin', data: bufAlpha },
      { fileName: 'beta.bin', data: bufBeta }
    ]);

    updateSpy.mockRestore();
  });

  it('prevents 5s scheduler from firing POST /api/events before attachment/blob writes complete', async () => {
    const eventAttachmentsDir = path.join(tmpDir, 'event-attachments');
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      eventAttachmentsDir
    });

    let enteredBlobs!: () => void;
    const enteredBlobsPromise = new Promise<void>((resolve) => {
      enteredBlobs = resolve;
    });
    let releaseBlobs!: () => void;
    const blobsGate = new Promise<void>((resolve) => {
      releaseBlobs = resolve;
    });

    const origSaveBlobs = db.saveEventAttachmentBlobs.bind(db);
    const saveBlobsSpy = vi
      .spyOn(db, 'saveEventAttachmentBlobs')
      .mockImplementationOnce(async (eventId, blobs) => {
        enteredBlobs();
        await blobsGate;
        return origSaveBlobs(eventId, blobs);
      });

    const dueAt = Date.now() - 1000;
    const payloadBuf = Buffer.from('attachment-race-bytes', 'utf8');
    const postPromise = server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        title: 'Due event with upload',
        content: 'Do not send before attachment finishes',
        creatorName: 'Admin',
        eventAt: dueAt,
        uploads: [{ fileName: 'poster.bin', base64Data: payloadBuf.toString('base64') }]
      }
    });

    await enteredBlobsPromise;

    // While blobs are still writing, event MUST stay disabled/paused so scheduler cannot pick it up early
    const allMid = await db.listScheduledEvents();
    expect(allMid).toHaveLength(1);
    expect(allMid[0].enabled).toBe(false);
    expect(allMid[0].status).toBe('paused');
    expect(await db.listDueScheduledEvents(Date.now() + 60_000)).toEqual([]);
    expect(db.getNextEventWakeAtMs()).toBeNull();

    releaseBlobs();
    const res = await postPromise;
    saveBlobsSpy.mockRestore();

    expect(res.statusCode).toBe(201);
    const finalEvent = res.json().event;
    expect(finalEvent.enabled).toBe(true);
    expect(finalEvent.status).toBe('scheduled');
    expect(finalEvent.attachments).toHaveLength(1);
    expect((await db.listDueScheduledEvents(Date.now() + 60_000)).map((e) => e.id)).toEqual([
      finalEvent.id
    ]);
  });

  it('restores overwritten same-named removed files from removedDiskBackups if writeEventUploadsToDisk fails mid-batch during PUT /api/events/:id', async () => {
    const eventAttachmentsDir = path.join(tmpDir, 'event-attachments');
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      eventAttachmentsDir
    });

    const bufAlpha = Buffer.from('alpha-keep-bytes', 'utf8');
    const bufBeta = Buffer.from('beta-original-bytes', 'utf8');
    const createRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Sự kiện rollback disk failure',
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000,
        uploads: [
          { fileName: 'alpha.bin', base64Data: bufAlpha.toString('base64') },
          { fileName: 'beta.bin', base64Data: bufBeta.toString('base64') }
        ]
      }
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().event;
    const alphaPath = created.attachments[0].filePath as string;
    const betaPath = created.attachments[1].filePath as string;
    const blockingGammaDir = path.join(path.dirname(betaPath), 'gamma.bin');
    // Force writeFileSync on the 2nd upload ('gamma.bin') to fail with EISDIR after overwriting 'beta.bin'
    fs.mkdirSync(blockingGammaDir, { recursive: true });

    const putRes = await server.fastify.inject({
      method: 'PUT',
      url: `/api/events/${created.id}`,
      payload: {
        keepAttachmentPaths: [alphaPath],
        uploads: [
          { fileName: 'beta.bin', base64Data: Buffer.from('beta-overwritten', 'utf8').toString('base64') },
          { fileName: 'gamma.bin', base64Data: Buffer.from('gamma-fails', 'utf8').toString('base64') }
        ]
      }
    });

    expect(putRes.statusCode).toBe(500);
    expect(fs.existsSync(alphaPath)).toBe(true);
    expect(fs.readFileSync(alphaPath)).toEqual(bufAlpha);
    expect(fs.existsSync(betaPath)).toBe(true);
    expect(fs.readFileSync(betaPath)).toEqual(bufBeta);
    expect(await db.getEventAttachmentBlobs(created.id)).toEqual([
      { fileName: 'alpha.bin', data: bufAlpha },
      { fileName: 'beta.bin', data: bufBeta }
    ]);
  });

  it('sanitizes traversal attachment filenames, rejects >2MB single / >3 attachments and missing content, and enforces adminPassword on /api/events*', async () => {
    await db.updateSettings({ adminPassword: 'secret123' });
    const eventAttachmentsDir = path.join(tmpDir, 'event-attachments');

    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      eventAttachmentsDir
    });

    // 1. Remote access without adminPassword -> 401
    const remoteGet = await server.fastify.inject({
      method: 'GET',
      url: '/api/events',
      remoteAddress: '203.0.113.10'
    });
    expect(remoteGet.statusCode).toBe(401);

    const remotePost = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      remoteAddress: '203.0.113.10',
      payload: { content: 'Test', eventAt: Date.now() + 60_000 }
    });
    expect(remotePost.statusCode).toBe(401);

    // 2. Missing content -> 400
    const missingContentRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        title: 'Không có nội dung',
        content: '   ',
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000
      }
    });
    expect(missingContentRes.statusCode).toBe(400);

    // 3. Explicit whitespace-only creatorName -> 400
    const whitespaceCreatorRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Nội dung hợp lệ',
        creatorName: '   ',
        eventAt: Date.now() + 60_000
      }
    });
    expect(whitespaceCreatorRes.statusCode).toBe(400);

    // 4. Specific scope with empty targetThreadIds -> 400
    const missingTargetsRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Nội dung hợp lệ',
        creatorName: 'Admin',
        targetScope: 'specific',
        targetThreadIds: [],
        eventAt: Date.now() + 60_000
      }
    });
    expect(missingTargetsRes.statusCode).toBe(400);

    // 5. > 2 MB upload -> 400 and leaves zero events / zero files on disk
    const oversizedBytes = Buffer.alloc(2 * 1024 * 1024 + 1, 0x41);
    const oversizedRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Tệp quá lớn',
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000,
        uploads: [
          {
            fileName: 'too-big.bin',
            base64Data: oversizedBytes.toString('base64')
          }
        ]
      }
    });
    expect(oversizedRes.statusCode).toBe(400);
    expect(await db.listScheduledEvents()).toHaveLength(0);
    expect(fs.existsSync(eventAttachmentsDir)).toBe(false);

    // 6. > 3 attachments -> 400
    const fourUploads = Array.from({ length: 4 }, (_, i) => ({
      fileName: `f${i}.txt`,
      base64Data: Buffer.from(`file-${i}`).toString('base64')
    }));
    const tooManyRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Quá nhiều tệp',
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000,
        uploads: fourUploads
      }
    });
    expect(tooManyRes.statusCode).toBe(400);

    // 7. Path traversal filename sanitization inside <eventAttachmentsDir>/<id>/ (max 3 per event)
    const traversalRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Kiểm tra bảo mật tên tệp',
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000,
        uploads: [
          {
            fileName: '../../evil.txt',
            base64Data: Buffer.from('evil-content').toString('base64')
          },
          {
            fileName: '..\\..\\nested\\..hidden?.txt',
            base64Data: Buffer.from('win-content').toString('base64')
          },
          {
            fileName: '...',
            base64Data: Buffer.from('dots-content').toString('base64')
          }
        ]
      }
    });

    expect(traversalRes.statusCode).toBe(201);
    const sanitizedEvent = traversalRes.json().event;
    const expectedDir = path.resolve(eventAttachmentsDir, String(sanitizedEvent.id));
    expect(sanitizedEvent.attachments).toHaveLength(3);

    for (const att of sanitizedEvent.attachments as Array<{ filePath: string; originalName: string }>) {
      const resolvedFile = path.resolve(att.filePath);
      expect(resolvedFile.startsWith(expectedDir + path.sep)).toBe(true);
      expect(path.dirname(resolvedFile)).toBe(expectedDir);
      expect(fs.existsSync(resolvedFile)).toBe(true);
    }
    expect(path.basename(sanitizedEvent.attachments[0].filePath)).toBe('evil.txt');
    expect(path.basename(sanitizedEvent.attachments[1].filePath)).toBe('hidden_.txt');
    expect(path.basename(sanitizedEvent.attachments[2].filePath)).toMatch(/^attachment-.*\.bin$/);
    expect(fs.existsSync(path.resolve(eventAttachmentsDir, 'evil.txt'))).toBe(false);
    expect(fs.existsSync(path.resolve(tmpDir, 'evil.txt'))).toBe(false);

    const traversalRes2 = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Kiểm tra tên tệp dấu chấm và khoảng trắng',
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000,
        uploads: [
          {
            fileName: ' . .hidden ',
            base64Data: Buffer.from('space-dot-content').toString('base64')
          }
        ]
      }
    });
    expect(traversalRes2.statusCode).toBe(201);
    expect(path.basename(traversalRes2.json().event.attachments[0].filePath)).toBe('hidden');

    // 8. send-now without eventScheduler returns 503
    const sendNowNoSched = await server.fastify.inject({
      method: 'POST',
      url: `/api/events/${sanitizedEvent.id}/send-now`
    });
    expect(sendNowNoSched.statusCode).toBe(503);

    // 9. DELETE without eventScheduler still deletes DB row and disk dir
    const delNoSched = await server.fastify.inject({
      method: 'DELETE',
      url: `/api/events/${sanitizedEvent.id}`
    });
    expect(delNoSched.statusCode).toBe(200);
    expect(fs.existsSync(expectedDir)).toBe(false);
    await server.fastify.inject({
      method: 'DELETE',
      url: `/api/events/${traversalRes2.json().event.id}`
    });
    expect(await db.listScheduledEvents()).toHaveLength(0);
  });

  it('persists eventCommandsEnabled and eventTemplate and clamps eventInterGroupDelayMs in PUT /api/settings', async () => {
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool
    });

    // Empty eventTemplate rejected with 400
    const badTemplateRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { eventTemplate: '   ' }
    });
    expect(badTemplateRes.statusCode).toBe(400);

    // Lower clamp (500 -> 1000) + persist eventCommandsEnabled & eventTemplate
    const lowRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: {
        eventCommandsEnabled: false,
        eventTemplate: '[SỰ KIỆN] {{creator}}: {{content}}',
        eventInterGroupDelayMs: 500
      }
    });
    expect(lowRes.statusCode).toBe(200);
    expect(lowRes.json().settings.eventCommandsEnabled).toBe(false);
    expect(lowRes.json().settings.eventTemplate).toBe('[SỰ KIỆN] {{creator}}: {{content}}');
    expect(lowRes.json().settings.eventInterGroupDelayMs).toBe(1000);

    // Upper clamp (99999 -> 15000)
    const highRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: {
        eventInterGroupDelayMs: 99999
      }
    });
    expect(highRes.statusCode).toBe(200);
    expect(highRes.json().settings.eventInterGroupDelayMs).toBe(15000);

    // Persisted on GET /api/settings
    const getRes = await server.fastify.inject({ method: 'GET', url: '/api/settings' });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().settings.eventCommandsEnabled).toBe(false);
    expect(getRes.json().settings.eventTemplate).toBe('[SỰ KIỆN] {{creator}}: {{content}}');
    expect(getRes.json().settings.eventInterGroupDelayMs).toBe(15000);
  });

  it('marks immediate one-time events as failed (never stuck running) when sendEventNow fails, throws, or scheduler is missing', async () => {
    const eventAttachmentsDir = path.join(tmpDir, 'event-attachments');
    let nextCallBehavior: 'return_error' | 'throw' = 'return_error';

    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      eventAttachmentsDir,
      eventScheduler: {
        runTickNow: async () => undefined,
        sendEventNow: async () => {
          if (nextCallBehavior === 'throw') {
            throw new Error('MQTT transport disconnected');
          }
          return {
            ok: false,
            sentCount: 0,
            failedCount: 0,
            error: 'Phiên Messenger chưa sẵn sàng'
          };
        },
        deleteEventWithFiles: async (id) => (await db.deleteScheduledEvent(id)) !== null
      }
    });

    // 1. sendEventNow returns { ok: false, error } without updating DB
    const failReturnRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Gửi ngay khi chưa đăng nhập',
        creatorName: 'Admin',
        recurrence: 'once',
        sendImmediately: true
      }
    });
    expect(failReturnRes.statusCode).toBe(201);
    expect(failReturnRes.json().sendResult).toEqual({
      ok: false,
      sentCount: 0,
      failedCount: 0,
      error: 'Phiên Messenger chưa sẵn sàng'
    });
    expect(failReturnRes.json().event.status).toBe('failed');
    expect(failReturnRes.json().event.enabled).toBe(false);
    expect(failReturnRes.json().event.nextRunAt).toBeNull();
    expect(failReturnRes.json().event.lastError).toBe('Phiên Messenger chưa sẵn sàng');
    expect((await db.getScheduledEvent(failReturnRes.json().event.id))?.status).toBe('failed');

    // 2. sendEventNow throws synchronously/async
    nextCallBehavior = 'throw';
    const throwRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Gửi ngay gặp lỗi ngoại lệ',
        creatorName: 'Admin',
        recurrence: 'once',
        sendImmediately: true
      }
    });
    expect(throwRes.statusCode).toBe(201);
    expect(throwRes.json().sendResult).toEqual({
      ok: false,
      sentCount: 0,
      failedCount: 0,
      error: 'MQTT transport disconnected'
    });
    expect(throwRes.json().event.status).toBe('failed');
    expect(throwRes.json().event.enabled).toBe(false);
    expect(throwRes.json().event.nextRunAt).toBeNull();
    expect(throwRes.json().event.lastError).toBe('MQTT transport disconnected');

    // 3. No eventScheduler wired when sendImmediately: true, recurrence: 'once'
    await server.close();
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      eventAttachmentsDir
    });

    const noSchedulerRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Gửi ngay khi thiếu bộ lập lịch',
        creatorName: 'Admin',
        recurrence: 'once',
        sendImmediately: true
      }
    });
    expect(noSchedulerRes.statusCode).toBe(201);
    expect(noSchedulerRes.json().event.status).toBe('failed');
    expect(noSchedulerRes.json().event.enabled).toBe(false);
    expect(noSchedulerRes.json().event.nextRunAt).toBeNull();
    expect(noSchedulerRes.json().event.lastError).toBe('Bộ lập lịch sự kiện chưa sẵn sàng');
  });

  it('tolerates transient fs.rmSync errors in removeEventAttachmentDir during DELETE without skipping DB deletion or response', async () => {
    const eventAttachmentsDir = path.join(tmpDir, 'event-attachments');
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      eventAttachmentsDir
    });

    const createRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Sự kiện có tệp đính kèm',
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000,
        uploads: [
          {
            fileName: 'locked.txt',
            base64Data: Buffer.from('locked').toString('base64')
          }
        ]
      }
    });
    expect(createRes.statusCode).toBe(201);
    const eventId = createRes.json().event.id as number;

    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    });

    try {
      const delRes = await server.fastify.inject({
        method: 'DELETE',
        url: `/api/events/${eventId}`
      });
      expect(delRes.statusCode).toBe(200);
      expect(delRes.json()).toEqual({ ok: true, removedId: eventId });
      expect(await db.getScheduledEvent(eventId)).toBeNull();
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('scopes 8 MB bodyLimit to event upload routes while enforcing 16 KB on /api/auth/verify and default 1 MB elsewhere', async () => {
    const eventAttachmentsDir = path.join(tmpDir, 'event-attachments');
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      eventAttachmentsDir
    });

    // 1. > 16 KB payload to POST /api/auth/verify -> 413
    const oversizedAuthRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/auth/verify',
      remoteAddress: '203.0.113.10',
      payload: { password: 'a'.repeat(20 * 1024) }
    });
    expect(oversizedAuthRes.statusCode).toBe(413);

    // 2. > 1 MB payload to a non-event route hits global 1 MB limit -> 413
    const oversizedNonEventRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { eventTemplate: 'x'.repeat(1.2 * 1024 * 1024) }
    });
    expect(oversizedNonEventRes.statusCode).toBe(413);

    // 3. > 1.5 MB base64 attachment (<= 2 MB) to POST /api/events -> 201
    const largeBytes = Buffer.alloc(1.5 * 1024 * 1024, 0x42);
    const largeBase64 = largeBytes.toString('base64');
    const createLargeRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'Sự kiện đính kèm tệp > 1.5 MB',
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000,
        uploads: [{ fileName: 'large-create.bin', base64Data: largeBase64 }]
      }
    });
    expect(createLargeRes.statusCode).toBe(201);
    const createdId = createLargeRes.json().event.id as number;
    expect(createLargeRes.json().event.attachments).toHaveLength(1);

    // 4. > 1.5 MB base64 attachment (<= 2 MB) to PUT /api/events/:id -> 200
    const updateLargeRes = await server.fastify.inject({
      method: 'PUT',
      url: `/api/events/${createdId}`,
      payload: {
        content: 'Cập nhật sự kiện đính kèm tệp > 1.5 MB',
        keepAttachmentPaths: [],
        uploads: [{ fileName: 'large-update.bin', base64Data: largeBase64 }]
      }
    });
    expect(updateLargeRes.statusCode).toBe(200);
    expect(updateLargeRes.json().event.attachments).toHaveLength(1);
    expect(updateLargeRes.json().event.attachments[0].originalName).toBe('large-update.bin');

    // 5. > 8 MB payload to POST /api/events -> 413
    const overBodyLimitRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/events',
      payload: {
        content: 'x'.repeat(8.5 * 1024 * 1024),
        creatorName: 'Admin',
        eventAt: Date.now() + 60_000
      }
    });
    expect(overBodyLimitRes.statusCode).toBe(413);
  });

  it('reports scan discoveredCount/groupCount on POST /api/groups/scan and clears only unmonitored groups via DELETE /api/groups/unmonitored', async () => {
    const discoveryWithSummary = {
      ...groupDiscovery,
      getLastScanSummary: () => ({ discoveredCount: 2, groupCount: 1 })
    };
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery: discoveryWithSummary,
      watcherPool
    });

    const scanRes = await server.fastify.inject({ method: 'POST', url: '/api/groups/scan' });
    expect(scanRes.statusCode).toBe(200);
    expect(scanRes.json().discoveredCount).toBe(2);
    expect(scanRes.json().groupCount).toBe(1);

    // Enable monitoring on g-100, leave g-200 unmonitored
    await server.fastify.inject({
      method: 'PATCH',
      url: '/api/groups/g-100',
      payload: { isMonitored: true }
    });

    const delRes = await server.fastify.inject({
      method: 'DELETE',
      url: '/api/groups/unmonitored'
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().removedCount).toBe(1);
    expect(delRes.json().groups.map((g: { threadId: string }) => g.threadId)).toEqual(['g-100']);
  });

  it('updates per-group antiUnsendEnabled and botCommandsEnabled via PATCH /api/groups/:threadId without needless tab resync', async () => {
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool
    });

    await server.fastify.inject({ method: 'POST', url: '/api/groups/scan' });
    vi.mocked(watcherPool.syncTabs).mockClear();

    const featRes = await server.fastify.inject({
      method: 'PATCH',
      url: '/api/groups/g-100',
      payload: { antiUnsendEnabled: false, botCommandsEnabled: true }
    });
    expect(featRes.statusCode).toBe(200);
    expect(featRes.json().group).toMatchObject({
      threadId: 'g-100',
      isMonitored: false,
      antiUnsendEnabled: false,
      botCommandsEnabled: true
    });
    // Feature-only patch should not trigger expensive syncTabs
    expect(watcherPool.syncTabs).not.toHaveBeenCalled();

    const emptyPatch = await server.fastify.inject({
      method: 'PATCH',
      url: '/api/groups/g-100',
      payload: {}
    });
    expect(emptyPatch.statusCode).toBe(400);
  });

  it('exposes sessionManager lastError and lastErrorAt in /api/overview, /api/session/start-headless, and state_updated WS events', async () => {
    const mockErrorSession = {
      ...sessionManager,
      getStatus: vi.fn(() => 'STOPPED' as const),
      getLastError: vi.fn(() => 'Connection refused (stop_listen)'),
      getLastErrorAt: vi.fn(() => 1_796_580_000_000),
      startHeadlessSession: vi.fn(async () => false)
    };

    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager: mockErrorSession,
      groupDiscovery,
      watcherPool
    });

    const ovRes = await server.fastify.inject({ method: 'GET', url: '/api/overview' });
    expect(ovRes.statusCode).toBe(200);
    expect(ovRes.json().lastError).toBe('Connection refused (stop_listen)');
    expect(ovRes.json().lastErrorAt).toBe(1_796_580_000_000);

    const startRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/start-headless',
      payload: {}
    });
    expect(startRes.statusCode).toBe(200);
    expect(startRes.json()).toMatchObject({
      ok: false,
      status: 'STOPPED',
      lastError: 'Connection refused (stop_listen)',
      lastErrorAt: 1_796_580_000_000
    });

    const address = await server.listen(0, '127.0.0.1');
    const port = Number(new URL(address).port);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const firstMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.once('message', (data) => {
        try {
          resolve(JSON.parse(String(data)) as Record<string, unknown>);
        } catch (e) {
          reject(e);
        }
      });
      ws.once('error', reject);
    });
    ws.close();

    expect(firstMsg).toMatchObject({
      type: 'state_updated',
      status: 'STOPPED',
      lastError: 'Connection refused (stop_listen)',
      lastErrorAt: 1_796_580_000_000
    });
  });

  it('accepts quickCookies and raw Cookie header string on POST /api/session/appstate', async () => {
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool
    });

    const quickRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/appstate',
      payload: {
        quickCookies: {
          cUser: '1000777666555',
          xs: 'xs_quick_token==',
          datr: 'datr_quick'
        }
      }
    });
    expect(quickRes.statusCode).toBe(200);
    expect(quickRes.json()).toMatchObject({
      ok: true,
      status: 'MONITORING',
      botSenderKey: '1000777666555',
      hasAppState: true
    });
    expect(db.getFbAppStateJson()).toContain('xs_quick_token==');
    expect(db.getFbAppStateJson()).toContain('datr_quick');

    const badQuickRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/appstate',
      payload: {
        quickCookies: { cUser: 'invalid-uid', xs: 'xs_val' }
      }
    });
    expect(badQuickRes.statusCode).toBe(400);
    expect(String(badQuickRes.json().error)).toMatch(/c_user/);

    const nonObjectQuickRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/appstate',
      payload: {
        quickCookies: 'bad'
      }
    });
    expect(nonObjectQuickRes.statusCode).toBe(400);
    expect(String(nonObjectQuickRes.json().error).length).toBeGreaterThan(0);

    const arrayQuickRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/appstate',
      payload: {
        quickCookies: ['not-an-object']
      }
    });
    expect(arrayQuickRes.statusCode).toBe(400);

    const headerRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/appstate',
      payload: {
        appStateJson: 'Cookie: c_user=1000444333222; xs=44%3Aheader_xs=='
      }
    });
    expect(headerRes.statusCode).toBe(200);
    expect(headerRes.json().botSenderKey).toBe('1000444333222');
    expect(db.getFbAppStateJson()).toContain('44%3Aheader_xs==');
  });

  it('handles POST /api/session/credentials with 200 + broadcasts on success, 400 without broadcasts on failure, adminPassword protection, and zero password leakage (Review Focus #4)', async () => {
    const rawPassword = '  MySecret#Pass!2026  ';
    const rawEmail = 'clone@example.com';
    const adminPassword = 'admin-secret-cred-test';
    await db.updateSettings({ adminPassword });

    const connectCredsMock = vi.fn<
      (creds: { email: string; password: string }) => Promise<MessengerApiClient>
    >();
    const realSessionManager = new SessionManager({
      db,
      transport: {
        connect: vi.fn(async () => createFakeMessengerClient('1000111000111', 'Old Bot')),
        connectWithCredentials: connectCredsMock
      }
    });

    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager: realSessionManager,
      groupDiscovery,
      watcherPool,
      allowCredentialLogin: true
    });

    const address = await server.listen(0, '127.0.0.1');
    const port = Number(new URL(address).port);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const wsEvents: WsServerEvent[] = [];
    ws.on('message', (raw: WebSocket.RawData) => {
      wsEvents.push(JSON.parse(raw.toString()) as WsServerEvent);
    });

    try {
      // Wait for initial WS state_updated snapshot, then clear to observe only subsequent broadcasts
      await vi.waitFor(() => {
        expect(wsEvents.some((e) => e.type === 'state_updated')).toBe(true);
      });
      wsEvents.length = 0;

      // Protected by adminPassword from external IPs
      const unauthCredRes = await server.fastify.inject({
        method: 'POST',
        url: '/api/session/credentials',
        remoteAddress: '203.0.113.10',
        payload: { email: rawEmail, password: rawPassword }
      });
      expect(unauthCredRes.statusCode).toBe(401);
      expect(connectCredsMock).not.toHaveBeenCalled();

      // Validation errors -> 400, no syncTabs, no WS broadcasts
      const missingEmailRes = await server.fastify.inject({
        method: 'POST',
        url: '/api/session/credentials',
        payload: { email: '  ', password: rawPassword }
      });
      expect(missingEmailRes.statusCode).toBe(400);

      const missingPasswordRes = await server.fastify.inject({
        method: 'POST',
        url: '/api/session/credentials',
        payload: { email: rawEmail, password: '' }
      });
      expect(missingPasswordRes.statusCode).toBe(400);
      expect(watcherPool.syncTabs).not.toHaveBeenCalled();
      expect(wsEvents).toHaveLength(0);

      // Oversized payload > 16 KB -> 413
      const oversizedRes = await server.fastify.inject({
        method: 'POST',
        url: '/api/session/credentials',
        payload: { email: rawEmail, password: 'x'.repeat(20 * 1024) }
      });
      expect(oversizedRes.statusCode).toBe(413);

      // Failed FB login -> 400, no syncTabs, no WS broadcasts, password + email redacted even if upstream echoed them
      connectCredsMock.mockRejectedValueOnce(
        new Error(`Wrong password / email (${rawPassword}) for ${rawEmail} [${rawPassword.trim()}]`)
      );
      const failRes = await server.fastify.inject({
        method: 'POST',
        url: '/api/session/credentials',
        payload: { email: `  ${rawEmail}  `, password: rawPassword }
      });
      expect(failRes.statusCode).toBe(400);
      expect(connectCredsMock).toHaveBeenCalledWith({
        email: rawEmail,
        password: rawPassword
      });
      expect(watcherPool.syncTabs).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(wsEvents).toHaveLength(0);

      const serializedFail = JSON.stringify(failRes.json());
      expect(serializedFail).not.toContain(rawPassword);
      expect(serializedFail).not.toContain(rawPassword.trim());
      expect(serializedFail).not.toContain(rawEmail);
      expect(serializedFail).toContain('[REDACTED]');
      expect(realSessionManager.getLastError()).toBeNull();
      expect(db.getFbAppStateJson()).not.toContain(rawPassword);
      expect(db.getFbAppStateJson()).not.toContain(rawPassword.trim());
      expect(JSON.stringify(db.getSettings())).not.toContain(rawPassword.trim());

      // Successful FB login -> 200, syncTabs called, WS state_updated & groups_updated emitted, zero secret leakage
      connectCredsMock.mockResolvedValueOnce(
        createFakeMessengerClient('1000999111222', 'Bot Đăng Nhập Trực Tiếp')
      );
      const okRes = await server.fastify.inject({
        method: 'POST',
        url: '/api/session/credentials',
        payload: { email: `  ${rawEmail}  `, password: rawPassword }
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toEqual({
        ok: true,
        status: 'MONITORING',
        botName: 'Bot Đăng Nhập Trực Tiếp',
        botSenderKey: '1000999111222',
        hasAppState: true,
        lastError: null,
        lastErrorAt: null
      });
      expect(watcherPool.syncTabs).toHaveBeenCalledTimes(1);

      await vi.waitFor(() => {
        expect(wsEvents.some((e) => e.type === 'state_updated' && e.status === 'MONITORING')).toBe(
          true
        );
        expect(wsEvents.some((e) => e.type === 'groups_updated')).toBe(true);
      });

      for (const serialized of [
        JSON.stringify(okRes.json()),
        JSON.stringify(wsEvents),
        db.getFbAppStateJson(),
        JSON.stringify(db.getSettings())
      ]) {
        expect(serialized).not.toContain(rawPassword);
        expect(serialized).not.toContain(rawPassword.trim());
        expect(serialized).not.toContain(rawEmail);
      }
      expect(JSON.stringify(okRes.json())).not.toContain('refreshed_xs_secret');
      expect(JSON.stringify(wsEvents)).not.toContain('refreshed_xs_secret');
    } finally {
      ws.terminate();
      await realSessionManager.stop();
    }
  });

  it('returns 400 on POST /api/session/credentials when allowCredentialLogin is true but sessionManager does not support it', async () => {
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      allowCredentialLogin: true
    });

    const res = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/credentials',
      payload: { email: 'user@example.com', password: 'secret' }
    });
    expect(res.statusCode).toBe(400);
    expect(String(res.json().error)).toContain('chưa hỗ trợ');
    expect(watcherPool.syncTabs).not.toHaveBeenCalled();
  });

  it('hardens auth: disables credentials login by default, enforces loopback-only browser-login, one-time WS tickets, and rate limits /api/auth/verify', async () => {
    const startBrowserLogin = vi.fn(async () => true);
    const cancelBrowserLogin = vi.fn();
    await db.updateSettings({ adminPassword: 'strong-admin-password' });

    const localSession: SessionController = {
      ...sessionManager,
      getBrowserLoginStage: () => 'waiting_login',
      startLocalBrowserLogin: startBrowserLogin,
      cancelLocalBrowserLogin: cancelBrowserLogin
    };

    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager: localSession,
      groupDiscovery,
      watcherPool,
      canUseLocalBrowserLogin: true
    });

    // 1. Credentials endpoint disabled by default -> 403
    const credRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/credentials',
      payload: { email: 'a@b.com', password: 'pw' }
    });
    expect(credRes.statusCode).toBe(403);

    // 2. Overview exposes feature flags cleanly without leaking password or hash
    const overviewRes = await server.fastify.inject({ method: 'GET', url: '/api/overview' });
    expect(overviewRes.statusCode).toBe(200);
    const overviewJson = overviewRes.json();
    expect(overviewJson.canUseLocalBrowserLogin).toBe(true);
    expect(overviewJson.allowCredentialLogin).toBe(false);
    expect(overviewJson.browserLoginStage).toBe('waiting_login');
    expect(JSON.stringify(overviewJson)).not.toContain('strong-admin-password');
    expect(JSON.stringify(overviewJson)).not.toContain('scrypt$');

    // 3. Remote authenticated session CANNOT open local GUI browser -> 403
    const loginRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/auth/verify',
      remoteAddress: '203.0.113.50',
      payload: { password: 'strong-admin-password' }
    });
    expect(loginRes.statusCode).toBe(200);
    const cookiePair = String(loginRes.headers['set-cookie'] ?? '').split(';')[0]!;

    const remoteBrowserRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/browser-login',
      remoteAddress: '203.0.113.50',
      headers: { cookie: cookiePair }
    });
    expect(remoteBrowserRes.statusCode).toBe(403);
    expect(startBrowserLogin).not.toHaveBeenCalled();

    const remoteCancelRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/browser-login/cancel',
      remoteAddress: '203.0.113.50',
      headers: { cookie: cookiePair }
    });
    expect(remoteCancelRes.statusCode).toBe(403);
    expect(cancelBrowserLogin).not.toHaveBeenCalled();

    // 4. Loopback browser-login and cancel succeed
    const localBrowserRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/browser-login'
    });
    expect(localBrowserRes.statusCode).toBe(200);
    expect(startBrowserLogin).toHaveBeenCalledTimes(1);

    // 5. One-time WS ticket works once and rejects reuse
    const ticketRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/auth/ws-ticket',
      remoteAddress: '203.0.113.50',
      headers: { cookie: cookiePair }
    });
    expect(ticketRes.statusCode).toBe(200);
    const { ticket } = ticketRes.json() as { ticket: string };
    const ticketWs = await server.fastify.injectWS(`/ws?ticket=${encodeURIComponent(ticket)}`, {
      socket: { remoteAddress: '203.0.113.50' } as never
    });
    ticketWs.terminate();

    await expect(
      server.fastify.injectWS(`/ws?ticket=${encodeURIComponent(ticket)}`, {
        socket: { remoteAddress: '203.0.113.50' } as never
      })
    ).rejects.toThrow(/401/);

    // 6. Rate limit after 5 failed /api/auth/verify attempts from same IP -> 429
    for (let i = 0; i < 5; i += 1) {
      const badRes = await server.fastify.inject({
        method: 'POST',
        url: '/api/auth/verify',
        remoteAddress: '198.51.100.77',
        payload: { password: 'wrong' }
      });
      expect(badRes.statusCode).toBe(401);
    }
    const blockedRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/auth/verify',
      remoteAddress: '198.51.100.77',
      payload: { password: 'strong-admin-password' }
    });
    expect(blockedRes.statusCode).toBe(429);
    expect(Number(blockedRes.headers['retry-after'])).toBeGreaterThan(0);

    // 7. Logout revokes session cookie
    const logoutRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/auth/logout',
      remoteAddress: '203.0.113.50',
      headers: { cookie: cookiePair }
    });
    expect(logoutRes.statusCode).toBe(200);
    const afterLogout = await server.fastify.inject({
      method: 'GET',
      url: '/api/overview',
      remoteAddress: '203.0.113.50',
      headers: { cookie: cookiePair }
    });
    expect(afterLogout.statusCode).toBe(401);
  });

  it('toggles autoTranslateEnabled via PATCH /api/groups/:threadId', async () => {
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool
    });

    await db.upsertGroups([
      {
        threadId: 'g-translate-1',
        threadUrl: 'https://www.messenger.com/t/g-translate-1',
        name: 'Nhóm Dịch',
        avatarUrl: null
      }
    ]);

    const enableRes = await server.fastify.inject({
      method: 'PATCH',
      url: '/api/groups/g-translate-1',
      payload: { autoTranslateEnabled: true }
    });
    expect(enableRes.statusCode).toBe(200);
    expect(enableRes.json().group.autoTranslateEnabled).toBe(true);
    expect(watcherPool.syncTabs).not.toHaveBeenCalled();

    const disableRes = await server.fastify.inject({
      method: 'PATCH',
      url: '/api/groups/g-translate-1',
      payload: { autoTranslateEnabled: false }
    });
    expect(disableRes.statusCode).toBe(200);
    expect(disableRes.json().group.autoTranslateEnabled).toBe(false);
  });

  it('manages Gemini API key status without leaking plaintext and falls back to env on clear', async () => {
    const dbKey = 'AIzaSyTestDbSecretKey123456';
    const envKey = 'AIzaSyTestEnvSecretKey987654';

    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool,
      envGeminiApiKey: envKey
    });

    const initialGet = await server.fastify.inject({ method: 'GET', url: '/api/settings' });
    expect(initialGet.statusCode).toBe(200);
    expect(initialGet.json().hasGeminiApiKey).toBe(true);
    expect(initialGet.json().geminiApiKeySource).toBe('env');
    expect(JSON.stringify(initialGet.json())).not.toContain(envKey);

    const putKeyRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { geminiApiKey: `  ${dbKey}  ` }
    });
    expect(putKeyRes.statusCode).toBe(200);
    expect(putKeyRes.json().hasGeminiApiKey).toBe(true);
    expect(putKeyRes.json().geminiApiKeySource).toBe('db');
    expect(JSON.stringify(putKeyRes.json())).not.toContain(dbKey);
    expect(db.getGeminiApiKey()).toBe(dbKey);

    const getWithDbKey = await server.fastify.inject({ method: 'GET', url: '/api/settings' });
    expect(getWithDbKey.statusCode).toBe(200);
    expect(getWithDbKey.json().hasGeminiApiKey).toBe(true);
    expect(getWithDbKey.json().geminiApiKeySource).toBe('db');
    expect(JSON.stringify(getWithDbKey.json())).not.toContain(dbKey);

    const clearToEnvRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { clearGeminiApiKey: true }
    });
    expect(clearToEnvRes.statusCode).toBe(200);
    expect(clearToEnvRes.json().hasGeminiApiKey).toBe(true);
    expect(clearToEnvRes.json().geminiApiKeySource).toBe('env');
    expect(db.hasGeminiApiKey()).toBe(false);

    await server.close();
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool
    });

    const getNoneRes = await server.fastify.inject({ method: 'GET', url: '/api/settings' });
    expect(getNoneRes.statusCode).toBe(200);
    expect(getNoneRes.json().hasGeminiApiKey).toBe(false);
    expect(getNoneRes.json().geminiApiKeySource).toBe('none');
  });

  it('validates and clamps translation settings in PUT /api/settings', async () => {
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool
    });

    const badTemplateRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { translateTemplate: '   ' }
    });
    expect(badTemplateRes.statusCode).toBe(400);
    expect(badTemplateRes.json().error).toBe('Mẫu tin nhắn dịch không được để trống');

    const badModelRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { translateModel: '   ' }
    });
    expect(badModelRes.statusCode).toBe(400);
    expect(badModelRes.json().error).toBe('Tên model dịch không được để trống');

    const clampLowRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: {
        translateContextCount: -5,
        translateModel: '  gemini-2.5-flash  ',
        translateTemplate: '  [Dịch] {{translation}}  '
      }
    });
    expect(clampLowRes.statusCode).toBe(200);
    expect(clampLowRes.json().settings.translateContextCount).toBe(0);
    expect(clampLowRes.json().settings.translateModel).toBe('gemini-2.5-flash');
    expect(clampLowRes.json().settings.translateTemplate).toBe('[Dịch] {{translation}}');

    const clampHighRes = await server.fastify.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { translateContextCount: 99 }
    });
    expect(clampHighRes.statusCode).toBe(200);
    expect(clampHighRes.json().settings.translateContextCount).toBe(20);
  });
});
