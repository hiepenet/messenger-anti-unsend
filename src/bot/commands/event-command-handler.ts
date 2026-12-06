import type { EventSchedulerService } from '../../core/event-scheduler.js';
import type { BotCommandHandler } from '../types.js';

export function createEventCommandHandler(
  eventScheduler: Pick<EventSchedulerService, 'handleIncomingChatMessage'>
): BotCommandHandler {
  return {
    name: 'event',
    description: 'Tạo, xem và hủy sự kiện thông báo qua lệnh @bot /event',
    async handle(ctx): Promise<boolean> {
      return eventScheduler.handleIncomingChatMessage({
        threadId: ctx.threadId,
        senderName: ctx.senderName,
        senderKey: ctx.senderKey,
        isSelf: ctx.isSelf,
        textContent: ctx.textContent
      });
    }
  };
}
