import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import type { IncomingBotMessage } from '../bot/types.js';
import { shouldTranslateChinese } from '../core/chinese-detector.js';
import type { EventMessageSender } from '../core/event-scheduler.js';
import { normalizeSenderKey, shouldIgnoreUnsend } from '../core/ignore-filter.js';
import { formatResendText } from '../core/message-formatter.js';
import type { TabActionLock } from '../core/tab-action-lock.js';
import type { AppLogger, SpecialIconType, WsServerEvent } from '../shared/types.js';
import type { CacheCleaner } from '../storage/cache-cleaner.js';
import type { AppDatabase } from '../storage/database.js';
import type { GeminiTranslator } from './gemini-translator.js';
import type { MediaDownloader } from './media-downloader.js';
import {
  formatErrorDetail,
  isGenericFacebookName,
  type MessengerApiClient,
  type MqttIncomingEvent
} from './mqtt-types.js';
import type { SessionManager } from './session-manager.js';

export type IncomingChatMessageHandler = (msg: IncomingBotMessage) => Promise<void> | void;

export const DEFAULT_LIKE_STICKER_ID = '369239263222822';
export const LIKE_STICKER_IDS = new Set([
  '369239263222822',
  '369239343222814',
  '369239383222810'
]);

const MAX_USER_NAME_CACHE_SIZE = 1000;
const DEFAULT_MIN_SEND_DELAY_MS = 1000;
const DEFAULT_PENDING_DOWNLOAD_WAIT_MS = 8000;
const MAX_TRANSLATE_CONTEXT_COUNT = 20;

function redactSecret(message: string, secret: string): string {
  if (!secret) {
    return message;
  }
  return message.split(secret).join('[REDACTED]');
}

export interface MqttBotEngineDeps {
  db: AppDatabase;
  sessionManager: SessionManager;
  downloader: MediaDownloader;
  actionLock: TabActionLock;
  cacheCleaner?: CacheCleaner;
  onEvent?: (ev: WsServerEvent) => void;
  onIncomingChatMessage?: IncomingChatMessageHandler;
  translator?: Pick<GeminiTranslator, 'translateChineseToVietnamese'>;
  envGeminiApiKey?: string;
  logger?: AppLogger;
  minSendDelayMs?: number;
  pendingDownloadWaitMs?: number;
}

export class MqttBotEngine implements EventMessageSender {
  private readonly db: AppDatabase;
  private readonly sessionManager: SessionManager;
  private readonly downloader: MediaDownloader;
  private readonly actionLock: TabActionLock;
  private readonly cacheCleaner?: CacheCleaner;
  private readonly onEvent?: (ev: WsServerEvent) => void;
  private onIncomingChatMessage?: IncomingChatMessageHandler;
  private readonly translator?: Pick<GeminiTranslator, 'translateChineseToVietnamese'>;
  private readonly envGeminiApiKey?: string;
  private readonly logger?: AppLogger;
  private readonly minSendDelayMs: number;
  private readonly pendingDownloadWaitMs: number;

  private started = false;
  private runEpoch = 0;
  private attachedClient: MessengerApiClient | null = null;
  private unsubClient: (() => void) | null = null;
  private unsubStatus: (() => void) | null = null;
  private unsubListen: (() => void) | null = null;

  private readonly userNameCache = new Map<string, string>();
  private readonly inFlightUserLookups = new Map<string, Promise<string>>();
  private readonly inFlightDownloads = new Map<string, Promise<void>>();
  private readonly threadIngestQueues = new Map<string, Promise<void>>();
  private readonly commandQueues = new Map<string, Promise<void>>();
  private readonly translationQueues = new Map<string, Promise<void>>();
  private readonly activeUnsendOps = new Set<Promise<void>>();
  private readonly activeDbOps = new Set<Promise<unknown>>();
  private readonly pendingWaitCancelers = new Set<() => void>();
  private readonly lastSentAtByThread = new Map<string, number>();

  constructor(deps: MqttBotEngineDeps) {
    this.db = deps.db;
    this.sessionManager = deps.sessionManager;
    this.downloader = deps.downloader;
    this.actionLock = deps.actionLock;
    this.cacheCleaner = deps.cacheCleaner;
    this.onEvent = deps.onEvent;
    this.onIncomingChatMessage = deps.onIncomingChatMessage;
    this.translator = deps.translator;
    this.envGeminiApiKey = deps.envGeminiApiKey;
    this.logger = deps.logger;
    this.minSendDelayMs = Math.max(0, deps.minSendDelayMs ?? DEFAULT_MIN_SEND_DELAY_MS);
    this.pendingDownloadWaitMs = Math.max(
      0,
      deps.pendingDownloadWaitMs ?? DEFAULT_PENDING_DOWNLOAD_WAIT_MS
    );
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.runEpoch += 1;
    this.started = true;

    this.unsubClient = this.sessionManager.addClientListener((client) => {
      this.attachClient(client);
    });
    this.unsubStatus = this.sessionManager.addStatusListener(() => {
      this.emitStateUpdated();
    });

    this.attachClient(this.sessionManager.getClient());
  }

  async stop(): Promise<void> {
    if (!this.started && !this.unsubClient && !this.unsubStatus && !this.unsubListen) {
      return;
    }
    this.started = false;
    this.runEpoch += 1;

    this.unsubListen?.();
    this.unsubListen = null;
    this.attachedClient = null;

    this.unsubClient?.();
    this.unsubClient = null;

    this.unsubStatus?.();
    this.unsubStatus = null;

    for (const cancelWait of this.pendingWaitCancelers) {
      cancelWait();
    }
    this.pendingWaitCancelers.clear();

    await Promise.allSettled([
      ...this.threadIngestQueues.values(),
      ...this.activeUnsendOps,
      ...this.commandQueues.values(),
      ...this.translationQueues.values(),
      ...this.activeDbOps
    ]);

    this.threadIngestQueues.clear();
    this.commandQueues.clear();
    this.translationQueues.clear();
    this.inFlightDownloads.clear();
    this.inFlightUserLookups.clear();
    this.userNameCache.clear();
    this.lastSentAtByThread.clear();
  }

  setIncomingChatMessageHandler(handler: IncomingChatMessageHandler | undefined): void {
    this.onIncomingChatMessage = handler;
  }

  getTabStatuses(): Record<string, 'listening' | 'loading' | 'error' | 'off'> {
    const isMonitoring = this.sessionManager.getStatus() === 'MONITORING';
    const statuses: Record<string, 'listening' | 'loading' | 'error' | 'off'> = {};
    for (const group of this.db.listGroups()) {
      statuses[group.threadId] = isMonitoring && group.isMonitored ? 'listening' : 'off';
    }
    return statuses;
  }

  async syncTabs(): Promise<void> {
    this.emitStateUpdated();
  }

  async sendMessageToGroup(
    threadId: string,
    payload: { text: string; attachmentPaths?: string[]; allowWhenPaused?: boolean }
  ): Promise<{ sent: boolean; error?: string }> {
    if (!this.isSessionAllowedToSend(payload.allowWhenPaused)) {
      return { sent: false, error: 'Phiên Messenger chưa sẵn sàng để gửi tin nhắn' };
    }
    if (!this.sessionManager.getClient()) {
      return { sent: false, error: 'Chưa có kết nối Messenger MQTT đang hoạt động' };
    }

    return this.actionLock.runExclusive(threadId, async () => {
      if (!this.isSessionAllowedToSend(payload.allowWhenPaused)) {
        return { sent: false, error: 'Phiên Messenger chưa sẵn sàng để gửi tin nhắn' };
      }
      const client = this.sessionManager.getClient();
      if (!client) {
        return { sent: false, error: 'Chưa có kết nối Messenger MQTT đang hoạt động' };
      }

      await this.waitForSendPacing(threadId);

      const messagePayload: { body?: string; attachmentPaths?: string[] } = {
        body: payload.text
      };
      if (payload.attachmentPaths && payload.attachmentPaths.length > 0) {
        messagePayload.attachmentPaths = payload.attachmentPaths;
      }

      try {
        await client.sendMessage(threadId, messagePayload);
        return { sent: true };
      } catch (err) {
        const message = formatErrorDetail(err);
        return { sent: false, error: message };
      } finally {
        this.lastSentAtByThread.set(threadId, Date.now());
      }
    });
  }

  private attachClient(client: MessengerApiClient | null): void {
    if (!this.started) {
      return;
    }
    if (client === this.attachedClient && (client === null || this.unsubListen !== null)) {
      return;
    }

    this.unsubListen?.();
    this.unsubListen = null;
    this.attachedClient = client;

    if (!client) {
      return;
    }

    const epoch = this.runEpoch;
    this.unsubListen = client.listen(
      (event) => {
        if (!this.started || epoch !== this.runEpoch || client !== this.attachedClient) {
          return;
        }
        this.dispatchIncomingEvent(event, epoch);
      },
      (err) => {
        if (!this.started || epoch !== this.runEpoch || client !== this.attachedClient) {
          return;
        }
        this.sessionManager.handleStreamError(err);
      }
    );
  }

  private dispatchIncomingEvent(event: MqttIncomingEvent, epoch: number): void {
    if (!this.started || epoch !== this.runEpoch) {
      return;
    }

    const group = this.db.getGroup(event.threadId);
    if (!group || !group.isMonitored) {
      return;
    }

    if (event.type === 'message') {
      if (this.isBotOrSelfSender(event.senderId, this.sessionManager.getClient())) {
        return;
      }
      this.enqueueThreadIngest(event.threadId, epoch, () => this.handleIncomingMessage(event, epoch));
      return;
    }

    if (event.type === 'message_unsend') {
      const priorIngest = this.threadIngestQueues.get(event.threadId) ?? Promise.resolve();
      const op = priorIngest
        .catch(() => {})
        .then(() => {
          if (!this.started || epoch !== this.runEpoch) {
            return;
          }
          return this.handleMessageUnsent(event, epoch);
        })
        .catch((err) => {
          this.logger?.warn('Error handling MQTT message_unsend event', {
            threadId: event.threadId,
            messageId: event.messageId,
            error: err instanceof Error ? err.message : String(err)
          });
        })
        .finally(() => {
          this.activeUnsendOps.delete(op);
        });
      this.activeUnsendOps.add(op);
    }
  }

  private enqueueThreadIngest(threadId: string, epoch: number, task: () => Promise<void>): void {
    const prev = this.threadIngestQueues.get(threadId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        if (!this.started || epoch !== this.runEpoch) {
          return;
        }
        await task();
      })
      .catch((err) => {
        this.logger?.warn('Error handling MQTT incoming message', {
          threadId,
          error: err instanceof Error ? err.message : String(err)
        });
      })
      .finally(() => {
        if (this.threadIngestQueues.get(threadId) === next) {
          this.threadIngestQueues.delete(threadId);
        }
      });
    this.threadIngestQueues.set(threadId, next);
  }

  private enqueueCommand(threadId: string, epoch: number, task: () => Promise<void>): void {
    const prev = this.commandQueues.get(threadId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        if (!this.started || epoch !== this.runEpoch) {
          return;
        }
        await task();
      })
      .catch((err) => {
        this.logger?.warn('Bot command queue task failed', {
          threadId,
          error: err instanceof Error ? err.message : String(err)
        });
      })
      .finally(() => {
        if (this.commandQueues.get(threadId) === next) {
          this.commandQueues.delete(threadId);
        }
      });
    this.commandQueues.set(threadId, next);
  }

  private enqueueTranslation(threadId: string, epoch: number, task: () => Promise<void>): void {
    const prev = this.translationQueues.get(threadId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        if (!this.started || epoch !== this.runEpoch) {
          return;
        }
        await task();
      })
      .catch((err) => {
        const rawError = err instanceof Error ? err.message : String(err);
        const redacted = redactSecret(
          redactSecret(rawError, this.resolveGeminiApiKey()),
          (this.envGeminiApiKey ?? '').trim()
        );
        this.logger?.warn('Chinese translation queue task failed', {
          threadId,
          error: redacted
        });
      })
      .finally(() => {
        if (this.translationQueues.get(threadId) === next) {
          this.translationQueues.delete(threadId);
        }
      });
    this.translationQueues.set(threadId, next);
  }

  private resolveGeminiApiKey(): string {
    return this.db.getGeminiApiKey().trim() || (this.envGeminiApiKey ?? '').trim();
  }

  private isBotCommandMessage(trimmedBody: string): boolean {
    return /^@bot\b/i.test(trimmedBody) || /^\/event\b/i.test(trimmedBody);
  }

  private async handleIncomingMessage(
    event: Extract<MqttIncomingEvent, { type: 'message' }>,
    epoch: number
  ): Promise<void> {
    if (!this.started || epoch !== this.runEpoch) {
      return;
    }

    const client = this.sessionManager.getClient();
    if (this.isBotOrSelfSender(event.senderId, client)) {
      return;
    }

    const group = this.db.getGroup(event.threadId);
    if (!group || !group.isMonitored) {
      return;
    }

    const senderName = await this.resolveSenderName(event.threadId, event.senderId, client, epoch);
    if (!this.started || epoch !== this.runEpoch) {
      return;
    }

    const stickerAttachment = event.attachments.find((att) => att.type === 'sticker');
    const stickerId = stickerAttachment?.id?.trim() || null;
    const stickerUri = stickerAttachment?.url?.trim() || null;
    const trimmedBody = event.body.trim();

    let specialIcon: SpecialIconType | null = null;
    if (stickerId && LIKE_STICKER_IDS.has(stickerId)) {
      specialIcon = 'like';
    } else if (
      event.attachments.length === 0 &&
      (trimmedBody === '👍' || trimmedBody === '👍\uFE0F')
    ) {
      specialIcon = 'like';
    }

    const mediaAttachments = event.attachments.filter(
      (att) =>
        att.type !== 'sticker' &&
        att.type !== 'share' &&
        att.type !== 'location' &&
        Boolean(att.url && att.url.trim().length > 0)
    );
    const unresolvedMediaCount = event.attachments.filter(
      (att) =>
        att.type !== 'sticker' &&
        att.type !== 'share' &&
        att.type !== 'location' &&
        (!att.url || att.url.trim().length === 0)
    ).length;
    if (unresolvedMediaCount > 0) {
      this.logger?.warn('Incoming message contains media attachments without downloadable URLs', {
        threadId: event.threadId,
        messageId: event.messageId,
        unresolvedMediaCount
      });
    }

    const richTextLines: string[] = [];
    for (const att of event.attachments) {
      if (att.type === 'share') {
        const parts: string[] = [];
        const title = att.title?.trim();
        const desc = att.description?.trim();
        const url = att.url?.trim();
        if (title) parts.push(`🔗 ${title}`);
        if (desc && desc !== title) parts.push(desc);
        if (url && !event.body.includes(url)) {
          parts.push(title ? url : `🔗 ${url}`);
        }
        if (parts.length > 0) {
          richTextLines.push(parts.join('\n'));
        }
      } else if (att.type === 'location') {
        const parts: string[] = [];
        const title = att.title?.trim();
        const url = att.url?.trim();
        if (title) parts.push(`📍 Vị trí: ${title}`);
        if (url && !event.body.includes(url)) {
          parts.push(title ? url : `📍 ${url}`);
        }
        if (parts.length > 0) {
          richTextLines.push(parts.join('\n'));
        }
      }
    }
    const effectiveTextContent =
      richTextLines.length === 0
        ? event.body
        : trimmedBody.length > 0
          ? `${event.body}\n${richTextLines.join('\n')}`
          : richTextLines.join('\n');

    await this.trackDbOp(
      this.db.saveCachedMessage(
        {
          localMsgId: event.messageId,
          threadId: event.threadId,
          senderName,
          senderKey: event.senderId.trim() || null,
          isSelf: false,
          textContent: effectiveTextContent,
          specialIcon,
          stickerId,
          stickerUri,
          hasOversizedMedia: false,
          failedMediaCount: unresolvedMediaCount,
          unsendHandled: false,
          createdAt: event.timestampMs || Date.now()
        },
        []
      )
    );

    if (!this.started || epoch !== this.runEpoch) {
      return;
    }

    this.cacheCleaner?.notifyMessageCached();

    if (mediaAttachments.length > 0 && !this.inFlightDownloads.has(event.messageId)) {
      let downloadPromise!: Promise<void>;
      downloadPromise = (async () => {
        try {
          const cookieHeader = this.buildCookieHeader(client);
          const userAgent = this.sessionManager.getBrowserProfile?.()?.userAgent;
          const dlOptions =
            cookieHeader || userAgent
              ? {
                  ...(cookieHeader ? { cookieHeader } : {}),
                  ...(userAgent ? { userAgent } : {})
                }
              : undefined;
          const result = await this.downloader.downloadAttachments(
            event.threadId,
            event.messageId,
            mediaAttachments,
            dlOptions
          );
          if (!this.started || epoch !== this.runEpoch) {
            return;
          }
          if (result.attachments.length > 0 || result.hasOversizedMedia || result.failedCount > 0) {
            const cachedAttachments = result.attachments.map((att) => ({
              localMsgId: event.messageId,
              mediaType: att.mediaType,
              filePath: att.filePath,
              fileSize: att.fileSize,
              originalName: att.originalName
            }));
            await this.trackDbOp(
              this.db.addCachedAttachments(
                event.messageId,
                cachedAttachments,
                result.hasOversizedMedia,
                result.failedCount
              )
            );
          }
        } catch (err) {
          this.logger?.warn('Background media download failed', {
            threadId: event.threadId,
            messageId: event.messageId,
            error: err instanceof Error ? err.message : String(err)
          });
          await this.trackDbOp(
            this.db.addCachedAttachments(event.messageId, [], false, mediaAttachments.length)
          ).catch(() => {});
        } finally {
          if (this.inFlightDownloads.get(event.messageId) === downloadPromise) {
            this.inFlightDownloads.delete(event.messageId);
          }
        }
      })();
      this.inFlightDownloads.set(event.messageId, downloadPromise);
    }

    const settings = this.db.getSettings();
    if (
      this.sessionManager.getStatus() === 'MONITORING' &&
      settings.listeningEnabled &&
      group.botCommandsEnabled !== false &&
      trimmedBody.length > 0 &&
      this.onIncomingChatMessage
    ) {
      const incomingMsg: IncomingBotMessage = {
        threadId: event.threadId,
        senderName,
        senderKey: event.senderId.trim() || null,
        isSelf: false,
        textContent: event.body
      };

      this.enqueueCommand(event.threadId, epoch, async () => {
        const handler = this.onIncomingChatMessage;
        if (!this.started || epoch !== this.runEpoch || !handler) {
          return;
        }
        const currentGroup = this.db.getGroup(event.threadId);
        const currentSettings = this.db.getSettings();
        if (
          this.sessionManager.getStatus() !== 'MONITORING' ||
          !currentSettings.listeningEnabled ||
          !currentGroup ||
          !currentGroup.isMonitored ||
          currentGroup.botCommandsEnabled === false
        ) {
          return;
        }
        await handler(incomingMsg);
      });
    }

    if (
      this.translator &&
      this.sessionManager.getStatus() === 'MONITORING' &&
      settings.listeningEnabled &&
      group.autoTranslateEnabled === true &&
      trimmedBody.length > 0 &&
      !this.isBotCommandMessage(trimmedBody) &&
      this.resolveGeminiApiKey().length > 0
    ) {
      this.enqueueTranslation(event.threadId, epoch, () =>
        this.handleIncomingTranslation(event, senderName, epoch)
      );
    }
  }

  private async handleIncomingTranslation(
    event: Extract<MqttIncomingEvent, { type: 'message' }>,
    senderName: string,
    epoch: number
  ): Promise<void> {
    const translator = this.translator;
    if (!this.started || epoch !== this.runEpoch || !translator) {
      return;
    }

    const settings = this.db.getSettings();
    const currentGroup = this.db.getGroup(event.threadId);
    const apiKey = this.resolveGeminiApiKey();
    if (
      this.sessionManager.getStatus() !== 'MONITORING' ||
      !settings.listeningEnabled ||
      !currentGroup ||
      !currentGroup.isMonitored ||
      currentGroup.autoTranslateEnabled !== true ||
      !apiKey
    ) {
      return;
    }

    const knownSenderNames = await this.trackDbOp(
      this.db.listDistinctSenderNamesForThread(event.threadId)
    );
    if (!this.started || epoch !== this.runEpoch) {
      return;
    }

    if (
      !shouldTranslateChinese(event.body, {
        mentions: event.mentions,
        knownSenderNames
      })
    ) {
      return;
    }

    const rawContextCount = Number.isFinite(settings.translateContextCount)
      ? Math.floor(settings.translateContextCount)
      : 0;
    const contextLimit = Math.max(0, Math.min(MAX_TRANSLATE_CONTEXT_COUNT, rawContextCount));
    const context = await this.trackDbOp(
      this.db.getRecentThreadMessages(event.threadId, contextLimit, event.messageId)
    );
    if (!this.started || epoch !== this.runEpoch) {
      return;
    }

    const translated = await translator.translateChineseToVietnamese({
      apiKey,
      model: settings.translateModel,
      senderName,
      text: event.body,
      context
    });
    if (!translated) {
      return;
    }

    const currentSettings = this.db.getSettings();
    const latestGroup = this.db.getGroup(event.threadId);
    if (
      !this.started ||
      epoch !== this.runEpoch ||
      this.sessionManager.getStatus() !== 'MONITORING' ||
      !currentSettings.listeningEnabled ||
      !latestGroup ||
      !latestGroup.isMonitored ||
      latestGroup.autoTranslateEnabled !== true
    ) {
      return;
    }

    const template = currentSettings.translateTemplate?.trim() || '{{translation}}';
    const replyBody = template.replace(/\{\{(translation|sender)\}\}/g, (_match, key: string) =>
      key === 'translation' ? translated : senderName
    );

    await this.actionLock.runExclusive(event.threadId, async () => {
      if (!this.started || epoch !== this.runEpoch) {
        return;
      }
      const client = this.sessionManager.getClient();
      const lockedSettings = this.db.getSettings();
      const lockedGroup = this.db.getGroup(event.threadId);
      if (
        !client ||
        this.sessionManager.getStatus() !== 'MONITORING' ||
        !lockedSettings.listeningEnabled ||
        !lockedGroup ||
        !lockedGroup.isMonitored ||
        lockedGroup.autoTranslateEnabled !== true
      ) {
        return;
      }

      await this.waitForSendPacing(event.threadId);

      try {
        await client.sendMessage(event.threadId, {
          body: replyBody,
          replyToMessageId: event.messageId
        });
      } catch (err) {
        this.logger?.warn('Failed to send Chinese translation reply', {
          threadId: event.threadId,
          messageId: event.messageId,
          error: redactSecret(formatErrorDetail(err), apiKey)
        });
      } finally {
        this.lastSentAtByThread.set(event.threadId, Date.now());
      }
    });
  }

  private async handleMessageUnsent(
    event: Extract<MqttIncomingEvent, { type: 'message_unsend' }>,
    epoch: number
  ): Promise<void> {
    if (!this.started || epoch !== this.runEpoch) {
      return;
    }

    const preStatus = this.sessionManager.getStatus();
    const preSettings = this.db.getSettings();
    const preGroup = this.db.getGroup(event.threadId);
    if (
      preStatus !== 'MONITORING' ||
      !preSettings.listeningEnabled ||
      !preGroup ||
      !preGroup.isMonitored ||
      preGroup.antiUnsendEnabled === false
    ) {
      return;
    }

    const inFlight = this.inFlightDownloads.get(event.messageId);
    if (inFlight) {
      await this.waitForPendingDownload(inFlight);
    }

    if (!this.started || epoch !== this.runEpoch) {
      return;
    }

    const status = this.sessionManager.getStatus();
    const settings = this.db.getSettings();
    const group = this.db.getGroup(event.threadId);
    if (
      status !== 'MONITORING' ||
      !settings.listeningEnabled ||
      !group ||
      !group.isMonitored ||
      group.antiUnsendEnabled === false
    ) {
      return;
    }

    const cached = await this.trackDbOp(this.db.getCachedMessage(event.messageId));
    if (!this.started || epoch !== this.runEpoch) {
      return;
    }
    if (!cached || cached.isSelf || cached.unsendHandled) {
      return;
    }

    const ignoreDecision = shouldIgnoreUnsend({
      message: cached,
      isSystemSelfUnsend: this.isBotOrSelfSender(event.senderId, this.sessionManager.getClient()),
      botSenderKey: settings.botSenderKey,
      botName: settings.botName,
      rules: this.db.listIgnoredUsers()
    });

    const loggedTextContent = this.buildUnsendLogText(cached);

    if (ignoreDecision.ignore) {
      const claimed = await this.trackDbOp(this.db.markUnsendHandled(event.messageId));
      if (!claimed) {
        return;
      }
      if (ignoreDecision.reason === 'rule') {
        const logEntry = await this.trackDbOp(
          this.db.recordUnsendLog({
            threadId: event.threadId,
            groupName: group.name ?? event.threadId,
            senderName: cached.senderName,
            textContent: loggedTextContent,
            mediaCount: cached.attachments.length,
            actionTaken: 'IGNORED',
            errorMessage: null
          })
        );
        this.onEvent?.({ type: 'unsend_logged', entry: logEntry });
      }
      return;
    }

    const claimed = await this.trackDbOp(this.db.markUnsendHandled(event.messageId));
    if (!claimed) {
      return;
    }

    const existingAttachmentPaths: string[] = [];
    let missingAttachmentsCount = 0;
    for (const att of cached.attachments) {
      try {
        await fsp.access(att.filePath, fsConstants.R_OK);
        existingAttachmentPaths.push(att.filePath);
      } catch {
        missingAttachmentsCount += 1;
      }
    }

    const hasNativeStickerOrLike = Boolean(cached.stickerId || cached.specialIcon === 'like');
    const failedMediaCount = cached.failedMediaCount ?? 0;
    const effectiveMissingCount =
      existingAttachmentPaths.length === 0 && hasNativeStickerOrLike
        ? 0
        : missingAttachmentsCount;
    const hasTextContent = cached.textContent.trim().length > 0;
    const hasMediaNotice =
      cached.hasOversizedMedia || failedMediaCount > 0 || effectiveMissingCount > 0;
    const formattedText = formatResendText({
      template: settings.resendTemplate,
      senderName: cached.senderName,
      textContent: cached.textContent,
      hasAttachments: existingAttachmentPaths.length > 0 || hasNativeStickerOrLike,
      hasOversizedMedia: cached.hasOversizedMedia,
      missingAttachmentsCount: effectiveMissingCount,
      failedMediaCount
    });

    let sent = false;
    let errorMessage: string | null = null;
    let sentMediaCount = 0;

    try {
      await this.actionLock.runExclusive(event.threadId, async () => {
        if (!this.started || epoch !== this.runEpoch) {
          throw new Error('Bot engine đã dừng trước khi gửi lại tin nhắn');
        }
        const client = this.sessionManager.getClient();
        if (!client || this.sessionManager.getStatus() !== 'MONITORING') {
          throw new Error('Phiên Messenger chưa sẵn sàng để gửi lại tin nhắn');
        }

        if (
          existingAttachmentPaths.length === 0 &&
          !hasNativeStickerOrLike &&
          !hasTextContent &&
          !hasMediaNotice
        ) {
          throw new Error(
            'Không có nội dung để gửi lại (tin nhắn rỗng hoặc loại đính kèm chưa được hỗ trợ)'
          );
        }

        await this.waitForSendPacing(event.threadId);

        try {
          if (existingAttachmentPaths.length > 0) {
            await client.sendMessage(event.threadId, {
              body: formattedText,
              attachmentPaths: existingAttachmentPaths
            });
            sentMediaCount = existingAttachmentPaths.length;
          } else if (hasNativeStickerOrLike) {
            const stickerId = cached.stickerId || DEFAULT_LIKE_STICKER_ID;
            await client.sendMessage(event.threadId, {
              body: formattedText
            });
            try {
              await client.sendMessage(event.threadId, {
                sticker: stickerId
              });
            } catch (stickerErr) {
              const fallbackSent = await this.trySendStickerUriFallback(
                client,
                event.threadId,
                event.messageId,
                stickerId,
                cached.stickerUri ?? null
              );
              if (!fallbackSent) {
                throw stickerErr;
              }
            }
            sentMediaCount = 1;
          } else {
            if (formattedText.trim().length === 0) {
              throw new Error('Không có nội dung để gửi lại');
            }
            await client.sendMessage(event.threadId, {
              body: formattedText
            });
            sentMediaCount = 0;
          }
        } finally {
          this.lastSentAtByThread.set(event.threadId, Date.now());
        }
      });
      sent = true;
    } catch (err) {
      sent = false;
      errorMessage = formatErrorDetail(err);
      this.logger?.warn('Failed to resend unsent message', {
        threadId: event.threadId,
        messageId: event.messageId,
        senderName: cached.senderName,
        error: errorMessage
      });
    }

    const logEntry = await this.trackDbOp(
      this.db.recordUnsendLog({
        threadId: event.threadId,
        groupName: group.name ?? event.threadId,
        senderName: cached.senderName,
        textContent: loggedTextContent,
        mediaCount: sent
          ? sentMediaCount
          : Math.max(cached.attachments.length, hasNativeStickerOrLike ? 1 : 0),
        actionTaken: sent ? 'RESENT' : 'FAILED',
        errorMessage
      })
    );
    this.onEvent?.({ type: 'unsend_logged', entry: logEntry });
  }

  private buildUnsendLogText(cached: {
    textContent: string;
    specialIcon?: SpecialIconType | null;
    stickerId?: string | null;
    hasOversizedMedia: boolean;
    failedMediaCount?: number;
    attachments: Array<{ mediaType: string }>;
  }): string {
    if (cached.textContent.trim().length > 0) {
      return cached.textContent;
    }
    if (cached.specialIcon === 'like') {
      return '👍 (Nút Like)';
    }
    if (cached.stickerId) {
      return '🎭 (Nhãn dán)';
    }
    if (cached.attachments.length > 0) {
      const counts = new Map<string, number>();
      for (const att of cached.attachments) {
        counts.set(att.mediaType, (counts.get(att.mediaType) ?? 0) + 1);
      }
      const labels: string[] = [];
      for (const [type, count] of counts.entries()) {
        switch (type) {
          case 'image':
            labels.push(`🖼️ (${count} ảnh)`);
            break;
          case 'video':
            labels.push(`🎥 (${count} video)`);
            break;
          case 'audio':
            labels.push(`🎵 (${count} âm thanh)`);
            break;
          case 'sticker':
            labels.push(`🎭 (${count} nhãn dán)`);
            break;
          default:
            labels.push(`📎 (${count} tệp)`);
            break;
        }
      }
      return labels.join(', ');
    }
    if (cached.hasOversizedMedia) {
      return '📦 (Tệp vượt giới hạn 10MB)';
    }
    if ((cached.failedMediaCount ?? 0) > 0) {
      return `⚠️ (Không tải được ${cached.failedMediaCount} tệp)`;
    }
    return '';
  }

  private async trySendStickerUriFallback(
    client: MessengerApiClient,
    threadId: string,
    messageId: string,
    stickerId: string,
    stickerUri: string | null
  ): Promise<boolean> {
    if (!stickerUri || !/^https?:\/\//i.test(stickerUri.trim())) {
      return false;
    }
    try {
      const cookieHeader = this.buildCookieHeader(client);
      const userAgent = this.sessionManager.getBrowserProfile?.()?.userAgent;
      const dlOptions =
        cookieHeader || userAgent
          ? {
              ...(cookieHeader ? { cookieHeader } : {}),
              ...(userAgent ? { userAgent } : {})
            }
          : undefined;
      const dl = await this.downloader.downloadAttachments(
        threadId,
        `${messageId}-sticker`,
        [
          {
            type: 'photo',
            id: stickerId,
            url: stickerUri.trim(),
            filename: `sticker-${stickerId}.png`,
            fileSize: null
          }
        ],
        dlOptions
      );
      if (dl.attachments.length === 0) {
        return false;
      }
      const fallbackPath = dl.attachments[0].filePath;
      try {
        await client.sendMessage(threadId, {
          attachmentPaths: [fallbackPath]
        });
        return true;
      } finally {
        await fsp.unlink(fallbackPath).catch(() => {});
        await fsp.rmdir(fallbackPath.replace(/[\\/][^\\/]+$/, '')).catch(() => {});
      }
    } catch (fallbackErr) {
      this.logger?.warn('Sticker URI image fallback failed', {
        threadId,
        messageId,
        stickerId,
        error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
      });
      return false;
    }
  }

  private resolveSenderName(
    threadId: string,
    senderId: string,
    client: MessengerApiClient | null,
    epoch = this.runEpoch
  ): Promise<string> {
    const trimmedId = senderId.trim();
    if (!trimmedId) {
      return Promise.resolve('Unknown');
    }

    const cached = this.getLruUserName(trimmedId);
    if (cached !== null) {
      return Promise.resolve(cached);
    }

    const existingLookup = this.inFlightUserLookups.get(trimmedId);
    if (existingLookup) {
      return existingLookup;
    }

    const lookupPromise = (async () => {
      const activeClient = client ?? this.sessionManager.getClient();
      if (activeClient) {
        try {
          const info = await activeClient.getUserInfo([trimmedId]);
          const resolvedName = info?.[trimmedId]?.name?.trim();
          if (resolvedName && !isGenericFacebookName(resolvedName)) {
            if (this.started && epoch === this.runEpoch) {
              this.setLruUserName(trimmedId, resolvedName);
            }
            return resolvedName;
          }
        } catch {
          // Best-effort name resolution; fall back to DB / UID
        }
      }

      const bestDbName = await this.trackDbOp(
        this.db.getBestSenderNameForKey(threadId, trimmedId)
      );
      if (bestDbName && !isGenericFacebookName(bestDbName)) {
        return bestDbName.trim();
      }
      return `Người dùng ${trimmedId}`;
    })().finally(() => {
      if (this.inFlightUserLookups.get(trimmedId) === lookupPromise) {
        this.inFlightUserLookups.delete(trimmedId);
      }
    });

    this.inFlightUserLookups.set(trimmedId, lookupPromise);
    return lookupPromise;
  }

  private getLruUserName(uid: string): string | null {
    const existing = this.userNameCache.get(uid);
    if (existing === undefined) {
      return null;
    }
    this.userNameCache.delete(uid);
    this.userNameCache.set(uid, existing);
    return existing;
  }

  private setLruUserName(uid: string, name: string): void {
    if (this.userNameCache.has(uid)) {
      this.userNameCache.delete(uid);
    } else if (this.userNameCache.size >= MAX_USER_NAME_CACHE_SIZE) {
      const oldestKey = this.userNameCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.userNameCache.delete(oldestKey);
      }
    }
    this.userNameCache.set(uid, name);
  }

  private buildCookieHeader(client: MessengerApiClient | null): string | undefined {
    if (!client) {
      return undefined;
    }
    try {
      const entries = client.getAppState();
      if (!Array.isArray(entries) || entries.length === 0) {
        return undefined;
      }
      const pairs = entries
        .filter((c) => c && typeof c.key === 'string' && c.key.trim().length > 0)
        .map((c) => `${c.key.trim()}=${c.value ?? ''}`);
      return pairs.length > 0 ? pairs.join('; ') : undefined;
    } catch {
      return undefined;
    }
  }

  private isBotOrSelfSender(senderId: string, client: MessengerApiClient | null): boolean {
    const trimmed = senderId.trim();
    if (!trimmed) {
      return false;
    }
    const normSender = normalizeSenderKey(trimmed);

    const clientUid = client?.getCurrentUserId()?.trim() ?? '';
    if (
      clientUid &&
      (trimmed === clientUid || (normSender !== '' && normSender === normalizeSenderKey(clientUid)))
    ) {
      return true;
    }

    const botKey = this.db.getSettings().botSenderKey?.trim() ?? '';
    if (
      botKey &&
      (trimmed === botKey || (normSender !== '' && normSender === normalizeSenderKey(botKey)))
    ) {
      return true;
    }

    return false;
  }

  private isSessionAllowedToSend(allowWhenPaused?: boolean): boolean {
    const status = this.sessionManager.getStatus();
    return status === 'MONITORING' || (allowWhenPaused === true && status === 'PAUSED');
  }

  private async waitForPendingDownload(promise: Promise<void>): Promise<void> {
    if (this.pendingDownloadWaitMs <= 0) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let forceResolve: (() => void) | null = null;

    const timeoutPromise = new Promise<void>((resolve) => {
      forceResolve = resolve;
      timer = setTimeout(resolve, this.pendingDownloadWaitMs);
      timer.unref?.();
    });

    const cancelWaiter = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      forceResolve?.();
    };
    this.pendingWaitCancelers.add(cancelWaiter);

    try {
      await Promise.race([promise.catch(() => {}), timeoutPromise]);
    } finally {
      this.pendingWaitCancelers.delete(cancelWaiter);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    }
  }

  private async waitForSendPacing(threadId: string): Promise<void> {
    if (this.minSendDelayMs <= 0) {
      return;
    }
    const lastAt = this.lastSentAtByThread.get(threadId);
    if (lastAt === undefined) {
      return;
    }
    const remaining = lastAt + this.minSendDelayMs - Date.now();
    if (remaining > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        timer.unref?.();
      });
    }
  }

  private trackDbOp<T>(promise: Promise<T>): Promise<T> {
    this.activeDbOps.add(promise);
    return promise.finally(() => {
      this.activeDbOps.delete(promise);
    });
  }

  private emitStateUpdated(): void {
    this.onEvent?.({
      type: 'state_updated',
      status: this.sessionManager.getStatus(),
      tabStatuses: this.getTabStatuses()
    });
  }
}
