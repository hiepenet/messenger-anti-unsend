import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BotCommandRouter } from './bot/command-router.js';
import { createEventCommandHandler } from './bot/commands/event-command-handler.js';
import { EventSchedulerService } from './core/event-scheduler.js';
import { RotatingFileLogger } from './core/logger.js';
import { TabActionLock } from './core/tab-action-lock.js';
import { WindowsShell } from './desktop/windows-shell.js';
import { ComposerAutomator } from './messenger/composer-automator.js';
import { GroupDiscoveryService } from './messenger/group-discovery.js';
import { GroupWatcherPool } from './messenger/group-watcher-pool.js';
import { MediaHarvester } from './messenger/media-harvester.js';
import { SessionManager } from './messenger/session-manager.js';
import { createAppServer } from './server/app-server.js';
import { CacheCleaner } from './storage/cache-cleaner.js';
import { AppDatabase } from './storage/database.js';

export interface StartApplicationOptions {
  projectRoot?: string;
  dataDir?: string;
  port?: number;
  host?: string;
  headlessOnly?: boolean;
  autoResumeSession?: boolean;
  shell?: Pick<WindowsShell, 'openDashboardWindow' | 'startSystemTray' | 'setRunOnWindowsStartup'>;
}

export interface RunningApplication {
  dashboardUrl: string;
  listenAddress: string;
  boundHost: string;
  shutdown(): Promise<void>;
}

export async function startApplication(
  options: StartApplicationOptions = {}
): Promise<RunningApplication> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const defaultProjectRoot = fs.existsSync(path.resolve(currentDir, '../package.json'))
    ? path.resolve(currentDir, '..')
    : path.resolve(currentDir, '../..');

  const projectRoot = options.projectRoot ?? defaultProjectRoot;
  const dataDir = options.dataDir ?? path.join(projectRoot, 'data');
  const dbPath = path.join(dataDir, 'app.db');
  const profileDir = path.join(dataDir, 'browser-profile');
  const mediaCacheDir = path.join(dataDir, 'media-cache');
  const eventAttachmentsDir = path.join(dataDir, 'event-attachments');
  const launcherPath = path.join(projectRoot, 'scripts', 'start-windows.bat');
  const staticUiDir = path.join(projectRoot, 'dist', 'ui');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(mediaCacheDir, { recursive: true });
  fs.mkdirSync(eventAttachmentsDir, { recursive: true });

  const logger = new RotatingFileLogger(path.join(dataDir, 'logs', 'app.log'));
  logger.info('Starting Messenger Anti-Unsend', { dataDir, headlessOnly: Boolean(options.headlessOnly) });

  const db = new AppDatabase(dbPath);
  const cacheCleaner = new CacheCleaner(db, mediaCacheDir);
  cacheCleaner.start();

  const actionLock = new TabActionLock();
  const harvester = new MediaHarvester(mediaCacheDir, actionLock);
  const composer = new ComposerAutomator(actionLock, 1000);
  const groupDiscovery = new GroupDiscoveryService(db, logger);

  let serverHandle: Awaited<ReturnType<typeof createAppServer>> | null = null;

  const sessionManager = new SessionManager(
    profileDir,
    db,
    () => {
      void serverHandle?.broadcastState();
    },
    logger
  );

  const watcherPool = new GroupWatcherPool({
    db,
    sessionManager,
    harvester,
    composer,
    logger,
    onEvent: (event) => {
      serverHandle?.broadcast(event);
    }
  });

  const eventScheduler = new EventSchedulerService({
    db,
    getSessionStatus: () => sessionManager.getStatus(),
    sender: watcherPool,
    eventAttachmentsDir,
    logger,
    onEvent: (event) => {
      serverHandle?.broadcast(event);
    }
  });

  const commandRouter = new BotCommandRouter({
    db,
    logger,
    handlers: [createEventCommandHandler(eventScheduler)]
  });

  watcherPool.setIncomingChatMessageHandler((msg) =>
    commandRouter.handleIncomingMessage(msg)
  );

  const shell = options.shell ?? new WindowsShell();

  serverHandle = await createAppServer({
    db,
    cacheCleaner,
    sessionManager,
    groupDiscovery,
    watcherPool,
    eventScheduler,
    eventAttachmentsDir,
    staticDir: fs.existsSync(path.join(staticUiDir, 'index.html')) ? staticUiDir : undefined,
    onRunOnStartupChange: async (enabled) => {
      await shell.setRunOnWindowsStartup(enabled, launcherPath);
    }
  });

  const settings = db.getSettings();
  const port = options.port ?? settings.port;
  const host =
    options.host ?? (settings.adminPassword.trim().length > 0 ? '0.0.0.0' : '127.0.0.1');

  const listenAddress = await serverHandle.listen(port, host);
  logger.info('Dashboard server listening', { listenAddress, host });
  eventScheduler.start();
  const boundAddress = serverHandle.fastify.server.address();
  const actualPort =
    typeof boundAddress === 'object' && boundAddress !== null ? boundAddress.port : port;
  const dashboardUrl = `http://127.0.0.1:${actualPort}`;

  const shouldAutoResume =
    options.autoResumeSession ??
    (fs.existsSync(profileDir) && fs.readdirSync(profileDir).length > 0);

  if (shouldAutoResume) {
    void (async () => {
      try {
        const ok = await sessionManager.startHeadlessSession();
        if (ok) {
          await watcherPool.syncTabs();
          await serverHandle?.broadcastState();
          void eventScheduler.runTickNow().catch(() => {});
        }
      } catch (err) {
        logger.error('Auto-resume headless session failed', err);
        await serverHandle?.broadcastState();
      }
    })();
  }

  let trayHandle: { stop(): void } | null = null;
  let shuttingDown = false;

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    trayHandle?.stop();
    eventScheduler.stop();
    cacheCleaner.stop();
    await watcherPool.stopAll();
    await sessionManager.stop();
    await serverHandle?.close();
    db.close();
    logger.info('Messenger Anti-Unsend shut down cleanly');
  };

  if (!options.headlessOnly) {
    trayHandle = shell.startSystemTray({
      onOpenDashboard: () => {
        shell.openDashboardWindow(dashboardUrl);
      },
      onTogglePause: () => {
        const current = db.getSettings().listeningEnabled;
        const next = !current;
        db.updateSettings({ listeningEnabled: next });
        if (next) {
          sessionManager.resumeMonitoring();
          void watcherPool.syncTabs();
        } else {
          sessionManager.pauseMonitoring();
        }
        void serverHandle?.broadcastState();
      },
      onQuit: () => {
        void shutdown().finally(() => {
          process.exit(0);
        });
      }
    });

    shell.openDashboardWindow(dashboardUrl);
  }

  return {
    dashboardUrl,
    listenAddress,
    boundHost: host,
    shutdown
  };
}

function parseCliArgs(argv: string[]): { headlessOnly: boolean; port?: number } {
  let headlessOnly = false;
  let port: number | undefined;

  for (const arg of argv) {
    if (arg === '--headless-only' || arg === '--server-mode') {
      headlessOnly = true;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        port = parsed;
      }
    }
  }

  return { headlessOnly, port };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const selfPath = path.resolve(fileURLToPath(import.meta.url));

if (invokedPath === selfPath) {
  const cli = parseCliArgs(process.argv.slice(2));
  startApplication({
    headlessOnly: cli.headlessOnly,
    port: cli.port
  })
    .then((app) => {
      console.log(`[Messenger Anti-Unsend] Dashboard: ${app.dashboardUrl}`);
      const onSignal = () => {
        void app.shutdown().finally(() => process.exit(0));
      };
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
    })
    .catch((err) => {
      console.error('[Messenger Anti-Unsend] Failed to start:', err);
      process.exit(1);
    });
}
