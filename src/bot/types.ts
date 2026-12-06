import type { AppLogger, GroupRecord } from '../shared/types.js';

export interface IncomingBotMessage {
  threadId: string;
  senderName: string;
  senderKey: string | null;
  isSelf: boolean;
  textContent: string;
}

export interface BotCommandContext extends IncomingBotMessage {
  group: GroupRecord | null;
}

export interface BotCommandHandler {
  readonly name: string;
  readonly description: string;
  handle(ctx: BotCommandContext): Promise<boolean>;
}

export interface BotCommandRouterDeps {
  db: {
    getGroup(threadId: string): GroupRecord | null;
  };
  handlers?: BotCommandHandler[];
  logger?: AppLogger;
}
