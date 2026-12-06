import type { BrowserContext, Page } from 'playwright';
import type { EventMessageSender } from '../core/event-scheduler.js';
import { normalizeSenderKey, shouldIgnoreUnsend } from '../core/ignore-filter.js';
import type { AppLogger, GroupRecord, RuntimeStatus, WsServerEvent } from '../shared/types.js';
import type { AppDatabase } from '../storage/database.js';
import type { ComposerAutomator } from './composer-automator.js';
import {
  attachDomProbe,
  type ObservedDomEdit,
  type ObservedDomMediaUpdate,
  type ObservedDomMessage,
  type ObservedDomUnsend
} from './dom-probe.js';
import type { MediaHarvester } from './media-harvester.js';
import { isAuthOrCheckpointUrl, type SessionManager } from './session-manager.js';

export type TabStatus = 'listening' | 'loading' | 'error' | 'off';

interface WatchedTabEntry {
  threadId: string;
  threadUrl: string;
  page: Page;
  status: TabStatus;
  crashed: boolean;
  closed: boolean;
  openedAt: number;
  lastActivityAt: number;
  eventQueue: Promise<void>;
  commandQueue: Promise<void>;
  inFlightHarvests: Map<string, Promise<void>>;
  activeHarvestCount: number;
  pendingHarvestRunners: Array<() => void>;
}

type ObservedNewDomMessage = ObservedDomMessage & { isInitialScan?: boolean };

const MAX_CONCURRENT_HARVESTS_PER_TAB = 2;
const UNSEND_HARVEST_WAIT_CAP_MS = 6000;
const DEFAULT_TAB_RECYCLE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TAB_IDLE_BEFORE_RECYCLE_MS = 5 * 60 * 1000;
const MAX_ATTEMPTED_RULE_RESOLUTIONS = 500;

function buildDomProbeBootstrapScript(): string {
  const serializedProbe = attachDomProbe.toString();
  return `(function() {
    if (window.__auProbeBootstrapped) {
      if (typeof window.__auEnsureProbe === 'function') {
        window.__auEnsureProbe();
      }
      return;
    }
    window.__auProbeBootstrapped = true;

    const __name = (fn) => fn;
    const attachDomProbe = (${serializedProbe});

    let currentRoot = null;
    let currentHandle = null;
    let initialScanActive = false;

    function ensureProbe() {
      if (typeof document === 'undefined') return false;
      const mainEl = document.querySelector('[role="main"]') || document.querySelector('main');
      if (!mainEl) return false;
      if (mainEl === currentRoot && currentHandle) {
        return true;
      }
      if (currentHandle) {
        try { currentHandle.disconnect(); } catch {}
        currentHandle = null;
      }
      currentRoot = mainEl;
      currentHandle = attachDomProbe(mainEl, {
        onNewMessage: (msg) => {
          if (typeof window.__auOnNewMessage === 'function') {
            window.__auOnNewMessage(initialScanActive ? { ...msg, isInitialScan: true } : msg);
          }
        },
        onMessageEdited: (edit) => {
          if (typeof window.__auOnMessageEdited === 'function') {
            window.__auOnMessageEdited(edit);
          }
        },
        onMessageUnsent: (unsend) => {
          if (typeof window.__auOnMessageUnsent === 'function') {
            window.__auOnMessageUnsent(unsend);
          }
        },
        onMessageMediaAdded: (update) => {
          if (typeof window.__auOnMessageMediaAdded === 'function') {
            window.__auOnMessageMediaAdded(update);
          }
        }
      });
      initialScanActive = true;
      try {
        currentHandle.scanExisting();
      } finally {
        initialScanActive = false;
      }
      return true;
    }

    window.__auEnsureProbe = ensureProbe;

    const startWatchingRoot = () => {
      ensureProbe();
      if (document.documentElement) {
        const rootObserver = new MutationObserver(() => {
          if (!currentRoot || !document.contains(currentRoot)) {
            ensureProbe();
          }
        });
        rootObserver.observe(document.documentElement, { childList: true, subtree: true });
      }
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', startWatchingRoot, { once: true });
    } else {
      startWatchingRoot();
    }
  })();`;
}

export type IncomingChatMessageHandler = (msg: {
  threadId: string;
  senderName: string;
  senderKey: string | null;
  isSelf: boolean;
  textContent: string;
}) => Promise<boolean | void>;

export class GroupWatcherPool implements EventMessageSender {
  private readonly db: AppDatabase;
  private readonly sessionManager: SessionManager;
  private readonly harvester: MediaHarvester;
  private readonly composer: ComposerAutomator;
  private readonly onEvent?: (event: WsServerEvent) => void;
  private onIncomingChatMessage?: IncomingChatMessageHandler;
  private readonly logger?: AppLogger;
  private readonly watchdogIntervalMs: number;
  private readonly tabRecycleMaxAgeMs: number;
  private readonly tabIdleBeforeRecycleMs: number;
  private readonly probeBootstrapScript: string;

  private readonly tabs = new Map<string, WatchedTabEntry>();
  private readonly transientPages = new Set<Page>();
  private readonly attemptedRuleResolutions = new Set<number>();
  private syncChain: Promise<void> = Promise.resolve();
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogRunning = false;
  private unsubscribeSessionStatus: (() => void) | null = null;

  constructor(deps: {
    db: AppDatabase;
    sessionManager: SessionManager;
    harvester: MediaHarvester;
    composer: ComposerAutomator;
    onEvent?: (event: WsServerEvent) => void;
    onIncomingChatMessage?: IncomingChatMessageHandler;
    logger?: AppLogger;
    watchdogIntervalMs?: number;
    tabRecycleMaxAgeMs?: number;
    tabIdleBeforeRecycleMs?: number;
  }) {
    this.db = deps.db;
    this.sessionManager = deps.sessionManager;
    this.harvester = deps.harvester;
    this.composer = deps.composer;
    this.onEvent = deps.onEvent;
    this.onIncomingChatMessage = deps.onIncomingChatMessage;
    this.logger = deps.logger;
    this.watchdogIntervalMs = deps.watchdogIntervalMs ?? 60_000;
    this.tabRecycleMaxAgeMs = deps.tabRecycleMaxAgeMs ?? DEFAULT_TAB_RECYCLE_MAX_AGE_MS;
    this.tabIdleBeforeRecycleMs =
      deps.tabIdleBeforeRecycleMs ?? DEFAULT_TAB_IDLE_BEFORE_RECYCLE_MS;
    this.probeBootstrapScript = buildDomProbeBootstrapScript();

    if (
      'addStatusListener' in this.sessionManager &&
      typeof this.sessionManager.addStatusListener === 'function'
    ) {
      this.unsubscribeSessionStatus = this.sessionManager.addStatusListener((status) => {
        this.handleSessionStatusChange(status);
      });
    }
  }

  setIncomingChatMessageHandler(handler: IncomingChatMessageHandler | undefined): void {
    this.onIncomingChatMessage = handler;
  }

  async sendMessageToGroup(
    threadId: string,
    payload: { text: string; attachmentPaths?: string[]; allowWhenPaused?: boolean }
  ): Promise<{ sent: boolean; error?: string }> {
    if (!this.isSessionAllowedToSend(payload.allowWhenPaused)) {
      return { sent: false, error: 'Phiên Messenger chưa sẵn sàng để gửi tin nhắn' };
    }

    const entry = this.tabs.get(threadId);
    if (entry && !entry.closed && !entry.page.isClosed() && entry.status === 'listening') {
      const res = await this.composer.sendThreadMessage(entry.page, {
        threadId,
        text: payload.text,
        attachmentPaths: payload.attachmentPaths
      });
      return res.error !== undefined ? { sent: res.sent, error: res.error } : { sent: res.sent };
    }

    const group = this.db.listGroups().find((g) => g.threadId === threadId);
    const context = this.sessionManager.getContext();
    if (!group || !context) {
      return { sent: false, error: 'Không tìm thấy nhóm đích hoặc phiên trình duyệt' };
    }

    let tempPage: Page | null = null;
    try {
      tempPage = await context.newPage();
      this.transientPages.add(tempPage);
      await tempPage.goto(group.threadUrl, { waitUntil: 'domcontentloaded' });

      if (
        isAuthOrCheckpointUrl(tempPage.url()) ||
        !this.isSessionAllowedToSend(payload.allowWhenPaused)
      ) {
        return { sent: false, error: 'Phiên Messenger chưa sẵn sàng để gửi tin nhắn' };
      }

      await tempPage
        .locator('[role="main"], main')
        .first()
        .waitFor({ state: 'attached', timeout: 10_000 })
        .catch(() => {});

      await this.dismissOverlayDialogs(tempPage);

      if (!this.isSessionAllowedToSend(payload.allowWhenPaused)) {
        return { sent: false, error: 'Phiên Messenger chưa sẵn sàng để gửi tin nhắn' };
      }

      const res = await this.composer.sendThreadMessage(tempPage, {
        threadId,
        text: payload.text,
        attachmentPaths: payload.attachmentPaths
      });
      if (res.sent) {
        await tempPage.waitForTimeout(400).catch(() => {});
      }
      return res.error !== undefined ? { sent: res.sent, error: res.error } : { sent: res.sent };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { sent: false, error: message };
    } finally {
      if (tempPage) {
        this.transientPages.delete(tempPage);
        if (!tempPage.isClosed()) {
          await tempPage.close().catch(() => {});
        }
      }
    }
  }

  getTabStatuses(): Record<string, TabStatus> {
    const statuses: Record<string, TabStatus> = {};
    for (const group of this.db.listGroups()) {
      const entry = this.tabs.get(group.threadId);
      statuses[group.threadId] = entry && !entry.closed ? entry.status : 'off';
    }
    for (const [threadId, entry] of this.tabs.entries()) {
      if (!entry.closed && !(threadId in statuses)) {
        statuses[threadId] = entry.status;
      }
    }
    return statuses;
  }

  async syncTabs(): Promise<void> {
    return this.runExclusiveSync(async () => {
      const status = this.sessionManager.getStatus();
      const context = this.sessionManager.getContext();
      const canKeepTabsOpen =
        context !== null && (status === 'MONITORING' || status === 'PAUSED');

      if (!canKeepTabsOpen || !context) {
        await this.closeAllTabsInternal();
        this.emitStateUpdated();
        return;
      }

      const desiredGroups = this.db.listGroups().filter((g) => g.isMonitored);
      const desiredIds = new Set(desiredGroups.map((g) => g.threadId));

      await this.reconcileUnresolvedIgnoreRules();

      // 1. Close tabs for groups that are no longer monitored
      for (const [threadId, entry] of Array.from(this.tabs.entries())) {
        if (!desiredIds.has(threadId) || entry.page.isClosed()) {
          await this.closeSingleTab(threadId);
        }
      }

      // 2. Open tabs for newly monitored groups
      for (const group of desiredGroups) {
        if (this.sessionManager.getStatus() === 'AUTH_REQUIRED') {
          await this.closeAllTabsInternal();
          break;
        }
        const existing = this.tabs.get(group.threadId);
        if (existing && !existing.closed && !existing.page.isClosed()) {
          continue;
        }
        await this.openGroupTab(context, group);
      }

      // 3. Park idle non-watched bootstrap tab on about:blank to reclaim ~100MB VPS RAM
      if (this.tabs.size > 0) {
        const watchedPages = new Set(Array.from(this.tabs.values()).map((t) => t.page));
        for (const p of context.pages()) {
          if (
            !watchedPages.has(p) &&
            !this.transientPages.has(p) &&
            !p.isClosed() &&
            p.url() !== 'about:blank'
          ) {
            await p.goto('about:blank').catch(() => {});
          }
        }
      }

      this.updateWatchdogLifecycle();
      this.emitStateUpdated();
    });
  }

  async stopAll(): Promise<void> {
    await this.runExclusiveSync(async () => {
      this.stopWatchdog();
      await this.closeAllTabsInternal();
      this.emitStateUpdated();
    });
    if (this.unsubscribeSessionStatus) {
      this.unsubscribeSessionStatus();
      this.unsubscribeSessionStatus = null;
    }
  }

  private handleSessionStatusChange(status: RuntimeStatus): void {
    if (status === 'AUTH_REQUIRED' || status === 'STOPPED' || status === 'LOGIN_OPEN') {
      void this.runExclusiveSync(async () => {
        this.stopWatchdog();
        await this.closeAllTabsInternal();
        this.emitStateUpdated();
      });
      return;
    }
    this.emitStateUpdated();
  }

  private async openGroupTab(context: BrowserContext, group: GroupRecord): Promise<void> {
    let page: Page;
    try {
      page = await context.newPage();
    } catch {
      return;
    }

    const now = Date.now();
    const entry: WatchedTabEntry = {
      threadId: group.threadId,
      threadUrl: group.threadUrl,
      page,
      status: 'loading',
      crashed: false,
      closed: false,
      openedAt: now,
      lastActivityAt: now,
      eventQueue: Promise.resolve(),
      commandQueue: Promise.resolve(),
      inFlightHarvests: new Map(),
      activeHarvestCount: 0,
      pendingHarvestRunners: []
    };

    this.tabs.set(group.threadId, entry);
    this.emitStateUpdated();

    page.on('crash', () => {
      if (!entry.closed) {
        entry.crashed = true;
        entry.status = 'error';
        this.logger?.warn('Monitored group tab crashed', { threadId: group.threadId });
        this.emitStateUpdated();
      }
    });

    page.on('close', () => {
      if (!entry.closed) {
        entry.closed = true;
        this.tabs.delete(group.threadId);
        this.emitStateUpdated();
      }
    });

    try {
      await this.harvester.installPageHooks(page);

      await page.exposeFunction('__auOnNewMessage', (msg: ObservedNewDomMessage) => {
        this.enqueueTabEvent(entry, () => this.handleNewMessage(entry, msg));
      });
      await page.exposeFunction('__auOnMessageEdited', (edit: ObservedDomEdit) => {
        this.enqueueTabEvent(entry, () => this.handleMessageEdited(entry, edit));
      });
      await page.exposeFunction('__auOnMessageUnsent', (unsend: ObservedDomUnsend) => {
        this.enqueueTabEvent(entry, () => this.handleMessageUnsent(entry, unsend));
      });
      await page.exposeFunction('__auOnMessageMediaAdded', (update: ObservedDomMediaUpdate) => {
        this.enqueueTabEvent(entry, () => this.handleMessageMediaAdded(entry, update));
      });

      await page.addInitScript(this.probeBootstrapScript);
      await page.goto(group.threadUrl, { waitUntil: 'domcontentloaded' });

      if (
        entry.closed ||
        isAuthOrCheckpointUrl(page.url()) ||
        this.sessionManager.getStatus() === 'AUTH_REQUIRED'
      ) {
        await this.closeSingleTab(group.threadId);
        return;
      }

      await page
        .locator('[role="main"], main')
        .first()
        .waitFor({ state: 'attached', timeout: 10_000 })
        .catch(() => {});

      await this.dismissOverlayDialogs(page);
      await page.evaluate(this.probeBootstrapScript).catch(() => {});
      await this.scrollChatToBottom(page);

      if (!entry.closed) {
        entry.openedAt = Date.now();
        entry.lastActivityAt = entry.openedAt;
        entry.status = 'listening';
        this.emitStateUpdated();
      }
    } catch (err) {
      if (!entry.closed) {
        entry.status = 'error';
        this.logger?.warn('Failed to initialize monitored group tab', {
          threadId: group.threadId,
          error: err instanceof Error ? err.message : String(err)
        });
        this.emitStateUpdated();
      }
    }
  }

  private enqueueTabEvent(entry: WatchedTabEntry, task: () => Promise<void>): void {
    this.enqueueOnQueue(entry, 'eventQueue', task);
  }

  private enqueueTabCommand(entry: WatchedTabEntry, task: () => Promise<void>): void {
    this.enqueueOnQueue(entry, 'commandQueue', task);
  }

  private enqueueOnQueue(
    entry: WatchedTabEntry,
    queueKey: 'eventQueue' | 'commandQueue',
    task: () => Promise<void>
  ): void {
    if (entry.closed) {
      return;
    }
    entry[queueKey] = entry[queueKey]
      .then(async () => {
        if (entry.closed || entry.page.isClosed()) {
          return;
        }
        await task();
      })
      .catch(() => {
        // Prevent a single malformed DOM event or command failure from breaking the tab queue
      });
  }

  private async handleNewMessage(
    entry: WatchedTabEntry,
    msg: ObservedNewDomMessage
  ): Promise<void> {
    if (entry.closed || entry.page.isClosed()) {
      return;
    }
    entry.lastActivityAt = Date.now();

    // 1. Save message text & metadata immediately so fast unsends are NEVER blocked behind slow media downloads
    this.db.saveCachedMessage(
      {
        localMsgId: msg.localMsgId,
        threadId: entry.threadId,
        senderName: msg.senderName,
        senderKey: msg.senderKey,
        isSelf: msg.isSelf,
        textContent: msg.textContent,
        specialIcon: msg.specialIcon ?? null,
        stickerId: msg.stickerId ?? null,
        stickerUri: msg.stickerUri ?? null,
        hasOversizedMedia: false,
        unsendHandled: false,
        createdAt: Date.now()
      },
      []
    );

    // 2. Decoupled concurrency-limited media harvesting per tab
    if (!msg.isSelf && msg.media && msg.media.length > 0) {
      this.scheduleBackgroundHarvest(entry, msg);
    }

    // 3. Forward live peer text messages to isolated command queue when actively monitoring
    if (
      !msg.isInitialScan &&
      !msg.isSelf &&
      !this.isBotSenderKey(msg.senderKey) &&
      msg.textContent.trim().length > 0 &&
      this.onIncomingChatMessage &&
      this.sessionManager.getStatus() === 'MONITORING'
    ) {
      this.enqueueTabCommand(entry, async () => {
        const handler = this.onIncomingChatMessage;
        if (!handler || this.sessionManager.getStatus() !== 'MONITORING') {
          return;
        }
        const effectiveSenderName = this.resolveEffectiveSenderName(
          entry.threadId,
          msg.senderName,
          msg.senderKey
        );
        await handler({
          threadId: entry.threadId,
          senderName: effectiveSenderName,
          senderKey: msg.senderKey,
          isSelf: false,
          textContent: msg.textContent
        });
      });
    }

    await this.scrollChatToBottom(entry.page);
  }

  private scheduleBackgroundHarvest(entry: WatchedTabEntry, msg: ObservedDomMessage): void {
    const runTask = async () => {
      if (entry.closed || entry.page.isClosed()) {
        return;
      }
      try {
        const harvested = await this.harvester.harvestForMessage(
          entry.page,
          entry.threadId,
          msg
        );
        if (harvested.attachments.length > 0 || harvested.hasOversizedMedia) {
          this.db.addCachedAttachments(
            msg.localMsgId,
            harvested.attachments,
            harvested.hasOversizedMedia
          );
        }
      } catch {
        // Keep text message cached even if media download fails
      }
    };

    const promise = new Promise<void>((resolve) => {
      const start = () => {
        entry.activeHarvestCount++;
        void runTask().finally(() => {
          entry.activeHarvestCount = Math.max(0, entry.activeHarvestCount - 1);
          entry.inFlightHarvests.delete(msg.localMsgId);
          const next = entry.pendingHarvestRunners.shift();
          if (next) {
            next();
          }
          resolve();
        });
      };

      if (entry.activeHarvestCount < MAX_CONCURRENT_HARVESTS_PER_TAB) {
        start();
      } else {
        entry.pendingHarvestRunners.push(start);
      }
    });

    entry.inFlightHarvests.set(msg.localMsgId, promise);
  }

  private async handleMessageEdited(
    entry: WatchedTabEntry,
    edit: ObservedDomEdit
  ): Promise<void> {
    if (entry.closed) {
      return;
    }
    this.db.updateCachedMessageText(edit.localMsgId, edit.newTextContent);
  }

  private async handleMessageMediaAdded(
    entry: WatchedTabEntry,
    update: ObservedDomMediaUpdate
  ): Promise<void> {
    if (entry.closed || entry.page.isClosed()) {
      return;
    }
    const cached = this.db.getCachedMessage(update.localMsgId);
    if (!cached || cached.unsendHandled) {
      return;
    }
    if (update.specialIcon && !cached.specialIcon) {
      this.db.updateCachedMessageSpecialIcon(update.localMsgId, update.specialIcon);
    }
    if (update.stickerId && update.stickerUri && !cached.stickerId) {
      this.db.updateCachedMessageNativeSticker(
        update.localMsgId,
        update.stickerId,
        update.stickerUri
      );
    }
    if (
      !update.isSelf &&
      update.media.length > 0 &&
      cached.attachments.length === 0 &&
      !entry.inFlightHarvests.has(update.localMsgId)
    ) {
      this.scheduleBackgroundHarvest(entry, {
        localMsgId: update.localMsgId,
        senderName: update.senderName,
        senderKey: update.senderKey,
        isSelf: update.isSelf,
        textContent: cached.textContent,
        specialIcon: update.specialIcon ?? cached.specialIcon ?? null,
        media: update.media
      });
    }
  }

  private async handleMessageUnsent(
    entry: WatchedTabEntry,
    unsend: ObservedDomUnsend
  ): Promise<void> {
    if (entry.closed || entry.page.isClosed()) {
      return;
    }
    entry.lastActivityAt = Date.now();

    // Native stickers with stickerId + stickerUri can be resent immediately without waiting for fallback GIF transcoding
    const preCached = this.db.getCachedMessage(unsend.localMsgId);
    const hasImmediateNativeSticker = Boolean(preCached?.stickerId && preCached?.stickerUri);

    // If media for this specific unsent message is still downloading, wait briefly (max 6s)
    const inFlight = entry.inFlightHarvests.get(unsend.localMsgId);
    if (inFlight && !hasImmediateNativeSticker) {
      await Promise.race([
        inFlight,
        new Promise<void>((resolve) => setTimeout(resolve, UNSEND_HARVEST_WAIT_CAP_MS))
      ]);
    }

    const cached = this.db.getCachedMessage(unsend.localMsgId);
    if (!cached || cached.unsendHandled) {
      return;
    }

    const runtimeStatus = this.sessionManager.getStatus();
    const settings = this.db.getSettings();
    const groupRecord = this.db.getGroup(entry.threadId);
    if (
      runtimeStatus !== 'MONITORING' ||
      !settings.listeningEnabled ||
      groupRecord?.antiUnsendEnabled === false
    ) {
      this.db.markUnsendHandled(unsend.localMsgId);
      return;
    }

    // Atomically claim handling once to guarantee zero duplicate resends
    if (!this.db.markUnsendHandled(unsend.localMsgId)) {
      return;
    }

    const groupName = groupRecord?.name ?? entry.threadId;

    await this.reconcileUnresolvedIgnoreRules();

    const effectiveSenderName = this.resolveEffectiveSenderName(
      entry.threadId,
      cached.senderName,
      cached.senderKey
    );

    const ignoreDecision = shouldIgnoreUnsend({
      message: { ...cached, senderName: effectiveSenderName },
      isSystemSelfUnsend: unsend.isSystemSelfUnsend,
      botSenderKey: settings.botSenderKey,
      botName: settings.botName,
      rules: this.db.listIgnoredUsers()
    });

    const loggedTextContent =
      cached.textContent ||
      (cached.specialIcon === 'like'
        ? '👍 (Nút Like)'
        : cached.stickerId
          ? '🎭 (Nhãn dán)'
          : '');

    if (ignoreDecision.ignore) {
      if (ignoreDecision.reason === 'rule') {
        const logEntry = this.db.recordUnsendLog({
          threadId: entry.threadId,
          groupName,
          senderName: effectiveSenderName,
          textContent: loggedTextContent,
          mediaCount: cached.attachments.length,
          actionTaken: 'IGNORED',
          errorMessage: null
        });
        this.onEvent?.({ type: 'unsend_logged', entry: logEntry });
      }
      return;
    }

    const resendResult = await this.composer.enqueueResend(entry.page, {
      threadId: entry.threadId,
      template: settings.resendTemplate,
      senderName: effectiveSenderName,
      textContent: cached.textContent,
      specialIcon: cached.specialIcon ?? null,
      stickerId: cached.stickerId ?? null,
      stickerUri: cached.stickerUri ?? null,
      stickerLabel: cached.attachments.find((a) => a.mediaType === 'sticker')?.originalName ?? null,
      attachments: cached.attachments,
      hasOversizedMedia: cached.hasOversizedMedia
    });

    const logEntry = this.db.recordUnsendLog({
      threadId: entry.threadId,
      groupName,
      senderName: effectiveSenderName,
      textContent: loggedTextContent,
      mediaCount: resendResult.sent
        ? resendResult.attachedCount
        : Math.max(cached.attachments.length, cached.stickerId ? 1 : 0),
      actionTaken: resendResult.sent ? 'RESENT' : 'FAILED',
      errorMessage: resendResult.sent ? null : (resendResult.error ?? 'Failed to resend message')
    });
    if (!resendResult.sent) {
      this.logger?.warn('Failed to resend unsent message', {
        threadId: entry.threadId,
        senderName: effectiveSenderName,
        error: resendResult.error ?? 'Unknown error'
      });
    }
    this.onEvent?.({ type: 'unsend_logged', entry: logEntry });
  }

  private async reconcileUnresolvedIgnoreRules(): Promise<void> {
    const resolver = (
      this.sessionManager as unknown as {
        resolveProfileSenderKey?: (raw: string) => Promise<string | null>;
      }
    ).resolveProfileSenderKey;
    if (typeof resolver !== 'function' || !this.sessionManager.getContext()) {
      return;
    }

    const rules = this.db.listIgnoredUsers();
    for (const rule of rules) {
      if (rule.matchType !== 'sender_key' || rule.resolvedSenderKey) {
        continue;
      }
      const norm = normalizeSenderKey(rule.matchValue);
      if (/^[1-9]\d{4,24}$/.test(norm)) {
        this.db.setIgnoredUserResolvedKey(rule.id, norm);
        continue;
      }
      if (!norm || this.attemptedRuleResolutions.has(rule.id)) {
        continue;
      }
      if (this.attemptedRuleResolutions.size >= MAX_ATTEMPTED_RULE_RESOLUTIONS) {
        this.attemptedRuleResolutions.clear();
      }
      this.attemptedRuleResolutions.add(rule.id);
      try {
        const resolved = await resolver.call(this.sessionManager, rule.matchValue);
        if (resolved) {
          this.db.setIgnoredUserResolvedKey(rule.id, resolved);
        }
      } catch {
        // Keep unresolved if network is unavailable
      }
    }
  }

  private async dismissOverlayDialogs(page: Page): Promise<void> {
    if (page.isClosed()) {
      return;
    }
    const confirmSkipSelector = [
      '[role="dialog"] [aria-label="Không khôi phục tin nhắn"]',
      '[role="dialog"] [aria-label="Don\'t restore messages"]',
      '[role="dialog"] [aria-label="Continue without restoring"]',
      '[role="dialog"] [aria-label="Tiếp tục mà không khôi phục"]'
    ].join(', ');
    const closeSelector =
      '[role="dialog"] [aria-label="Đóng"], [role="dialog"] [aria-label="Close"]';

    try {
      for (let round = 0; round < 3; round++) {
        const dialogCount = await page.locator('[role="dialog"]').count().catch(() => 0);
        if (dialogCount === 0) {
          return;
        }
        const confirmBtns = page.locator(confirmSkipSelector);
        const confirmCount = await confirmBtns.count().catch(() => 0);
        let clicked = false;
        for (let i = confirmCount - 1; i >= 0; i--) {
          const btn = confirmBtns.nth(i);
          if (await btn.isVisible().catch(() => false)) {
            await btn.click({ timeout: 800 }).catch(() => {});
            clicked = true;
            break;
          }
        }
        if (!clicked) {
          const closeBtns = page.locator(closeSelector);
          const closeCount = await closeBtns.count().catch(() => 0);
          for (let i = closeCount - 1; i >= 0; i--) {
            const btn = closeBtns.nth(i);
            if (await btn.isVisible().catch(() => false)) {
              await btn.click({ timeout: 800 }).catch(() => {});
              clicked = true;
              break;
            }
          }
        }
        if (!clicked) {
          break;
        }
        await page.waitForTimeout(200);
      }
    } catch {
      // Ignore if dialog closes concurrently
    }
  }

  private async scrollChatToBottom(page: Page): Promise<void> {
    if (page.isClosed()) {
      return;
    }
    await page
      .evaluate(() => {
        const w = window as unknown as { __auScrollEl?: Element | null };
        const cached = w.__auScrollEl;
        if (cached && cached.isConnected && cached.scrollHeight > cached.clientHeight) {
          if (cached.scrollTop + cached.clientHeight < cached.scrollHeight - 4) {
            cached.scrollTop = cached.scrollHeight;
          }
          return;
        }
        const main = document.querySelector('[role="main"]') ?? document.querySelector('main');
        if (!main) return;
        const candidates = [main, ...Array.from(main.querySelectorAll('div'))];
        let best: Element | null = null;
        let bestOverflow = 0;
        for (const el of candidates) {
          const overflow = el.scrollHeight - el.clientHeight;
          if (overflow > bestOverflow) {
            bestOverflow = overflow;
            best = el;
          }
        }
        if (best) {
          w.__auScrollEl = best;
          best.scrollTop = best.scrollHeight;
        }
      })
      .catch(() => {});
  }

  private updateWatchdogLifecycle(): void {
    if (this.tabs.size > 0 && !this.watchdogTimer) {
      this.watchdogTimer = setInterval(() => {
        void this.runWatchdogTick();
      }, this.watchdogIntervalMs);
      this.watchdogTimer.unref?.();
    } else if (this.tabs.size === 0 && this.watchdogTimer) {
      this.stopWatchdog();
    }
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private async runWatchdogTick(): Promise<void> {
    if (this.watchdogRunning) {
      return;
    }
    const status = this.sessionManager.getStatus();
    if (status !== 'MONITORING' && status !== 'PAUSED') {
      return;
    }

    this.watchdogRunning = true;
    try {
      const now = Date.now();
      let needsSync = false;
      let recycledOneThisTick = false;

      for (const entry of this.tabs.values()) {
        if (entry.closed) {
          continue;
        }
        if (entry.page.isClosed()) {
          needsSync = true;
          continue;
        }
        if (entry.crashed || entry.status === 'error') {
          try {
            await this.harvester.installPageHooks(entry.page);
            await entry.page.goto(entry.threadUrl, { waitUntil: 'domcontentloaded' });
            if (isAuthOrCheckpointUrl(entry.page.url())) {
              entry.status = 'error';
              this.emitStateUpdated();
              continue;
            }
            await this.dismissOverlayDialogs(entry.page);
            await entry.page.evaluate(this.probeBootstrapScript).catch(() => {});
            await this.scrollChatToBottom(entry.page);
            entry.crashed = false;
            entry.openedAt = Date.now();
            entry.lastActivityAt = entry.openedAt;
            entry.status = 'listening';
            this.logger?.info('Recovered errored group tab', { threadId: entry.threadId });
            this.emitStateUpdated();
          } catch (err) {
            entry.status = 'error';
            this.logger?.warn('Group tab recovery failed', {
              threadId: entry.threadId,
              error: err instanceof Error ? err.message : String(err)
            });
            this.emitStateUpdated();
          }
          continue;
        }

        // Safe rolling tab recycle: refresh at most 1 long-lived idle tab per watchdog tick to bound Chromium RAM
        if (
          !recycledOneThisTick &&
          entry.status === 'listening' &&
          this.tabRecycleMaxAgeMs > 0 &&
          now - entry.openedAt >= this.tabRecycleMaxAgeMs &&
          now - entry.lastActivityAt >= this.tabIdleBeforeRecycleMs &&
          entry.activeHarvestCount === 0
        ) {
          recycledOneThisTick = true;
          try {
            await this.harvester.installPageHooks(entry.page);
            await entry.page.goto(entry.threadUrl, { waitUntil: 'domcontentloaded' });
            if (isAuthOrCheckpointUrl(entry.page.url())) {
              entry.status = 'error';
              this.emitStateUpdated();
              continue;
            }
            await this.dismissOverlayDialogs(entry.page);
            await entry.page.evaluate(this.probeBootstrapScript).catch(() => {});
            await this.scrollChatToBottom(entry.page);
            entry.openedAt = Date.now();
            entry.lastActivityAt = entry.openedAt;
            this.logger?.info('Recycled idle group tab to keep Chromium memory bounded', {
              threadId: entry.threadId
            });
          } catch (err) {
            entry.status = 'error';
            this.logger?.warn('Rolling tab recycle failed', {
              threadId: entry.threadId,
              error: err instanceof Error ? err.message : String(err)
            });
            this.emitStateUpdated();
          }
          continue;
        }

        await entry.page
          .evaluate(() => {
            const w = window as unknown as { __auEnsureProbe?: () => boolean };
            w.__auEnsureProbe?.();
          })
          .catch(() => {});
        await this.scrollChatToBottom(entry.page);
      }

      if (needsSync) {
        await this.syncTabs();
      }
    } finally {
      this.watchdogRunning = false;
    }
  }

  private async closeSingleTab(threadId: string): Promise<void> {
    const entry = this.tabs.get(threadId);
    if (!entry) {
      return;
    }
    entry.closed = true;
    this.tabs.delete(threadId);
    if (!entry.page.isClosed()) {
      await entry.page.close().catch(() => {});
    }
  }

  private async closeAllTabsInternal(): Promise<void> {
    const threadIds = Array.from(this.tabs.keys());
    for (const threadId of threadIds) {
      await this.closeSingleTab(threadId);
    }
  }

  private emitStateUpdated(): void {
    this.onEvent?.({
      type: 'state_updated',
      status: this.sessionManager.getStatus(),
      tabStatuses: this.getTabStatuses()
    });
  }

  private isSessionAllowedToSend(allowWhenPaused?: boolean): boolean {
    const status = this.sessionManager.getStatus();
    return status === 'MONITORING' || (allowWhenPaused === true && status === 'PAUSED');
  }

  private isBotSenderKey(senderKey: string | null): boolean {
    if (!senderKey) {
      return false;
    }
    const normalizedMsgKey = normalizeSenderKey(senderKey);
    if (!normalizedMsgKey) {
      return false;
    }
    const botSenderKey = this.db.getSettings().botSenderKey;
    const normalizedBotKey = botSenderKey ? normalizeSenderKey(botSenderKey) : '';
    return normalizedBotKey !== '' && normalizedMsgKey === normalizedBotKey;
  }

  private resolveEffectiveSenderName(
    threadId: string,
    senderName: string,
    senderKey: string | null
  ): string {
    let effectiveSenderName = senderName;
    if (senderKey) {
      const bestKnownName = this.db.getBestSenderNameForKey(threadId, senderKey);
      if (bestKnownName) {
        const curTrimmed = effectiveSenderName.trim();
        const curWords = curTrimmed ? curTrimmed.split(/\s+/).length : 0;
        const bestWords = bestKnownName.split(/\s+/).length;
        if (
          !curTrimmed ||
          curTrimmed === 'Unknown' ||
          bestWords > curWords ||
          (bestWords === curWords && bestKnownName.length > curTrimmed.length)
        ) {
          effectiveSenderName = bestKnownName;
        }
      }
    }
    return effectiveSenderName;
  }

  private runExclusiveSync<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.syncChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.syncChain = prev.then(() => gate);

    return (async () => {
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    })();
  }
}
