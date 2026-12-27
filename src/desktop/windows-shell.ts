import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const STARTUP_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const STARTUP_REG_VALUE = 'MessengerAntiUnsend';

function getDefaultBrowserCandidates(): string[] {
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const localAppData = process.env.LOCALAPPDATA;

  const rawCandidates: string[] = [
    path.win32.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.win32.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];

  if (localAppData) {
    rawCandidates.push(
      path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')
    );
  }

  rawCandidates.push(
    path.win32.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.win32.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  );

  if (localAppData) {
    rawCandidates.push(
      path.win32.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    );
  }

  return Array.from(new Set(rawCandidates));
}

export function findAppBrowserExecutable(
  candidates: string[] = getDefaultBrowserCandidates(),
  existsFn: (p: string) => boolean = (p) => fs.existsSync(p)
): string | null {
  for (const candidate of candidates) {
    if (existsFn(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function buildStartupRegistryArgs(enable: boolean, launcherPath: string): string[] {
  if (enable) {
    const command = launcherPath.toLowerCase().endsWith('.vbs')
      ? `wscript.exe //B //NoLogo "${launcherPath}"`
      : `"${launcherPath}"`;
    return [
      'add',
      STARTUP_REG_KEY,
      '/v',
      STARTUP_REG_VALUE,
      '/t',
      'REG_SZ',
      '/d',
      command,
      '/f',
    ];
  }

  return ['delete', STARTUP_REG_KEY, '/v', STARTUP_REG_VALUE, '/f'];
}

function utf8Base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function buildTrayPowerShellScript(): string {
  const openLabelB64 = utf8Base64('Mở bảng điều khiển');
  const pauseLabelB64 = utf8Base64('Tạm dừng / Tiếp tục');
  const quitLabelB64 = utf8Base64('Thoát hẳn Messenger Anti-Unsend');

  return [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$u8 = [System.Text.Encoding]::UTF8',
    '$notifyIcon = New-Object System.Windows.Forms.NotifyIcon',
    '$notifyIcon.Icon = [System.Drawing.SystemIcons]::Application',
    "$notifyIcon.Text = 'Messenger Anti-Unsend'",
    '$notifyIcon.Visible = $true',
    '$menu = New-Object System.Windows.Forms.ContextMenuStrip',
    `$openItem = $menu.Items.Add($u8.GetString([Convert]::FromBase64String('${openLabelB64}')))`,
    "$openItem.Add_Click({ [Console]::WriteLine('OPEN'); [Console]::Out.Flush() })",
    `$pauseItem = $menu.Items.Add($u8.GetString([Convert]::FromBase64String('${pauseLabelB64}')))`,
    "$pauseItem.Add_Click({ [Console]::WriteLine('TOGGLE_PAUSE'); [Console]::Out.Flush() })",
    '[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))',
    `$quitItem = $menu.Items.Add($u8.GetString([Convert]::FromBase64String('${quitLabelB64}')))`,
    "$quitItem.Add_Click({ [Console]::WriteLine('QUIT'); [Console]::Out.Flush(); $notifyIcon.Visible = $false; $notifyIcon.Dispose(); [System.Windows.Forms.Application]::Exit() })",
    '$notifyIcon.ContextMenuStrip = $menu',
    "$notifyIcon.Add_DoubleClick({ [Console]::WriteLine('OPEN'); [Console]::Out.Flush() })",
    '[System.Windows.Forms.Application]::Run()',
    '$notifyIcon.Visible = $false',
    '$notifyIcon.Dispose()',
  ].join('; ');
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  callback: (error: Error | null, stdout: string, stderr: string) => void
) => void;

export interface WindowsShellDeps {
  spawnFn?: typeof spawn;
  execFileFn?: ExecFileLike;
  findBrowserFn?: () => string | null;
}

export class WindowsShell {
  private readonly spawnFn: typeof spawn;
  private readonly execFileFn: ExecFileLike;
  private readonly findBrowserFn: () => string | null;

  constructor(deps: WindowsShellDeps = {}) {
    this.spawnFn = deps.spawnFn ?? spawn;
    this.execFileFn =
      deps.execFileFn ??
      ((file, args, cb) => {
        execFile(file, [...args], { windowsHide: true }, (error, stdout, stderr) => {
          cb(error, String(stdout ?? ''), String(stderr ?? ''));
        });
      });
    this.findBrowserFn = deps.findBrowserFn ?? (() => findAppBrowserExecutable());
  }

  openDashboardWindow(url: string): void {
    const browserExecutable = this.findBrowserFn();
    if (browserExecutable) {
      const child = this.spawnFn(browserExecutable, [`--app=${url}`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on?.('error', () => {});
      child.unref?.();
      return;
    }

    const fallback = this.spawnFn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    fallback.on?.('error', () => {});
    fallback.unref?.();
  }

  startSystemTray(callbacks: {
    onOpenDashboard(): void;
    onTogglePause(): void;
    onQuit(): void;
  }): { stop(): void } {
    const child = this.spawnFn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-Sta',
        '-Command',
        buildTrayPowerShellScript(),
      ],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      }
    );

    child.on?.('error', () => {});

    let buffer = '';
    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const command = rawLine.trim();
        if (command === 'OPEN') {
          callbacks.onOpenDashboard();
        } else if (command === 'TOGGLE_PAUSE') {
          callbacks.onTogglePause();
        } else if (command === 'QUIT') {
          callbacks.onQuit();
        }
      }
    };

    child.stdout?.on('data', onData);

    let stopped = false;
    return {
      stop(): void {
        if (stopped) {
          return;
        }
        stopped = true;
        child.stdout?.off?.('data', onData);
        if (!child.killed) {
          try {
            child.kill();
          } catch {
            // Ignore kill errors if process already exited
          }
        }
      },
    };
  }

  setRunOnWindowsStartup(enable: boolean, launcherPath: string): Promise<void> {
    const args = buildStartupRegistryArgs(enable, launcherPath);

    return new Promise<void>((resolve, reject) => {
      this.execFileFn('reg.exe', args, (error, _stdout, stderr) => {
        if (error) {
          const combined = `${error.message} ${stderr}`.toLowerCase();
          if (!enable && combined.includes('unable to find')) {
            resolve();
            return;
          }
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}
