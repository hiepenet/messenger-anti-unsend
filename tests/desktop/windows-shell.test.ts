import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  WindowsShell,
  buildStartupRegistryArgs,
  findAppBrowserExecutable,
} from '../../src/desktop/windows-shell.js';

describe('findAppBrowserExecutable', () => {
  it('selects the first existing executable from standard Windows Edge/Chrome paths', () => {
    const checked: string[] = [];
    const result = findAppBrowserExecutable(undefined, (candidate) => {
      checked.push(candidate);
      return candidate.toLowerCase().endsWith('\\google\\chrome\\application\\chrome.exe');
    });

    expect(result).not.toBeNull();
    expect(result?.toLowerCase()).toContain('\\google\\chrome\\application\\chrome.exe');
    expect(checked.some((p) => p.toLowerCase().endsWith('\\microsoft\\edge\\application\\msedge.exe'))).toBe(
      true
    );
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

describe('startApplication bootstrapper (src/index.ts)', () => {
  it('wires database, server, tray, and shutdown cleanly in headless-only and desktop modes', async () => {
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

      const res = await fetch(`${app.dashboardUrl}/api/overview`);
      expect(res.status).toBe(200);
    } finally {
      await app.shutdown();
      expect(trayStopped).toBe(true);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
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
      expect((app as unknown as { boundHost?: string }).boundHost).toBe('127.0.0.1');
    } finally {
      await app.shutdown();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
