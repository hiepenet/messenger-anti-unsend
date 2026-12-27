import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BotCommandRouter } from './bot/command-router.js';
import { createEventCommandHandler } from './bot/commands/event-command-handler.js';
import { EventSchedulerService } from './core/event-scheduler.js';
import { RotatingFileLogger } from './core/logger.js';
import { TabActionLock } from './core/tab-action-lock.js';
import { WindowsShell } from './desktop/windows-shell.js';
import { GeminiTranslator } from './messenger/gemini-translator.js';
import { GroupDiscoveryService } from './messenger/group-discovery.js';
import { MediaDownloader } from './messenger/media-downloader.js';
import { MqttBotEngine } from './messenger/mqtt-bot-engine.js';
import type { MessengerTransport } from './messenger/mqtt-types.js';
import { SessionManager } from './messenger/session-manager.js';
import { Ws3FcaTransport } from './messenger/ws3-transport.js';
import { createAppServer } from './server/app-server.js';
import { loadOrCreateMasterKey } from './security/secret-crypto.js';
import { CacheCleaner } from './storage/cache-cleaner.js';
import { AppDatabase } from './storage/database.js';

export interface StartApplicationOptions {
  projectRoot?: string;
  dataDir?: string;
  databaseUrl?: string;
  databaseAuthToken?: string;
  adminPassword?: string;
  fbAppStateJson?: string;
  port?: number;
  host?: string;
  headlessOnly?: boolean;
  openDashboardOnStartup?: boolean;
  autoResumeSession?: boolean;
  transport?: MessengerTransport;
  minSendDelayMs?: number;
  env?: NodeJS.ProcessEnv;
  shell?: Pick<WindowsShell, 'openDashboardWindow' | 'startSystemTray' | 'setRunOnWindowsStartup'>;
}

export interface RunningApplication {
  dashboardUrl: string;
  listenAddress: string;
  boundHost: string;
  shutdown(): Promise<void>;
}

function parseValidEnvPort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
    return parsed;
  }
  return undefined;
}

export async function startApplication(
  options: StartApplicationOptions = {}
): Promise<RunningApplication> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const defaultProjectRoot = fs.existsSync(path.resolve(currentDir, '../package.json'))
    ? path.resolve(currentDir, '..')
    : path.resolve(currentDir, '../..');

  const env = options.env ?? process.env;
  const isRender = (env.RENDER ?? '').trim().toLowerCase() === 'true';
  const projectRoot = options.projectRoot ?? defaultProjectRoot;
  const dataDir =
    options.dataDir ??
    (env.DATA_DIR?.trim() ||
      (isRender ? '/tmp/messenger-anti-unsend' : path.join(projectRoot, 'data')));
  const dbTarget =
    options.databaseUrl ?? (env.TURSO_DATABASE_URL?.trim() || path.join(dataDir, 'app.db'));
  const dbAuthToken =
    options.databaseAuthToken?.trim() || env.TURSO_AUTH_TOKEN?.trim() || undefined;

  const mediaCacheDir = path.join(dataDir, 'media-cache');
  const eventAttachmentsDir = path.join(dataDir, 'event-attachments');
  const launcherPath = path.join(projectRoot, 'scripts', 'start-windows-hidden.vbs');
  const staticUiDir = path.join(projectRoot, 'dist', 'ui');
  const headlessOnly = options.headlessOnly ?? (isRender || process.platform !== 'win32');
  const openDashboardOnStartup = options.openDashboardOnStartup ?? true;

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(mediaCacheDir, { recursive: true });
  fs.mkdirSync(eventAttachmentsDir, { recursive: true });

  const logger = new RotatingFileLogger(path.join(dataDir, 'logs', 'app.log'));
  logger.info('Starting Messenger Anti-Unsend', { dataDir, headlessOnly, isRender });

  const masterKey = loadOrCreateMasterKey({
    envKey: env.APPSTATE_ENCRYPTION_KEY,
    keyFilePath: path.join(dataDir, '.secret.key')
  });
  const db = await AppDatabase.open(
    dbAuthToken ? { url: dbTarget, authToken: dbAuthToken } : dbTarget,
    { encryptionKey: masterKey }
  );

  const cacheCleaner = new CacheCleaner(db, mediaCacheDir, { logger });
  let botEngine: MqttBotEngine | null = null;
  let sessionManager: SessionManager | null = null;
  let serverHandle: Awaited<ReturnType<typeof createAppServer>> | null = null;
  let eventScheduler: EventSchedulerService | null = null;
  let trayHandle: { stop(): void } | null = null;

  try {
    const envAdminPassword = (options.adminPassword ?? env.ADMIN_PASSWORD ?? '').trim();
    if (envAdminPassword.length > 0 && db.getSettings().adminPassword.trim().length === 0) {
      await db.updateSettings({ adminPassword: envAdminPassword });
    }

    const envAppState = (options.fbAppStateJson ?? env.FB_APPSTATE_JSON ?? '').trim() || undefined;
    const settings = db.getSettings();
    const port = options.port ?? parseValidEnvPort(env.PORT) ?? settings.port;
    const host =
      options.host ??
      (isRender || env.HOST?.trim() === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1');
    const allowCredentialLogin =
      (env.ALLOW_CREDENTIAL_LOGIN ?? '').trim().toLowerCase() === 'true';
    const canUseLocalBrowserLogin = !headlessOnly;

    cacheCleaner.start();

    const actionLock = new TabActionLock();
    const transport = options.transport ?? new Ws3FcaTransport({ logger });
    const downloader = new MediaDownloader({ mediaCacheDir, logger });
    const groupDiscovery = new GroupDiscoveryService(db, logger);
    const translator = new GeminiTranslator({ logger });

    sessionManager = new SessionManager({
      db,
      transport,
      envAppState,
      profileDir: path.join(dataDir, 'browser-profile'),
      onStatusChange: () => {
        void serverHandle?.broadcastState();
      },
      logger
    });

    botEngine = new MqttBotEngine({
      db,
      sessionManager,
      downloader,
      actionLock,
      cacheCleaner,
      translator,
      envGeminiApiKey: env.GEMINI_API_KEY,
      logger,
      minSendDelayMs: options.minSendDelayMs,
      onEvent: (event) => {
        serverHandle?.broadcast(event);
      }
    });
    botEngine.start();

    const scheduler = new EventSchedulerService({
      db,
      getSessionStatus: () => sessionManager!.getStatus(),
      sender: botEngine,
      eventAttachmentsDir,
      logger,
      onEvent: (event) => {
        serverHandle?.broadcast(event);
      }
    });
    eventScheduler = scheduler;

    const commandRouter = new BotCommandRouter({
      db,
      logger,
      handlers: [createEventCommandHandler(scheduler)]
    });

    botEngine.setIncomingChatMessageHandler(async (msg) => {
      await commandRouter.handleIncomingMessage(msg);
    });

    const shell = options.shell ?? new WindowsShell();
    const canManageStartup = process.platform === 'win32' || Boolean(options.shell);

    serverHandle = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool: botEngine,
      eventScheduler: scheduler,
      eventAttachmentsDir,
      envGeminiApiKey: env.GEMINI_API_KEY,
      allowCredentialLogin,
      canUseLocalBrowserLogin,
      staticDir: fs.existsSync(path.join(staticUiDir, 'index.html')) ? staticUiDir : undefined,
      ...(canManageStartup
        ? {
            onRunOnStartupChange: async (enabled) => {
              await shell.setRunOnWindowsStartup(enabled, launcherPath);
            }
          }
        : {})
    });

    const listenAddress = await serverHandle.listen(port, host);
    logger.info('Dashboard server listening', {
      listenAddress,
      host,
      storageMode: db.getStorageMode()
    });
    scheduler.start();
    const boundAddress = serverHandle.fastify.server.address();
    const actualPort =
      typeof boundAddress === 'object' && boundAddress !== null ? boundAddress.port : port;
    const dashboardUrl = `http://127.0.0.1:${actualPort}`;

    let shuttingDown = false;
    let shutdownPromise: Promise<void> | null = null;
    let autoResumePromise: Promise<void> | null = null;

    const shouldAutoResume =
      options.autoResumeSession ?? sessionManager.hasConfiguredAppState();

    if (shouldAutoResume) {
      autoResumePromise = (async () => {
        try {
          const ok = await sessionManager!.startHeadlessSession();
          if (ok && !shuttingDown) {
            await botEngine!.syncTabs();
            await serverHandle?.broadcastState();
            void scheduler.runTickNow().catch(() => {});
          }
        } catch (err) {
          logger.error('Auto-resume headless session failed', err);
          if (!shuttingDown) {
            await serverHandle?.broadcastState().catch(() => {});
          }
        }
      })();
    }

    const shutdown = (): Promise<void> => {
      if (shutdownPromise) {
        return shutdownPromise;
      }
      shuttingDown = true;

      shutdownPromise = (async () => {
        trayHandle?.stop();
        scheduler.stop();
        cacheCleaner.stop();
        await botEngine!.stop();
        await sessionManager!.stop();
        if (autoResumePromise) {
          await autoResumePromise.catch(() => {});
        }
        await serverHandle?.close();
        await Promise.allSettled([scheduler.waitForIdle(), cacheCleaner.waitForIdle()]);
        db.close();
        logger.info('Messenger Anti-Unsend shut down cleanly');
      })();

      return shutdownPromise;
    };

    if (!headlessOnly) {
      trayHandle = shell.startSystemTray({
        onOpenDashboard: () => {
          if (openDashboardOnStartup) {
        shell.openDashboardWindow(dashboardUrl);
      }
        },
        onTogglePause: () => {
          void (async () => {
            const current = db.getSettings().listeningEnabled;
            const next = !current;
            await db.updateSettings({ listeningEnabled: next });
            if (next) {
              await sessionManager!.resumeMonitoring();
            } else {
              await sessionManager!.pauseMonitoring();
            }
            await botEngine!.syncTabs();
            await serverHandle?.broadcastState();
          })().catch((err) => {
            logger.error('Failed to toggle monitoring from system tray', err);
          });
        },
        onQuit: () => {
          void shutdown().finally(() => {
            process.exit(0);
          });
        }
      });

      if (openDashboardOnStartup) {
        shell.openDashboardWindow(dashboardUrl);
      }
    }

    return {
      dashboardUrl,
      listenAddress,
      boundHost: host,
      shutdown
    };
  } catch (err) {
    trayHandle?.stop();
    eventScheduler?.stop();
    cacheCleaner.stop();
    await botEngine?.stop().catch(() => {});
    await sessionManager?.stop().catch(() => {});
    await serverHandle?.close().catch(() => {});
    await Promise.allSettled([
      eventScheduler ? eventScheduler.waitForIdle() : Promise.resolve(),
      cacheCleaner.waitForIdle()
    ]);
    db.close();
    throw err;
  }
}

export function parseCliArgs(argv: string[]): {
  headlessOnly?: boolean;
  openDashboardOnStartup?: boolean;
  port?: number;
} {
  let headlessOnly: boolean | undefined;
  let openDashboardOnStartup: boolean | undefined;
  let port: number | undefined;

  for (const arg of argv) {
    if (arg === '--headless-only' || arg === '--server-mode') {
      headlessOnly = true;
    } else if (arg === '--background' || arg === '--silent' || arg === '--no-window') {
      openDashboardOnStartup = false;
    } else if (arg.startsWith('--port=')) {
      const rawPort = arg.slice('--port='.length).trim();
      if (rawPort.length > 0 && /^\d+$/.test(rawPort)) {
        const parsed = Number(rawPort);
        if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
          port = parsed;
        }
      }
    }
  }

  return { headlessOnly, openDashboardOnStartup, port };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const selfPath = path.resolve(fileURLToPath(import.meta.url));

if (invokedPath === selfPath) {
  const cli = parseCliArgs(process.argv.slice(2));
  startApplication({
    headlessOnly: cli.headlessOnly,
    openDashboardOnStartup: cli.openDashboardOnStartup,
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
