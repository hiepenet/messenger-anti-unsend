import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import v8 from 'node:v8';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  WindowsShell,
  buildStartupRegistryArgs,
  findAppBrowserExecutable,
} from '../../src/desktop/windows-shell.js';

async function removeDirSafe(dirPath: string): Promise<void> {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    v8.setFlagsFromString('--expose_gc');
    const gc = vm.runInNewContext('gc') as () => void;
    gc();
    await new Promise((r) => setTimeout(r, 40));
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

describe('findAppBrowserExecutable', () => {
  it('prefers Google Chrome over Microsoft Edge from standard Windows paths, falling back to Edge', () => {
    const checkedChromeFirst: string[] = [];
    const chromeResult = findAppBrowserExecutable(undefined, (candidate) => {
      checkedChromeFirst.push(candidate);
      return (
        candidate.toLowerCase().endsWith('\\google\\chrome\\application\\chrome.exe') ||
        candidate.toLowerCase().endsWith('\\microsoft\\edge\\application\\msedge.exe')
      );
    });

    expect(chromeResult?.toLowerCase()).toContain('\\google\\chrome\\application\\chrome.exe');
    expect(checkedChromeFirst[0]?.toLowerCase()).toContain('\\google\\chrome\\application\\chrome.exe');

    const checkedFallback: string[] = [];
    const edgeResult = findAppBrowserExecutable(undefined, (candidate) => {
      checkedFallback.push(candidate);
      return candidate.toLowerCase().endsWith('\\microsoft\\edge\\application\\msedge.exe');
    });

    expect(edgeResult?.toLowerCase()).toContain('\\microsoft\\edge\\application\\msedge.exe');
    expect(
      checkedFallback.some((p) => p.toLowerCase().endsWith('\\google\\chrome\\application\\chrome.exe'))
    ).toBe(true);
  });

  it('selects the first existing executable from custom candidates', () => {
    const candidates = [
      'C:\\NonExistent\\msedge.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    ];

    const result = findAppBrowserExecutable(
      candidates,
      (p) => p === 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    );

    expect(result).toBe('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  });

  it('returns null when no candidate executable exists', () => {
    const result = findAppBrowserExecutable(undefined, () => false);
    expect(result).toBeNull();
  });
});

describe('buildStartupRegistryArgs', () => {
  const launcherPath = 'D:\\messenger-anti-unsend\\scripts\\start-windows.bat';

  it('returns exact reg.exe add arguments when enable is true', () => {
    expect(buildStartupRegistryArgs(true, launcherPath)).toEqual([
      'add',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '/v',
      'MessengerAntiUnsend',
      '/t',
      'REG_SZ',
      '/d',
      '"D:\\messenger-anti-unsend\\scripts\\start-windows.bat"',
      '/f',
    ]);
  });

  it('uses silent wscript.exe launcher args when launcherPath is a .vbs script', () => {
    const vbsPath = 'D:\\messenger-anti-unsend\\scripts\\start-windows-hidden.vbs';
    expect(buildStartupRegistryArgs(true, vbsPath)).toEqual([
      'add',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '/v',
      'MessengerAntiUnsend',
      '/t',
      'REG_SZ',
      '/d',
      'wscript.exe //B //NoLogo "D:\\messenger-anti-unsend\\scripts\\start-windows-hidden.vbs"',
      '/f',
    ]);
  });

  it('returns exact reg.exe delete arguments when enable is false', () => {
    expect(buildStartupRegistryArgs(false, launcherPath)).toEqual([
      'delete',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
      '/v',
      'MessengerAntiUnsend',
      '/f',
    ]);
  });
});

describe('WindowsShell', () => {
  it('spawns Edge/Chrome in detached --app=<url> mode when opening dashboard window', () => {
    const unref = vi.fn();
    const fakeChild = Object.assign(new EventEmitter(), { unref, killed: false, kill: vi.fn() });
    const spawnFn = vi.fn().mockReturnValue(fakeChild);

    const shell = new WindowsShell({
      findBrowserFn: () => 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      spawnFn: spawnFn as never,
    });

    shell.openDashboardWindow('http://127.0.0.1:3847');

    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(spawnFn).toHaveBeenCalledWith(
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      ['--app=http://127.0.0.1:3847'],
      expect.objectContaining({
        detached: true,
        stdio: 'ignore',
      })
    );
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it('falls back to Windows default URL opener when no Edge/Chrome executable is found', () => {
    const unref = vi.fn();
    const fakeChild = Object.assign(new EventEmitter(), { unref, killed: false, kill: vi.fn() });
    const spawnFn = vi.fn().mockReturnValue(fakeChild);

    const shell = new WindowsShell({
      findBrowserFn: () => null,
      spawnFn: spawnFn as never,
    });

    shell.openDashboardWindow('http://127.0.0.1:3847');

    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it('starts hidden PowerShell NotifyIcon tray, dispatches OPEN / TOGGLE_PAUSE / QUIT lines, and stops cleanly', () => {
    const stdout = new PassThrough();
    const kill = vi.fn();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdout,
      killed: false,
      kill: vi.fn(() => {
        fakeChild.killed = true;
        kill();
        return true;
      }),
    });
    const spawnFn = vi.fn().mockReturnValue(fakeChild);

    const shell = new WindowsShell({
      spawnFn: spawnFn as never,
    });

    const onOpenDashboard = vi.fn();
    const onTogglePause = vi.fn();
    const onQuit = vi.fn();

    const tray = shell.startSystemTray({
      onOpenDashboard,
      onTogglePause,
      onQuit,
    });

    expect(spawnFn).toHaveBeenCalledTimes(1);
    const [exe, args, opts] = spawnFn.mock.calls[0] as [string, string[], Record<string, unknown>];
    expect(exe.toLowerCase()).toContain('powershell');
    expect(args).toContain('-WindowStyle');
    expect(args).toContain('Hidden');
    expect(args.join(' ')).toContain('System.Windows.Forms.NotifyIcon');
    expect(opts.windowsHide).toBe(true);

    stdout.write('OPEN\r\n');
    stdout.write('TOGGLE_');
    stdout.write('PAUSE\nQUIT\r\n');

    expect(onOpenDashboard).toHaveBeenCalledTimes(1);
    expect(onTogglePause).toHaveBeenCalledTimes(1);
    expect(onQuit).toHaveBeenCalledTimes(1);

    tray.stop();
    tray.stop();
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('executes reg.exe to enable and disable Windows startup entry', async () => {
    const execFileFn = vi.fn(
      (
        _file: string,
        _args: readonly string[],
        cb: (error: Error | null, stdout: string, stderr: string) => void
      ) => {
        cb(null, 'The operation completed successfully.', '');
      }
    );

    const shell = new WindowsShell({ execFileFn });
    const batPath = 'D:\\messenger-anti-unsend\\scripts\\start-windows.bat';

    await shell.setRunOnWindowsStartup(true, batPath);
    expect(execFileFn).toHaveBeenNthCalledWith(
      1,
      'reg.exe',
      buildStartupRegistryArgs(true, batPath),
      expect.any(Function)
    );

    await shell.setRunOnWindowsStartup(false, batPath);
    expect(execFileFn).toHaveBeenNthCalledWith(
      2,
      'reg.exe',
      buildStartupRegistryArgs(false, batPath),
      expect.any(Function)
    );
  });

  it('rejects when reg.exe returns an unexpected error', async () => {
    const execFileFn = vi.fn(
      (
        _file: string,
        _args: readonly string[],
        cb: (error: Error | null, stdout: string, stderr: string) => void
      ) => {
        cb(new Error('Access is denied.'), '', 'ERROR: Access is denied.');
      }
    );

    const shell = new WindowsShell({ execFileFn });
    await expect(
      shell.setRunOnWindowsStartup(true, 'D:\\messenger-anti-unsend\\scripts\\start-windows.bat')
    ).rejects.toThrow('Access is denied.');
  });

  it('resolves cleanly when disabling startup and registry entry does not exist yet', async () => {
    const execFileFn = vi.fn(
      (
        _file: string,
        _args: readonly string[],
        cb: (error: Error | null, stdout: string, stderr: string) => void
      ) => {
        cb(
          new Error('Command failed: reg.exe'),
          '',
          'ERROR: The system was unable to find the specified registry key or value.'
        );
      }
    );

    const shell = new WindowsShell({ execFileFn });
    await expect(
      shell.setRunOnWindowsStartup(false, 'D:\\messenger-anti-unsend\\scripts\\start-windows.bat')
    ).resolves.toBeUndefined();
  });
});

describe('scripts/start-windows.bat', () => {
  it('exists, builds if dist/server/index.js is missing, and launches node dist/server/index.js', () => {
    const scriptPath = path.resolve(process.cwd(), 'scripts', 'start-windows.bat');
    expect(fs.existsSync(scriptPath)).toBe(true);

    const content = fs.readFileSync(scriptPath, 'utf8');
    expect(content).toMatch(/dist[\\/]server[\\/]index\.js/i);
    expect(content).toMatch(/npm\s+run\s+build/i);
    expect(content).toMatch(/node\s+"?dist[\\/]server[\\/]index\.js"?/i);
  });
});

describe('scripts/start-windows-hidden.vbs', () => {
  it('exists and launches start-windows.bat hidden with --background', () => {
    const vbsPath = path.resolve(process.cwd(), 'scripts', 'start-windows-hidden.vbs');
    expect(fs.existsSync(vbsPath)).toBe(true);

    const content = fs.readFileSync(vbsPath, 'utf8');
    expect(content).toContain('start-windows.bat');
    expect(content).toContain('--background');
    expect(content).toMatch(/\.Run\s+.*,\s*0\s*,\s*False/i);
  });
});

describe('render.yaml', () => {
  it('defines a free Node 22 Render web blueprint with /health and required envVars', () => {
    const blueprintPath = path.resolve(process.cwd(), 'render.yaml');
    expect(fs.existsSync(blueprintPath)).toBe(true);

    const content = fs.readFileSync(blueprintPath, 'utf8');
    expect(content).toContain('type: web');
    expect(content).toContain('name: messenger-anti-unsend');
    expect(content).toContain('runtime: node');
    expect(content).toContain('plan: free');
    expect(content).toContain('buildCommand: npm ci --include=dev && npm run build');
    expect(content).toContain('startCommand: npm start');
    expect(content).toContain('healthCheckPath: /health');
    for (const key of [
      'NODE_ENV',
      'NODE_VERSION',
      'TURSO_DATABASE_URL',
      'TURSO_AUTH_TOKEN',
      'ADMIN_PASSWORD',
      'FB_APPSTATE_JSON'
    ]) {
      expect(content).toContain(`key: ${key}`);
    }
  });
});

describe('startApplication bootstrapper (src/index.ts)', () => {
  it('wires database, server, tray, /health, async tray toggle, and shutdown cleanly in desktop mode', async () => {
    const os = await import('node:os');
    const { startApplication } = await import('../../src/index.js');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'au-boot-'));
    const openedUrls: string[] = [];
    let trayCallbacks: { onOpenDashboard(): void; onTogglePause(): void; onQuit(): void } | null = null;
    let trayStopped = false;

    const fakeShell = {
      openDashboardWindow: (url: string) => {
        openedUrls.push(url);
      },
      startSystemTray: (cbs: { onOpenDashboard(): void; onTogglePause(): void; onQuit(): void }) => {
        trayCallbacks = cbs;
        return {
          stop: () => {
            trayStopped = true;
          }
        };
      },
      setRunOnWindowsStartup: vi.fn().mockResolvedValue(undefined)
    };

    const app = await startApplication({
      dataDir: path.join(tmpRoot, 'data'),
      port: 0,
      headlessOnly: false,
      autoResumeSession: false,
      shell: fakeShell as never
    });

    try {
      expect(app.dashboardUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(openedUrls).toEqual([app.dashboardUrl]);
      expect(trayCallbacks).not.toBeNull();

      trayCallbacks!.onOpenDashboard();
      expect(openedUrls).toHaveLength(2);

      const healthRes = await fetch(`${app.dashboardUrl}/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({
        ok: true,
        status: 'STOPPED',
        storageMode: 'local',
        uptimeSec: expect.any(Number)
      });

      const res = await fetch(`${app.dashboardUrl}/api/overview`);
      expect(res.status).toBe(200);
      expect((await res.json()).storageMode).toBe('local');

      trayCallbacks!.onTogglePause();
      await vi.waitFor(async () => {
        const ov = await (await fetch(`${app.dashboardUrl}/api/overview`)).json();
        expect(ov.listeningEnabled).toBe(false);
      });

      trayCallbacks!.onTogglePause();
      await vi.waitFor(async () => {
        const ov = await (await fetch(`${app.dashboardUrl}/api/overview`)).json();
        expect(ov.listeningEnabled).toBe(true);
      });
    } finally {
      await app.shutdown();
      expect(trayStopped).toBe(true);
      await removeDirSafe(tmpRoot);
    }
  });

  it('binds 127.0.0.1 in headlessOnly mode when adminPassword is empty', async () => {
    const os = await import('node:os');
    const { startApplication } = await import('../../src/index.js');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'au-headless-bind-'));
    const app = await startApplication({
      dataDir: path.join(tmpRoot, 'data'),
      port: 0,
      headlessOnly: true,
      autoResumeSession: false
    });

    try {
      expect(app.boundHost).toBe('127.0.0.1');
    } finally {
      await app.shutdown();
      await removeDirSafe(tmpRoot);
    }
  });

  it('respects Render env precedence (RENDER=true, ADMIN_PASSWORD, PORT=0, DATA_DIR), skips desktop shell, and preserves existing DB password', async () => {
    const os = await import('node:os');
    const { startApplication } = await import('../../src/index.js');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'au-render-env-'));
    const renderDataDir = path.join(tmpRoot, 'render-data');
    const customDbPath = path.join(tmpRoot, 'custom-turso-local.db');
    const openWindowSpy = vi.fn();
    const startTraySpy = vi.fn();
    const fakeShell = {
      openDashboardWindow: openWindowSpy,
      startSystemTray: startTraySpy,
      setRunOnWindowsStartup: vi.fn().mockResolvedValue(undefined)
    };

    const app1 = await startApplication({
      env: {
        RENDER: 'true',
        DATA_DIR: renderDataDir,
        TURSO_DATABASE_URL: `file:${customDbPath}`,
        ADMIN_PASSWORD: 'render-secret-password',
        PORT: '0'
      },
      autoResumeSession: false,
      shell: fakeShell as never
    });

    try {
      expect(app1.boundHost).toBe('0.0.0.0');
      expect(openWindowSpy).not.toHaveBeenCalled();
      expect(startTraySpy).not.toHaveBeenCalled();
      expect(fs.existsSync(renderDataDir)).toBe(true);
      expect(fs.existsSync(customDbPath)).toBe(true);

      const healthRes = await fetch(`${app1.dashboardUrl}/health`, {
        headers: { origin: 'https://cron-job.org' }
      });
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({
        ok: true,
        status: 'STOPPED',
        storageMode: 'local'
      });

      const settingsRes = await fetch(`${app1.dashboardUrl}/api/settings`);
      expect(settingsRes.status).toBe(200);
      const settingsJson = await settingsRes.json();
      expect(settingsJson.hasAdminPassword).toBe(true);
      expect(settingsJson.settings.adminPassword).toBe('');

      const badAuth = await fetch(`${app1.dashboardUrl}/api/auth/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://my-app.onrender.com'
        },
        body: JSON.stringify({ password: 'wrong-password' })
      });
      expect(badAuth.status).toBe(401);

      const unauthRemoteOverview = await fetch(`${app1.dashboardUrl}/api/overview`, {
        headers: { origin: 'https://my-app.onrender.com' }
      });
      expect(unauthRemoteOverview.status).toBe(401);

      const goodAuth = await fetch(`${app1.dashboardUrl}/api/auth/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://my-app.onrender.com'
        },
        body: JSON.stringify({ password: 'render-secret-password' })
      });
      expect(goodAuth.status).toBe(200);
    } finally {
      await app1.shutdown();
    }

    // Second boot with a different ADMIN_PASSWORD must NOT overwrite the persisted DB password
    const app2 = await startApplication({
      env: {
        RENDER: 'true',
        DATA_DIR: renderDataDir,
        TURSO_DATABASE_URL: `file:${customDbPath}`,
        ADMIN_PASSWORD: 'different-env-password',
        PORT: '0'
      },
      autoResumeSession: false,
      shell: fakeShell as never
    });

    try {
      const verifyOld = await fetch(`${app2.dashboardUrl}/api/auth/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://my-app.onrender.com'
        },
        body: JSON.stringify({ password: 'render-secret-password' })
      });
      expect(verifyOld.status).toBe(200);

      const verifyNew = await fetch(`${app2.dashboardUrl}/api/auth/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://my-app.onrender.com'
        },
        body: JSON.stringify({ password: 'different-env-password' })
      });
      expect(verifyNew.status).toBe(401);
    } finally {
      await app2.shutdown();
      await removeDirSafe(tmpRoot);
    }
  });

  it('auto-resumes MQTT cleanly from base64 FB_APPSTATE_JSON with injected MessengerTransport', async () => {
    const os = await import('node:os');
    const { startApplication } = await import('../../src/index.js');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'au-env-mqtt-'));
    const secretXs = 'xs_render_env_secret_12345';
    const rawCookieEditor = JSON.stringify([
      { name: 'c_user', value: '1000888777666' },
      { name: 'xs', value: secretXs }
    ]);
    const b64AppState = Buffer.from(rawCookieEditor, 'utf8').toString('base64');

    const disconnectSpy = vi.fn(async () => undefined);
    const fakeClient = {
      getCurrentUserId: () => '1000888777666',
      getUserInfo: async (ids: string[]) =>
        Object.fromEntries(ids.map((id) => [id, { name: id === '1000888777666' ? 'Render Bot MQTT' : `User ${id}` }])),
      getThreadList: async () => [],
      sendMessage: async () => ({ messageId: 'mid.1' }),
      getAppState: () => [
        { key: 'c_user', value: '1000888777666', domain: '.facebook.com', path: '/' },
        { key: 'xs', value: secretXs, domain: '.facebook.com', path: '/' }
      ],
      listen: () => () => undefined,
      disconnect: disconnectSpy
    };
    const connectSpy = vi.fn(async () => fakeClient);

    const app = await startApplication({
      dataDir: path.join(tmpRoot, 'data'),
      env: {
        RENDER: 'true',
        PORT: '0',
        FB_APPSTATE_JSON: b64AppState
      },
      transport: { connect: connectSpy },
      minSendDelayMs: 0
    });

    try {
      await vi.waitFor(async () => {
        const health = await (await fetch(`${app.dashboardUrl}/health`)).json();
        expect(health.status).toBe('MONITORING');
      });

      expect(connectSpy).toHaveBeenCalledTimes(1);

      const overviewRes = await fetch(`${app.dashboardUrl}/api/overview`);
      const overview = await overviewRes.json();
      expect(overview).toMatchObject({
        status: 'MONITORING',
        botName: 'Render Bot MQTT',
        botSenderKey: '1000888777666',
        hasAppState: true
      });
      expect(JSON.stringify(overview)).not.toContain(secretXs);
    } finally {
      await app.shutdown();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      await removeDirSafe(tmpRoot);
    }
  });

  it('guards onRunOnStartupChange on non-Windows platforms so toggling runOnStartup succeeds without reg.exe', async () => {
    const os = await import('node:os');
    const { startApplication } = await import('../../src/index.js');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'au-linux-startup-'));
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const setStartupSpy = vi
      .spyOn(WindowsShell.prototype, 'setRunOnWindowsStartup')
      .mockRejectedValue(new Error('spawn reg.exe ENOENT'));

    try {
      const app = await startApplication({
        dataDir: path.join(tmpRoot, 'data'),
        port: 0,
        autoResumeSession: false
      });

      try {
        const res = await fetch(`${app.dashboardUrl}/api/settings`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runOnStartup: true })
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.settings.runOnStartup).toBe(true);
        expect(setStartupSpy).not.toHaveBeenCalled();
      } finally {
        await app.shutdown();
      }
    } finally {
      setStartupSpy.mockRestore();
      platformSpy.mockRestore();
      await removeDirSafe(tmpRoot);
    }
  });

  it('cleans up trayHandle and eventScheduler if startup throws before returning', async () => {
    const os = await import('node:os');
    const { startApplication } = await import('../../src/index.js');
    const { EventSchedulerService } = await import('../../src/core/event-scheduler.js');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'au-startup-err-'));
    const trayStopSpy = vi.fn();
    const schedulerStopSpy = vi.spyOn(EventSchedulerService.prototype, 'stop');

    const fakeShell = {
      openDashboardWindow: () => {
        throw new Error('Failed to launch dashboard window');
      },
      startSystemTray: () => ({ stop: trayStopSpy }),
      setRunOnWindowsStartup: vi.fn().mockResolvedValue(undefined)
    };

    try {
      await expect(
        startApplication({
          dataDir: path.join(tmpRoot, 'data'),
          port: 0,
          headlessOnly: false,
          autoResumeSession: false,
          shell: fakeShell as never
        })
      ).rejects.toThrow('Failed to launch dashboard window');

      expect(trayStopSpy).toHaveBeenCalledTimes(1);
      expect(schedulerStopSpy).toHaveBeenCalled();
    } finally {
      schedulerStopSpy.mockRestore();
      await removeDirSafe(tmpRoot);
    }
  });

  it('shares a single shutdown promise for concurrent callers and awaits scheduler/cleaner idle before closing DB', async () => {
    const os = await import('node:os');
    const { startApplication } = await import('../../src/index.js');
    const { EventSchedulerService } = await import('../../src/core/event-scheduler.js');
    const { CacheCleaner } = await import('../../src/storage/cache-cleaner.js');
    const { AppDatabase } = await import('../../src/storage/database.js');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'au-concurrent-shutdown-'));
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    let enteredConnect!: () => void;
    const enteredConnectPromise = new Promise<void>((resolve) => {
      enteredConnect = resolve;
    });

    const callOrder: string[] = [];
    const origSchedulerWait = EventSchedulerService.prototype.waitForIdle;
    const origCleanerWait = CacheCleaner.prototype.waitForIdle;
    const origDbClose = AppDatabase.prototype.close;

    const schedWaitSpy = vi
      .spyOn(EventSchedulerService.prototype, 'waitForIdle')
      .mockImplementation(async function (this: InstanceType<typeof EventSchedulerService>) {
        callOrder.push('scheduler.waitForIdle');
        return origSchedulerWait.call(this);
      });
    const cleanerWaitSpy = vi
      .spyOn(CacheCleaner.prototype, 'waitForIdle')
      .mockImplementation(async function (this: InstanceType<typeof CacheCleaner>) {
        callOrder.push('cleaner.waitForIdle');
        return origCleanerWait.call(this);
      });
    const dbCloseSpy = vi
      .spyOn(AppDatabase.prototype, 'close')
      .mockImplementation(function (this: Awaited<ReturnType<typeof AppDatabase.open>>) {
        callOrder.push('db.close');
        return origDbClose.call(this);
      });

    const app = await startApplication({
      dataDir: path.join(tmpRoot, 'data'),
      port: 0,
      headlessOnly: true,
      fbAppStateJson: JSON.stringify([
        { key: 'c_user', value: '1000888777666', domain: '.facebook.com', path: '/' },
        { key: 'xs', value: 'xs_secret_123', domain: '.facebook.com', path: '/' }
      ]),
      transport: {
        connect: async () => {
          enteredConnect();
          await connectGate;
          throw new Error('Cancelled during shutdown');
        }
      }
    });

    try {
      await enteredConnectPromise;
      const p1 = app.shutdown();
      let p2Resolved = false;
      const p2 = app.shutdown().then(() => {
        p2Resolved = true;
      });

      await new Promise((r) => setTimeout(r, 30));
      expect(p2Resolved).toBe(false);

      releaseConnect();
      await Promise.all([p1, p2]);
      expect(p2Resolved).toBe(true);
      expect(dbCloseSpy).toHaveBeenCalledTimes(1);
      expect(callOrder.indexOf('scheduler.waitForIdle')).toBeGreaterThanOrEqual(0);
      expect(callOrder.indexOf('cleaner.waitForIdle')).toBeGreaterThanOrEqual(0);
      expect(callOrder.indexOf('db.close')).toBeGreaterThan(callOrder.indexOf('scheduler.waitForIdle'));
      expect(callOrder.indexOf('db.close')).toBeGreaterThan(callOrder.indexOf('cleaner.waitForIdle'));
    } finally {
      schedWaitSpy.mockRestore();
      cleanerWaitSpy.mockRestore();
      dbCloseSpy.mockRestore();
      await removeDirSafe(tmpRoot);
    }
  });
  it('skips openDashboardWindow while keeping system tray active when openDashboardOnStartup is false', async () => {
    const os = await import('node:os');
    const { startApplication } = await import('../../src/index.js');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'au-bg-startup-'));
    const openWindowSpy = vi.fn();
    const startTraySpy = vi.fn(() => ({ stop: vi.fn() }));
    const fakeShell = {
      openDashboardWindow: openWindowSpy,
      startSystemTray: startTraySpy,
      setRunOnWindowsStartup: vi.fn().mockResolvedValue(undefined)
    };

    const app = await startApplication({
      dataDir: path.join(tmpRoot, 'data'),
      port: 0,
      headlessOnly: false,
      openDashboardOnStartup: false,
      autoResumeSession: false,
      shell: fakeShell as never
    });

    try {
      expect(startTraySpy).toHaveBeenCalledTimes(1);
      expect(openWindowSpy).not.toHaveBeenCalled();
    } finally {
      await app.shutdown();
      await removeDirSafe(tmpRoot);
    }
  });
});

describe('parseCliArgs (src/index.ts)', () => {
  it('leaves headlessOnly undefined when omitted so auto-detection works on Linux/Render', async () => {
    const mod = await import('../../src/index.js');
    expect(mod.parseCliArgs([])).toEqual({
      headlessOnly: undefined,
      openDashboardOnStartup: undefined,
      port: undefined
    });
    expect(mod.parseCliArgs(['--headless-only'])).toEqual({
      headlessOnly: true,
      openDashboardOnStartup: undefined,
      port: undefined
    });
    expect(mod.parseCliArgs(['--background'])).toEqual({
      headlessOnly: undefined,
      openDashboardOnStartup: false,
      port: undefined
    });
    expect(mod.parseCliArgs(['--silent'])).toEqual({
      headlessOnly: undefined,
      openDashboardOnStartup: false,
      port: undefined
    });
    expect(mod.parseCliArgs(['--no-window'])).toEqual({
      headlessOnly: undefined,
      openDashboardOnStartup: false,
      port: undefined
    });
    expect(mod.parseCliArgs(['--server-mode', '--port=4123'])).toEqual({
      headlessOnly: true,
      openDashboardOnStartup: undefined,
      port: 4123
    });
  });
});
