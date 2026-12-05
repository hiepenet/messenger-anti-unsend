import type { EventRecurrence } from '../shared/types.js';

export const UTC7_OFFSET_MS = 7 * 60 * 60 * 1000;

export const DEFAULT_EVENT_TEMPLATE =
  '📢 [THÔNG BÁO SỰ KIỆN]\n👤 Người tạo: {{creator}}\n🕒 Thời gian: {{time}}\n📌 {{content}}';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function buildBodyWithOptionalTitle(title: string | undefined, content: string): string {
  const trimmedTitle = (title ?? '').trim();
  if (!trimmedTitle) {
    return content;
  }
  return content ? `${trimmedTitle}\n${content}` : trimmedTitle;
}

export function formatDateTimeUtc7(epochMs: number): string {
  const d = new Date(epochMs + UTC7_OFFSET_MS);
  const hh = pad2(d.getUTCHours());
  const mm = pad2(d.getUTCMinutes());
  const dd = pad2(d.getUTCDate());
  const mo = pad2(d.getUTCMonth() + 1);
  const yyyy = d.getUTCFullYear();
  return `${hh}:${mm} ${dd}/${mo}/${yyyy}`;
}

function advanceFixedInterval(currentRunAt: number, stepMs: number, targetAfter: number): number {
  const steps = targetAfter >= currentRunAt ? Math.floor((targetAfter - currentRunAt) / stepMs) + 1 : 1;
  return currentRunAt + steps * stepMs;
}

function advanceMonthlyUtc7(currentRunAt: number, targetAfter: number): number {
  const anchor = new Date(currentRunAt + UTC7_OFFSET_MS);
  const anchorYear = anchor.getUTCFullYear();
  const anchorMonth = anchor.getUTCMonth();
  const anchorDay = anchor.getUTCDate();
  const hours = anchor.getUTCHours();
  const minutes = anchor.getUTCMinutes();
  const seconds = anchor.getUTCSeconds();
  const ms = anchor.getUTCMilliseconds();

  const afterUtc7 = new Date(targetAfter + UTC7_OFFSET_MS);
  const estimatedMonths =
    (afterUtc7.getUTCFullYear() - anchorYear) * 12 + (afterUtc7.getUTCMonth() - anchorMonth) - 1;
  let monthsAdded = Math.max(1, estimatedMonths);

  while (true) {
    const totalMonths = anchorYear * 12 + anchorMonth + monthsAdded;
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonth = totalMonths % 12;
    const daysInMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
    const clampedDay = Math.min(anchorDay, daysInMonth);
    const candidateMs =
      Date.UTC(targetYear, targetMonth, clampedDay, hours, minutes, seconds, ms) - UTC7_OFFSET_MS;

    if (candidateMs > targetAfter) {
      return candidateMs;
    }
    monthsAdded += 1;
  }
}

export function computeNextRunAtUtc7(
  currentRunAt: number,
  recurrence: EventRecurrence,
  afterMs?: number
): number | null {
  if (recurrence === 'once') {
    return null;
  }

  const targetAfter = afterMs ?? currentRunAt;
  if (recurrence === 'daily') {
    return advanceFixedInterval(currentRunAt, DAY_MS, targetAfter);
  }
  if (recurrence === 'weekly') {
    return advanceFixedInterval(currentRunAt, WEEK_MS, targetAfter);
  }
  return advanceMonthlyUtc7(currentRunAt, targetAfter);
}

export function formatEventAnnouncement(input: {
  template: string;
  creatorName: string;
  title?: string;
  content: string;
  eventAt: number;
}): string {
  const template = input.template.trim().length > 0 ? input.template : DEFAULT_EVENT_TEMPLATE;
  const hasCreatorPlaceholder = /\{\{\s*creator\s*\}\}/.test(template);
  const hasTitlePlaceholder = /\{\{\s*title\s*\}\}/.test(template);
  const trimmedTitle = (input.title ?? '').trim();
  const formattedTime = formatDateTimeUtc7(input.eventAt);
  const renderedContent = hasTitlePlaceholder
    ? input.content
    : buildBodyWithOptionalTitle(trimmedTitle, input.content);

  let result = template
    .replace(/\{\{\s*creator\s*\}\}/g, () => input.creatorName)
    .replace(/\{\{\s*time\s*\}\}/g, () => formattedTime)
    .replace(/\{\{\s*title\s*\}\}/g, () => trimmedTitle)
    .replace(/\{\{\s*content\s*\}\}/g, () => renderedContent);

  if (!hasCreatorPlaceholder) {
    result += `\n👤 Người tạo: ${input.creatorName}`;
  }

  return result;
}

export function formatEventReminder(input: {
  creatorName: string;
  title?: string;
  content: string;
  eventAt: number;
  remindBeforeMinutes: number;
}): string {
  const body = buildBodyWithOptionalTitle(input.title, input.content);
  return (
    `⏰ [NHẮC SỰ KIỆN TRƯỚC ${input.remindBeforeMinutes} PHÚT]\n` +
    `👤 Người tạo: ${input.creatorName}\n` +
    `🕒 Diễn ra lúc: ${formatDateTimeUtc7(input.eventAt)}\n` +
    `📌 ${body}`
  );
}
