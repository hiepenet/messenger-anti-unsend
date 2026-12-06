import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotCommandRouter } from '../../src/bot/command-router.js';
import { createEventCommandHandler } from '../../src/bot/commands/event-command-handler.js';
import type { BotCommandHandler } from '../../src/bot/types.js';
import type { EventSchedulerService } from '../../src/core/event-scheduler.js';
import { AppDatabase } from '../../src/storage/database.js';

describe('BotCommandRouter', () => {
  let db: AppDatabase;

  beforeEach(async () => {
    db = await AppDatabase.open(':memory:');
    await db.upsertGroups([
      { threadId: 'g-1', threadUrl: 'https://www.messenger.com/t/g-1', name: 'Nhóm 1', avatarUrl: null },
      { threadId: 'g-2', threadUrl: 'https://www.messenger.com/t/g-2', name: 'Nhóm 2', avatarUrl: null }
    ]);
    await db.updateGroupSettings('g-1', { isMonitored: true, botCommandsEnabled: true });
    await db.updateGroupSettings('g-2', { isMonitored: true, botCommandsEnabled: false });
  });

  afterEach(() => {
    db.close();
  });

  it('dispatches to the first matching handler and skips groups where botCommandsEnabled=false', async () => {
    const firstCalls: string[] = [];
    const secondCalls: string[] = [];

    const firstHandler: BotCommandHandler = {
      name: 'ping',
      description: 'Ping command',
      async handle(ctx) {
        firstCalls.push(ctx.textContent);
        return ctx.textContent.includes('/ping');
      }
    };
    const secondHandler: BotCommandHandler = {
      name: 'fallback',
      description: 'Fallback command',
      async handle(ctx) {
        secondCalls.push(ctx.textContent);
        return ctx.textContent.includes('/help');
      }
    };

    const router = new BotCommandRouter({ db, handlers: [firstHandler, secondHandler] });
    expect(router.listHandlers().map((h) => h.name)).toEqual(['ping', 'fallback']);

    // Enabled group: first handler matches -> second handler not invoked
    const handledPing = await router.handleIncomingMessage({
      threadId: 'g-1',
      senderName: 'Minh',
      senderKey: '10001',
      isSelf: false,
      textContent: '@bot /ping'
    });
    expect(handledPing).toBe(true);
    expect(firstCalls).toEqual(['@bot /ping']);
    expect(secondCalls).toEqual([]);

    // Enabled group: first handler declines -> second handler handles
    const handledHelp = await router.handleIncomingMessage({
      threadId: 'g-1',
      senderName: 'Minh',
      senderKey: '10001',
      isSelf: false,
      textContent: '@bot /help'
    });
    expect(handledHelp).toBe(true);
    expect(secondCalls).toEqual(['@bot /help']);

    // Disabled group (botCommandsEnabled=false): no handler invoked
    const handledDisabled = await router.handleIncomingMessage({
      threadId: 'g-2',
      senderName: 'Minh',
      senderKey: '10001',
      isSelf: false,
      textContent: '@bot /ping'
    });
    expect(handledDisabled).toBe(false);
    expect(firstCalls).toHaveLength(2);
  });

  it('isolates handler exceptions via logger and continues to subsequent handlers, and wraps EventScheduler cleanly', async () => {
    const errors: string[] = [];
    const logger = {
      info: () => {},
      warn: () => {},
      error: (m: string) => errors.push(m)
    };
    const brokenHandler: BotCommandHandler = {
      name: 'broken',
      description: 'Throws',
      async handle() {
        throw new Error('boom');
      }
    };
    const fakeScheduler = {
      handleIncomingChatMessage: vi.fn(async () => true)
    } as unknown as EventSchedulerService;

    const router = new BotCommandRouter({
      db,
      logger,
      handlers: [brokenHandler, createEventCommandHandler(fakeScheduler)]
    });

    const handled = await router.handleIncomingMessage({
      threadId: 'g-1',
      senderName: 'An',
      senderKey: '10002',
      isSelf: false,
      textContent: '@bot /event help'
    });

    expect(handled).toBe(true);
    expect(errors.some((e) => e.includes('broken'))).toBe(true);
    expect(fakeScheduler.handleIncomingChatMessage).toHaveBeenCalledTimes(1);
  });
});
