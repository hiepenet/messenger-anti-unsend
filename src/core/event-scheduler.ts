import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AppLogger,
  EventDeliveryKind,
  EventDeliveryStatus,
  EventRecurrence,
  GroupRecord,
  RuntimeStatus,
  ScheduledEvent,
  WsServerEvent
} from '../shared/types.js';
import type { AppDatabase } from '../storage/database.js';
import { parseEventCommand } from './event-command-parser.js';
import {
  computeNextRunAtUtc7,
  formatDateTimeUtc7,
  formatEventAnnouncement,
  formatEventReminder
} from './event-formatter.js';

export interface EventMessageSender {
  sendMessageToGroup(
    threadId: string,
    payload: { text: string; attachmentPaths?: string[]; allowWhenPaused?: boolean }
  ): Promise<{ sent: boolean; error?: string }>;
}

export interface EventSchedulerServiceDeps {
  db: AppDatabase;
  getSessionStatus: () => RuntimeStatus;
  sender: EventMessageSender;
  eventAttachmentsDir: string;
  onEvent?: (event: WsServerEvent) => void;
  logger?: AppLogger;
  pollIntervalMs?: number;
  graceWindowMs?: number;
  commandCooldownMs?: number;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface SendEventNowResult {
  ok: boolean;
  sentCount: number;
  failedCount: number;
  error?: string;
}

export interface IncomingChatMessageInput {
  threadId: string;
  senderName: string;
  senderKey: string | null;
  isSelf: boolean;
  textContent: string;
}

interface TargetGroup {
  threadId: string;
  groupName: string;
}

const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_GRACE_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_COMMAND_COOLDOWN_MS = 3000;
const MAX_COOLDOWN_ENTRIES = 1000;

const RECURRENCE_LABELS: Record<EventRecurrence, string> = {
  once: 'Một lần',
  daily: 'Hàng ngày',
  weekly: 'Hàng tuần',
  monthly: 'Hàng tháng'
};

export class EventSchedulerService {
  private readonly db: AppDatabase;
  private readonly getSessionStatus: () => RuntimeStatus;
  private readonly sender: EventMessageSender;
  private readonly eventAttachmentsDir: string;
  private readonly onEvent?: (event: WsServerEvent) => void;
  private readonly logger?: AppLogger;
  private readonly pollIntervalMs: number;
  private readonly graceWindowMs: number;
  private readonly commandCooldownMs: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private timer: ReturnType<typeof setInterval> | null = null;
  private tickRunning = false;
  private readonly activeOps = new Set<Promise<unknown>>();
  private readonly commandCooldowns = new Map<string, number>();

  constructor(deps: EventSchedulerServiceDeps) {
    this.db = deps.db;
    this.getSessionStatus = deps.getSessionStatus;
    this.sender = deps.sender;
    this.eventAttachmentsDir = path.resolve(deps.eventAttachmentsDir);
    this.onEvent = deps.onEvent;
    this.logger = deps.logger;
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.graceWindowMs = deps.graceWindowMs ?? DEFAULT_GRACE_WINDOW_MS;
    this.commandCooldownMs = deps.commandCooldownMs ?? DEFAULT_COMMAND_COOLDOWN_MS;
    this.nowFn = deps.nowFn ?? (() => Date.now());
    this.sleepFn =
      deps.sleepFn ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = setInterval(() => {
      void this.runTickNow().catch((err) => {
        this.logger?.error('Event scheduler tick failed', err);
      });
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.activeOps.size > 0) {
      await Promise.allSettled([...this.activeOps]);
    }
  }

  private trackOp<T>(promise: Promise<T>): Promise<T> {
    this.activeOps.add(promise);
    return promise.finally(() => {
      this.activeOps.delete(promise);
    });
  }

  async runTickNow(): Promise<void> {
    if (this.tickRunning) {
      return;
    }
    if (this.getSessionStatus() !== 'MONITORING') {
      return;
    }

    const nextWakeAt = this.db.getNextEventWakeAtMs();
    const now = this.nowFn();
    if (nextWakeAt === null || now < nextWakeAt) {
      return;
    }

    this.tickRunning = true;
    return this.trackOp(
      (async () => {
        try {
          const candidates = await this.db.listDueScheduledEvents(now);

          for (const candidate of candidates) {
            if (this.getSessionStatus() !== 'MONITORING') {
              break;
            }
            const current = await this.db.getScheduledEvent(candidate.id);
            if (!current || !current.enabled || current.nextRunAt === null) {
              continue;
            }
            await this.processScheduledEvent(current);
          }
        } finally {
          this.tickRunning = false;
        }
      })()
    );
  }

  async sendEventNow(
    eventId: number,
    options?: { markCompletedIfOnce?: boolean }
  ): Promise<SendEventNowResult> {
    return this.trackOp(this.sendEventNowInternal(eventId, options));
  }

  private async sendEventNowInternal(
    eventId: number,
    options?: { markCompletedIfOnce?: boolean }
  ): Promise<SendEventNowResult> {
    const event = await this.db.getScheduledEvent(eventId);
    if (!event) {
      return { ok: false, sentCount: 0, failedCount: 0, error: 'Không tìm thấy sự kiện.' };
    }

    const status = this.getSessionStatus();
    if (status !== 'MONITORING' && status !== 'PAUSED') {
      const notReadyError = 'Phiên Messenger chưa sẵn sàng để gửi thông báo.';
      if (options?.markCompletedIfOnce && event.recurrence === 'once') {
        await this.db.updateScheduledEvent(event.id, {
          enabled: false,
          status: 'failed',
          nextRunAt: null,
          lastError: notReadyError
        });
        await this.emitEventsUpdated();
      }
      return {
        ok: false,
        sentCount: 0,
        failedCount: 0,
        error: notReadyError
      };
    }

    const now = this.nowFn();
    const allGroups = this.db.listGroups();
    const targetGroups = this.resolveTargetGroups(event, allGroups);

    if (targetGroups.length === 0) {
      const noTargetError = 'Không có nhóm đích để gửi thông báo.';
      await this.db.updateScheduledEvent(
        event.id,
        options?.markCompletedIfOnce && event.recurrence === 'once'
          ? {
              enabled: false,
              nextRunAt: null,
              status: 'failed',
              lastRunAt: now,
              lastError: noTargetError
            }
          : {
              lastRunAt: now,
              lastError: noTargetError
            }
      );
      await this.emitEventsUpdated();
      return { ok: false, sentCount: 0, failedCount: 0, error: noTargetError };
    }

    const settings = this.db.getSettings();
    const displayEventAt = options?.markCompletedIfOnce
      ? event.eventAt
      : (event.nextRunAt ?? event.eventAt);
    const text = formatEventAnnouncement({
      template: settings.eventTemplate,
      creatorName: event.creatorName,
      title: event.title,
      content: event.content,
      eventAt: displayEventAt
    });
    const attachmentPaths = await this.ensureAttachmentsOnDisk(event);
    const occurrenceKey = await this.buildManualOccurrenceKey(event.id, targetGroups, now);

    const result = await this.dispatchToTargetGroups({
      eventId: event.id,
      targetGroups,
      occurrenceKey,
      kind: 'manual',
      text,
      attachmentPaths: attachmentPaths.length > 0 ? attachmentPaths : undefined,
      allowWhenPaused: true,
      interGroupDelayMs: settings.eventInterGroupDelayMs,
      skipIfDelivered: false,
      shouldAbort: async () => {
        const currentStatus = this.getSessionStatus();
        if (currentStatus !== 'MONITORING' && currentStatus !== 'PAUSED') {
          return true;
        }
        return !(await this.db.getScheduledEvent(event.id));
      }
    });

    const latest = await this.db.getScheduledEvent(event.id);
    const interruptedError =
      result.aborted && result.sentCount === 0
        ? 'Phiên Messenger bị gián đoạn khi đang gửi.'
        : null;
    const effectiveError = result.firstError ?? interruptedError;

    if (latest) {
      const finishTime = this.nowFn();
      if (options?.markCompletedIfOnce && latest.recurrence === 'once') {
        await this.db.updateScheduledEvent(event.id, {
          enabled: false,
          nextRunAt: null,
          status: result.sentCount > 0 ? 'completed' : 'failed',
          lastRunAt: finishTime,
          lastError: effectiveError
        });
      } else {
        await this.db.updateScheduledEvent(event.id, {
          lastRunAt: finishTime,
          lastError: effectiveError
        });
      }
      await this.emitEventsUpdated();
    }

    return {
      ok: result.sentCount > 0,
      sentCount: result.sentCount,
      failedCount: result.failedCount,
      ...(effectiveError ? { error: effectiveError } : {})
    };
  }

  async deleteEventWithFiles(eventId: number): Promise<boolean> {
    return this.trackOp(this.deleteEventWithFilesInternal(eventId));
  }

  private async deleteEventWithFilesInternal(eventId: number): Promise<boolean> {
    if (!Number.isInteger(eventId) || eventId <= 0) {
      return false;
    }

    const deleted = await this.db.deleteScheduledEvent(eventId);
    if (!deleted) {
      return false;
    }

    const eventDir = path.resolve(this.eventAttachmentsDir, String(eventId));
    if (this.isInsideEventAttachmentsDir(eventDir)) {
      try {
        await fs.rm(eventDir, { recursive: true, force: true });
      } catch {
        // Best-effort attachment directory cleanup
      }
    }

    await this.emitEventsUpdated();
    return true;
  }

  async handleIncomingChatMessage(input: IncomingChatMessageInput): Promise<boolean> {
    return this.trackOp(this.handleIncomingChatMessageInternal(input));
  }

  private async handleIncomingChatMessageInternal(input: IncomingChatMessageInput): Promise<boolean> {
    if (input.isSelf) {
      return false;
    }

    const settings = this.db.getSettings();
    if (!settings.eventCommandsEnabled) {
      return false;
    }

    const now = this.nowFn();
    const parsed = parseEventCommand(input.textContent, {
      botName: settings.botName,
      nowMs: now
    });
    if (!parsed) {
      return false;
    }

    const identity =
      input.senderKey && input.senderKey.trim().length > 0
        ? input.senderKey.trim()
        : input.senderName.trim().toLowerCase();
    const cooldownKey = `${input.threadId}:${identity}`;
    const lastExecutedAt = this.commandCooldowns.get(cooldownKey);
    if (lastExecutedAt !== undefined && now - lastExecutedAt < this.commandCooldownMs) {
      return true;
    }
    this.recordCooldown(cooldownKey, now);

    const creatorName = await this.resolveCreatorName(
      input.threadId,
      input.senderName,
      input.senderKey
    );

    switch (parsed.kind) {
      case 'help': {
        await this.sendReply(input.threadId, this.formatHelpReply(settings.botName));
        return true;
      }

      case 'list': {
        const upcoming = await this.db.listActiveScheduledEventsForThread(input.threadId, 10);
        await this.sendReply(input.threadId, this.formatListReply(upcoming));
        return true;
      }

      case 'cancel': {
        const existing = await this.db.getScheduledEvent(parsed.eventId);
        if (!existing) {
          await this.sendReply(input.threadId, `❌ Không tìm thấy sự kiện #${parsed.eventId}.`);
          return true;
        }
        const belongsToThread =
          existing.targetScope === 'all_monitored' ||
          existing.targetThreadIds.includes(input.threadId) ||
          existing.originThreadId === input.threadId;
        if (!belongsToThread) {
          await this.sendReply(
            input.threadId,
            `❌ Sự kiện #${parsed.eventId} không áp dụng cho nhóm này.`
          );
          return true;
        }

        const removed = await this.deleteEventWithFiles(parsed.eventId);
        await this.sendReply(
          input.threadId,
          removed
            ? `🗑️ Đã hủy sự kiện #${parsed.eventId} bởi ${creatorName}.`
            : `❌ Không thể hủy sự kiện #${parsed.eventId}.`
        );
        return true;
      }

      case 'error': {
        await this.sendReply(input.threadId, `⚠️ ${parsed.message}`);
        return true;
      }

      case 'create': {
        const nextRunAt =
          parsed.sendImmediately && parsed.recurrence === 'once'
            ? null
            : parsed.sendImmediately
              ? computeNextRunAtUtc7(parsed.eventAt, parsed.recurrence, now)
              : parsed.eventAt;

        const created = await this.db.createScheduledEvent({
          title: parsed.title,
          content: parsed.content,
          creatorName,
          creatorKey: input.senderKey,
          createdSource: 'chat',
          originThreadId: input.threadId,
          targetScope: parsed.targetScope,
          targetThreadIds: parsed.targetScope === 'specific' ? [input.threadId] : [],
          recurrence: parsed.recurrence,
          eventAt: parsed.eventAt,
          nextRunAt,
          remindBeforeMinutes: parsed.remindBeforeMinutes,
          enabled: !(parsed.sendImmediately && parsed.recurrence === 'once'),
          status:
            parsed.sendImmediately && parsed.recurrence === 'once' ? 'running' : 'scheduled'
        });

        await this.emitEventsUpdated();

        if (parsed.sendImmediately) {
          const sendResult = await this.sendEventNow(created.id, { markCompletedIfOnce: true });
          if (
            !sendResult.ok &&
            sendResult.error === 'Không có nhóm đích để gửi thông báo.'
          ) {
            await this.sendReply(input.threadId, `⚠️ ${sendResult.error}`);
          }
          return true;
        }

        const monitoredCount = this.db.listGroups().filter((g) => g.isMonitored).length;
        const scopeLabel =
          created.targetScope === 'all_monitored'
            ? `Tất cả nhóm đang theo dõi (${monitoredCount} nhóm)`
            : 'Nhóm hiện tại';
        const recurrenceLine =
          created.recurrence === 'once' ? '' : ` (${RECURRENCE_LABELS[created.recurrence]})`;
        const remindLine =
          created.remindBeforeMinutes && created.remindBeforeMinutes > 0
            ? `\n⏰ Nhắc trước: ${created.remindBeforeMinutes} phút`
            : '';

        await this.sendReply(
          input.threadId,
          `✅ Đã tạo sự kiện #${created.id}\n` +
            `👤 Người tạo: ${creatorName}\n` +
            `🕒 Thời gian: ${formatDateTimeUtc7(created.eventAt)} (UTC+7)${recurrenceLine}` +
            `${remindLine}\n` +
            `🎯 Phạm vi: ${scopeLabel}\n` +
            `📌 Nội dung: ${this.summarizeText(created.content, 120)}`
        );
        return true;
      }
    }
  }

  private async processScheduledEvent(event: ScheduledEvent): Promise<void> {
    if (event.nextRunAt === null) {
      return;
    }

    const targetRunAt = event.nextRunAt;
    const now = this.nowFn();
    const allGroups = this.db.listGroups();
    const targetGroups = this.resolveTargetGroups(event, allGroups);
    const settings = this.db.getSettings();

    // 1. Advance reminder check
    if (
      event.remindBeforeMinutes !== null &&
      event.remindBeforeMinutes > 0 &&
      event.lastReminderForRunAt !== targetRunAt
    ) {
      const reminderAt = targetRunAt - event.remindBeforeMinutes * 60_000;
      if (now >= reminderAt && now < targetRunAt) {
        if (now - reminderAt <= this.graceWindowMs) {
          const reminderKey = `reminder:${targetRunAt}`;
          const reminderText = formatEventReminder({
            creatorName: event.creatorName,
            title: event.title,
            content: event.content,
            eventAt: targetRunAt,
            remindBeforeMinutes: event.remindBeforeMinutes
          });
          const reminderResult = await this.dispatchToTargetGroups({
            eventId: event.id,
            targetGroups,
            occurrenceKey: reminderKey,
            kind: 'reminder',
            text: reminderText,
            allowWhenPaused: false,
            interGroupDelayMs: settings.eventInterGroupDelayMs,
            skipIfDelivered: true,
            shouldAbort: async () => {
              if (this.getSessionStatus() !== 'MONITORING') return true;
              const latest = await this.db.getScheduledEvent(event.id);
              return !latest || !latest.enabled || latest.nextRunAt !== targetRunAt;
            }
          });

          if (!reminderResult.aborted) {
            await this.db.updateScheduledEvent(event.id, { lastReminderForRunAt: targetRunAt });
            await this.emitEventsUpdated();
          }
        } else {
          await this.db.updateScheduledEvent(event.id, { lastReminderForRunAt: targetRunAt });
          await this.emitEventsUpdated();
        }
        return;
      }
    }

    // 2. Main occurrence check
    if (now < targetRunAt) {
      return;
    }

    const mainKey = `main:${targetRunAt}`;

    if (now - targetRunAt > this.graceWindowMs) {
      const missedTargets =
        targetGroups.length > 0
          ? targetGroups
          : [this.buildOriginPlaceholderTarget(event, allGroups)];

      for (const target of missedTargets) {
        if (!(await this.db.hasEventDelivery(event.id, mainKey, target.threadId))) {
          const logged = await this.db.recordEventDelivery({
            eventId: event.id,
            occurrenceKey: mainKey,
            kind: 'main',
            threadId: target.threadId,
            groupName: target.groupName,
            status: 'SKIPPED_MISSED',
            errorMessage: 'Quá hạn cửa sổ gửi thông báo'
          });
          if (logged) {
            this.emit({ type: 'event_delivery_logged', entry: logged });
          }
        }
      }

      if (event.recurrence === 'once') {
        await this.db.updateScheduledEvent(event.id, {
          enabled: false,
          status: 'completed',
          nextRunAt: null
        });
      } else {
        const anchor = event.recurrence === 'monthly' ? event.eventAt : targetRunAt;
        const nextRunAt = computeNextRunAtUtc7(anchor, event.recurrence, now);
        await this.db.updateScheduledEvent(event.id, {
          nextRunAt,
          lastReminderForRunAt: null,
          status: 'scheduled'
        });
      }
      await this.emitEventsUpdated();
      return;
    }

    const attachmentPaths =
      targetGroups.length > 0 ? await this.ensureAttachmentsOnDisk(event) : [];

    await this.db.updateScheduledEvent(event.id, { status: 'running' });
    await this.emitEventsUpdated();

    const text = formatEventAnnouncement({
      template: settings.eventTemplate,
      creatorName: event.creatorName,
      title: event.title,
      content: event.content,
      eventAt: targetRunAt
    });

    const dispatchResult = await this.dispatchToTargetGroups({
      eventId: event.id,
      targetGroups,
      occurrenceKey: mainKey,
      kind: 'main',
      text,
      attachmentPaths: attachmentPaths.length > 0 ? attachmentPaths : undefined,
      allowWhenPaused: false,
      interGroupDelayMs: settings.eventInterGroupDelayMs,
      skipIfDelivered: true,
      shouldAbort: async () => {
        if (this.getSessionStatus() !== 'MONITORING') return true;
        const latest = await this.db.getScheduledEvent(event.id);
        return !latest || !latest.enabled || latest.nextRunAt !== targetRunAt;
      }
    });

    const latest = await this.db.getScheduledEvent(event.id);
    if (!latest || !latest.enabled || latest.nextRunAt !== targetRunAt) {
      return;
    }

    if (dispatchResult.aborted) {
      await this.db.updateScheduledEvent(event.id, {
        status: 'scheduled',
        ...(dispatchResult.firstError ? { lastError: dispatchResult.firstError } : {})
      });
      await this.emitEventsUpdated();
      return;
    }

    const finishTime = this.nowFn();
    const hadPreviousSent =
      dispatchResult.sentCount === 0 &&
      dispatchResult.skippedCount > 0 &&
      (await this.db.listEventDeliveries(200)).some(
        (d) =>
          d.eventId === event.id &&
          d.occurrenceKey === mainKey &&
          d.status === 'SENT'
      );

    if (event.recurrence === 'once') {
      const completed =
        dispatchResult.sentCount > 0 || hadPreviousSent || targetGroups.length === 0;
      await this.db.updateScheduledEvent(event.id, {
        enabled: false,
        nextRunAt: null,
        status: completed ? 'completed' : 'failed',
        lastRunAt: finishTime,
        lastError: dispatchResult.firstError
      });
    } else {
      const anchor = event.recurrence === 'monthly' ? event.eventAt : targetRunAt;
      const nextRunAt = computeNextRunAtUtc7(anchor, event.recurrence, finishTime);
      await this.db.updateScheduledEvent(event.id, {
        nextRunAt,
        lastReminderForRunAt: null,
        status: 'scheduled',
        lastRunAt: finishTime,
        lastError: dispatchResult.firstError
      });
    }
    await this.emitEventsUpdated();
  }

  private async dispatchToTargetGroups(params: {
    eventId: number;
    targetGroups: TargetGroup[];
    occurrenceKey: string;
    kind: EventDeliveryKind;
    text: string;
    attachmentPaths?: string[];
    allowWhenPaused: boolean;
    interGroupDelayMs: number;
    skipIfDelivered: boolean;
    shouldAbort: () => boolean | Promise<boolean>;
  }): Promise<{
    sentCount: number;
    failedCount: number;
    skippedCount: number;
    firstError: string | null;
    aborted: boolean;
  }> {
    let sentCount = 0;
    let failedCount = 0;
    let skippedCount = 0;
    let firstError: string | null = null;
    let attemptedInBatch = 0;
    let aborted = false;

    for (const target of params.targetGroups) {
      if (await params.shouldAbort()) {
        aborted = true;
        break;
      }

      if (
        params.skipIfDelivered &&
        (await this.db.hasEventDelivery(params.eventId, params.occurrenceKey, target.threadId))
      ) {
        skippedCount += 1;
        continue;
      }

      if (attemptedInBatch > 0 && params.interGroupDelayMs > 0) {
        await this.sleepFn(params.interGroupDelayMs);
        if (await params.shouldAbort()) {
          aborted = true;
          break;
        }
        if (
          params.skipIfDelivered &&
          (await this.db.hasEventDelivery(params.eventId, params.occurrenceKey, target.threadId))
        ) {
          skippedCount += 1;
          continue;
        }
      }

      let sendResult: { sent: boolean; error?: string };
      try {
        sendResult = await this.sender.sendMessageToGroup(target.threadId, {
          text: params.text,
          attachmentPaths: params.attachmentPaths,
          allowWhenPaused: params.allowWhenPaused
        });
      } catch (err) {
        sendResult = {
          sent: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
      attemptedInBatch += 1;

      if (!(await this.db.getScheduledEvent(params.eventId))) {
        aborted = true;
        break;
      }

      const status: EventDeliveryStatus = sendResult.sent ? 'SENT' : 'FAILED';
      const errorMessage = sendResult.sent
        ? null
        : sendResult.error?.trim() || 'Gửi tin nhắn thất bại';

      if (sendResult.sent) {
        sentCount += 1;
      } else {
        failedCount += 1;
        if (firstError === null) {
          firstError = errorMessage;
        }
      }

      const logged = await this.db.recordEventDelivery({
        eventId: params.eventId,
        occurrenceKey: params.occurrenceKey,
        kind: params.kind,
        threadId: target.threadId,
        groupName: target.groupName,
        status,
        errorMessage
      });
      if (logged) {
        this.emit({ type: 'event_delivery_logged', entry: logged });
      }
    }

    return { sentCount, failedCount, skippedCount, firstError, aborted };
  }

  private isInsideEventAttachmentsDir(candidatePath: string): boolean {
    const resolvedTarget = path.resolve(candidatePath);
    const rel = path.relative(this.eventAttachmentsDir, resolvedTarget);
    return (
      rel.length > 0 &&
      rel !== '..' &&
      !rel.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(rel)
    );
  }

  private async ensureAttachmentsOnDisk(event: ScheduledEvent): Promise<string[]> {
    if (event.attachments.length === 0) {
      return [];
    }

    const existenceFlags = await Promise.all(
      event.attachments.map(async (att) => {
        try {
          await fs.access(att.filePath, fsConstants.R_OK);
          return (await fs.stat(att.filePath)).isFile();
        } catch {
          return false;
        }
      })
    );

    if (existenceFlags.every(Boolean)) {
      return event.attachments.map((att) => att.filePath);
    }

    const blobs = await this.db.getEventAttachmentBlobs(event.id);
    const resolvedPaths: string[] = [];

    for (let i = 0; i < event.attachments.length; i += 1) {
      const att = event.attachments[i];
      if (existenceFlags[i]) {
        try {
          await fs.access(att.filePath, fsConstants.R_OK);
          if ((await fs.stat(att.filePath)).isFile()) {
            resolvedPaths.push(att.filePath);
            continue;
          }
        } catch {
          // Fall through to Turso blob recovery if file became unreadable
        }
      }

      const nativeBase = path.basename(att.filePath);
      const winBase = path.win32.basename(att.filePath);
      const blob =
        blobs.find((b) => b.fileName === nativeBase || b.fileName === winBase) ??
        blobs.find((b) => b.fileName === att.originalName);

      if (!blob) {
        this.logger?.warn('Missing event attachment file and no Turso blob found', {
          eventId: event.id,
          filePath: att.filePath,
          originalName: att.originalName
        });
        continue;
      }

      const rawBase = path.win32.basename(blob.fileName);
      const origBase = path.win32.basename(att.originalName);
      const safeBlobName =
        rawBase && rawBase !== '.' && rawBase !== '..'
          ? rawBase
          : origBase && origBase !== '.' && origBase !== '..'
            ? origBase
            : 'attachment';

      const targetPath = this.isInsideEventAttachmentsDir(att.filePath)
        ? path.resolve(att.filePath)
        : path.join(this.eventAttachmentsDir, String(event.id), safeBlobName);

      if (!this.isInsideEventAttachmentsDir(targetPath)) {
        this.logger?.warn('Resolved event attachment path escapes attachment directory', {
          eventId: event.id,
          targetPath
        });
        continue;
      }

      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await fs.writeFile(tempPath, blob.data);
        await fs.rename(tempPath, targetPath);
      } catch (writeErr) {
        await fs.rm(tempPath, { force: true }).catch(() => {});
        throw writeErr;
      }

      try {
        await fs.access(targetPath, fsConstants.R_OK);
        resolvedPaths.push(targetPath);
      } catch {
        this.logger?.warn('Restored event attachment is not readable on disk', {
          eventId: event.id,
          targetPath
        });
      }
    }

    return resolvedPaths;
  }

  private resolveTargetGroups(event: ScheduledEvent, allGroups: GroupRecord[]): TargetGroup[] {
    const groupById = new Map(allGroups.map((g) => [g.threadId, g]));
    if (event.targetScope === 'all_monitored') {
      return allGroups
        .filter((g) => g.isMonitored)
        .map((g) => ({ threadId: g.threadId, groupName: g.name }));
    }

    const uniqueIds = Array.from(
      new Set(event.targetThreadIds.map((id) => id.trim()).filter(Boolean))
    );
    return uniqueIds.map((threadId) => ({
      threadId,
      groupName: groupById.get(threadId)?.name ?? threadId
    }));
  }

  private buildOriginPlaceholderTarget(
    event: ScheduledEvent,
    allGroups: GroupRecord[]
  ): TargetGroup {
    if (event.originThreadId) {
      const originGroup = allGroups.find((g) => g.threadId === event.originThreadId);
      return {
        threadId: event.originThreadId,
        groupName: originGroup?.name ?? event.originThreadId
      };
    }
    return {
      threadId: event.targetScope === 'all_monitored' ? 'all_monitored' : 'no_target_group',
      groupName: 'Không có nhóm đích'
    };
  }

  private async buildManualOccurrenceKey(
    eventId: number,
    targetGroups: TargetGroup[],
    now: number
  ): Promise<string> {
    const base = `manual:${now}`;
    const existsForAny = async (key: string): Promise<boolean> => {
      for (const target of targetGroups) {
        if (await this.db.hasEventDelivery(eventId, key, target.threadId)) {
          return true;
        }
      }
      return false;
    };

    if (!(await existsForAny(base))) {
      return base;
    }
    let suffix = 2;
    while (await existsForAny(`${base}#${suffix}`)) {
      suffix += 1;
    }
    return `${base}#${suffix}`;
  }

  private async resolveCreatorName(
    threadId: string,
    senderName: string,
    senderKey: string | null
  ): Promise<string> {
    const baseName = senderName.trim() || 'Thành viên';
    if (!senderKey || !senderKey.trim()) {
      return baseName;
    }

    const best = (await this.db.getBestSenderNameForKey(threadId, senderKey))?.trim();
    if (!best) {
      return baseName;
    }
    if (baseName === 'Thành viên' || baseName === 'Unknown') {
      return best;
    }

    const baseWords = baseName.split(/\s+/).length;
    const bestWords = best.split(/\s+/).length;
    if (bestWords > baseWords || (bestWords === baseWords && best.length > baseName.length)) {
      return best;
    }
    return baseName;
  }

  private recordCooldown(key: string, now: number): void {
    this.commandCooldowns.set(key, now);
    if (this.commandCooldowns.size > MAX_COOLDOWN_ENTRIES) {
      for (const [entryKey, ts] of this.commandCooldowns.entries()) {
        if (now - ts >= this.commandCooldownMs) {
          this.commandCooldowns.delete(entryKey);
        }
      }
    }
  }

  private formatHelpReply(botName: string | null): string {
    const mention = botName && botName.trim().length > 0 ? `@${botName.trim()}` : '@bot';
    return (
      `📘 Hướng dẫn lệnh sự kiện (${mention} /event):\n` +
      `• ${mention} /event 20:00 | Họp nhóm (gửi nhóm này)\n` +
      `• ${mention} /event --all now | Thông báo gấp (gửi ngay tất cả nhóm đang theo dõi)\n` +
      `• ${mention} /event --daily 08:00 --remind=15m | Báo cáo sáng (lặp & nhắc trước 15p)\n` +
      `• ${mention} /event 20:30 15/12 | Tổng kết (hỗ trợ --weekly, --monthly)\n` +
      `• ${mention} /event list — Xem các sự kiện sắp tới\n` +
      `• ${mention} /event cancel #<ID> — Hủy sự kiện`
    );
  }

  private formatListReply(events: ScheduledEvent[]): string {
    if (events.length === 0) {
      return '📅 Hiện chưa có sự kiện sắp tới nào cho nhóm này.';
    }
    const lines = events.map((ev) => {
      const timeText = formatDateTimeUtc7(ev.nextRunAt ?? ev.eventAt);
      const recSuffix = ev.recurrence === 'once' ? '' : ` [${RECURRENCE_LABELS[ev.recurrence]}]`;
      const scopeText = ev.targetScope === 'all_monitored' ? 'Tất cả nhóm' : 'Nhóm này';
      const summary = this.summarizeText(ev.title ? `${ev.title}: ${ev.content}` : ev.content, 60);
      return `• #${ev.id} | ${timeText}${recSuffix} | ${scopeText} | Người tạo: ${ev.creatorName} — ${summary}`;
    });
    return `📅 Sự kiện sắp tới (${events.length}):\n${lines.join('\n')}`;
  }

  private summarizeText(value: string, maxLen: number): string {
    const singleLine = value.replace(/\s+/g, ' ').trim();
    if (singleLine.length <= maxLen) {
      return singleLine;
    }
    return `${singleLine.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
  }

  private async sendReply(threadId: string, text: string): Promise<void> {
    try {
      await this.sender.sendMessageToGroup(threadId, { text });
    } catch {
      // Never propagate chat reply failure out of command handler
    }
  }

  private async emitEventsUpdated(): Promise<void> {
    const events = await this.db.listScheduledEvents();
    this.emit({ type: 'events_updated', events });
  }

  private emit(event: WsServerEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Never crash scheduler due to WS listener error
    }
  }
}
