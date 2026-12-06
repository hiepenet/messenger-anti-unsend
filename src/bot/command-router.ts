import type { AppLogger } from '../shared/types.js';
import type { BotCommandHandler, BotCommandRouterDeps, IncomingBotMessage } from './types.js';

export class BotCommandRouter {
  private readonly db: BotCommandRouterDeps['db'];
  private readonly logger?: AppLogger;
  private readonly handlers: BotCommandHandler[] = [];

  constructor(deps: BotCommandRouterDeps) {
    this.db = deps.db;
    this.logger = deps.logger;
    if (deps.handlers) {
      for (const handler of deps.handlers) {
        this.register(handler);
      }
    }
  }

  register(handler: BotCommandHandler): void {
    this.handlers.push(handler);
  }

  listHandlers(): ReadonlyArray<{ name: string; description: string }> {
    return this.handlers.map((h) => ({ name: h.name, description: h.description }));
  }

  async handleIncomingMessage(msg: IncomingBotMessage): Promise<boolean> {
    if (msg.isSelf || !msg.textContent.trim()) {
      return false;
    }

    const group = this.db.getGroup(msg.threadId);
    if (group && group.botCommandsEnabled === false) {
      return false;
    }

    const ctx = { ...msg, group };
    for (const handler of this.handlers) {
      try {
        const handled = await handler.handle(ctx);
        if (handled) {
          return true;
        }
      } catch (err) {
        this.logger?.error(`Bot command handler "${handler.name}" threw an error`, {
          threadId: msg.threadId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    return false;
  }
}
