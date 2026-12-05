import type { EventRecurrence, EventTargetScope } from '../shared/types.js';
import { UTC7_OFFSET_MS } from './event-formatter.js';

export type ParsedEventCommand =
  | { kind: 'help' }
  | { kind: 'list' }
  | { kind: 'cancel'; eventId: number }
  | {
      kind: 'create';
      targetScope: EventTargetScope;
      recurrence: EventRecurrence;
      remindBeforeMinutes: number | null;
      sendImmediately: boolean;
      eventAt: number;
      title: string;
      content: string;
    }
  | { kind: 'error'; message: string };

const PAST_TOLERANCE_MS = 60_000;
const MAX_REMIND_MINUTES = 10_080;

const SYNTAX_ERROR_MESSAGE =
  'Cú pháp chưa đúng. Ví dụ: @bot /event 20:00 | Họp nhóm hoặc @bot /event --all now | Thông báo';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildBotMentionCandidates(botName: string | null): string[] {
  const candidates = new Set<string>(['@bot']);
  const normalizedBot = (botName ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');

  if (normalizedBot.length > 0) {
    candidates.add(`@${normalizedBot}`);
    candidates.add(normalizedBot);

    const words = normalizedBot.split(' ').filter((w) => w.length > 0);
    for (let start = 0; start < words.length; start++) {
      for (let end = start + 1; end <= words.length; end++) {
        const phrase = words.slice(start, end).join(' ');
        if (phrase.length >= 2) {
          candidates.add(`@${phrase}`);
        }
      }
    }
  }

  return Array.from(candidates).sort((a, b) => b.length - a.length);
}

export function extractEventCommandBody(rawText: string, botName: string | null): string | null {
  const normalized = rawText.normalize('NFC').replace(/^\s+/, '');
  if (!normalized) {
    return null;
  }

  const candidates = buildBotMentionCandidates(botName);
  for (const candidate of candidates) {
    const patternBody = candidate.split(' ').map(escapeRegExp).join('\\s+');
    const regex = new RegExp(`^${patternBody}\\s+/event(?=$|\\s)([\\s\\S]*)$`, 'i');
    const match = normalized.match(regex);
    if (match) {
      return match[1].trim();
    }
  }

  return null;
}

function parseRemindDuration(rawValue: string): number | null {
  const match = rawValue.trim().match(/^(\d+)\s*(m|p|h)$/i);
  if (!match) {
    return null;
  }
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const minutes = unit === 'h' ? amount * 60 : amount;
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_REMIND_MINUTES) {
    return null;
  }
  return minutes;
}

interface ParsedHeaderFlags {
  targetScope: EventTargetScope;
  recurrence: EventRecurrence;
  remindBeforeMinutes: number | null;
  timeSpec: string;
}

function parseHeaderFlags(headerPart: string): ParsedHeaderFlags | { error: string } {
  const tokens = headerPart.split(/\s+/).filter((t) => t.length > 0);
  let targetScope: EventTargetScope = 'specific';
  let recurrence: EventRecurrence = 'once';
  let remindBeforeMinutes: number | null = null;
  const remaining: string[] = [];

  const setRecurrence = (next: EventRecurrence): string | null => {
    if (recurrence !== 'once' && recurrence !== next) {
      return 'Chỉ được chọn một kiểu lặp lại (daily, weekly, hoặc monthly).';
    }
    recurrence = next;
    return null;
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const lower = token.toLowerCase();

    if (lower === '--all' || lower === 'all') {
      targetScope = 'all_monitored';
      continue;
    }
    if (lower === '--daily' || lower === 'daily') {
      const err = setRecurrence('daily');
      if (err) return { error: err };
      continue;
    }
    if (lower === '--weekly' || lower === 'weekly') {
      const err = setRecurrence('weekly');
      if (err) return { error: err };
      continue;
    }
    if (lower === '--monthly' || lower === 'monthly') {
      const err = setRecurrence('monthly');
      if (err) return { error: err };
      continue;
    }
    if (lower.startsWith('--remind=')) {
      const val = token.slice('--remind='.length);
      const mins = parseRemindDuration(val);
      if (mins === null) {
        return {
          error: 'Giá trị --remind không hợp lệ (hợp lệ: 1m..10080m hoặc 1h..168h, ví dụ: --remind=15m).'
        };
      }
      remindBeforeMinutes = mins;
      continue;
    }
    if (lower === '--remind') {
      const nextToken = tokens[i + 1];
      if (!nextToken) {
        return { error: 'Thiếu giá trị cho --remind (ví dụ: --remind 15m).' };
      }
      const mins = parseRemindDuration(nextToken);
      if (mins === null) {
        return {
          error: 'Giá trị --remind không hợp lệ (hợp lệ: 1m..10080m hoặc 1h..168h, ví dụ: --remind 15m).'
        };
      }
      remindBeforeMinutes = mins;
      i += 1;
      continue;
    }
    if (lower.startsWith('--')) {
      return { error: `Tùy chọn không hợp lệ: ${token}. ${SYNTAX_ERROR_MESSAGE}` };
    }

    remaining.push(token);
  }

  return {
    targetScope,
    recurrence,
    remindBeforeMinutes,
    timeSpec: remaining.join(' ').trim()
  };
}

interface ParsedTimeOfDay {
  hour: number;
  minute: number;
}

function looksLikeTimeToken(token: string): boolean {
  return /^\d{1,2}(?::\d{2}|h\d{0,2})$/i.test(token);
}

function parseTimeToken(token: string): ParsedTimeOfDay | null {
  let match = token.match(/^(\d{1,2}):(\d{2})$/);
  if (match) {
    return validateTime(Number(match[1]), Number(match[2]));
  }
  match = token.match(/^(\d{1,2})h(\d{2})$/i);
  if (match) {
    return validateTime(Number(match[1]), Number(match[2]));
  }
  match = token.match(/^(\d{1,2})h$/i);
  if (match) {
    return validateTime(Number(match[1]), 0);
  }
  return null;
}

function validateTime(hour: number, minute: number): ParsedTimeOfDay | null {
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return { hour, minute };
}

interface ParsedCalendarDate {
  year: number;
  month: number;
  day: number;
}

function looksLikeDateToken(token: string): boolean {
  return /^\d{1,2}[/-]\d{1,2}(?:[/-]\d{4})?$/.test(token);
}

function parseDateToken(token: string, defaultYearUtc7: number): ParsedCalendarDate | null {
  const match = token.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}))?$/);
  if (!match) {
    return null;
  }
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = match[3] ? Number(match[3]) : defaultYearUtc7;

  if (month < 1 || month > 12 || day < 1 || year < 1970) {
    return null;
  }

  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day };
}

function utc7ToEpochMs(
  year: number,
  month1To12: number,
  day: number,
  hour: number,
  minute: number
): number {
  return Date.UTC(year, month1To12 - 1, day, hour, minute, 0, 0) - UTC7_OFFSET_MS;
}

function parseNaturalDayTime(
  normalizedSpec: string,
  todayYear: number,
  todayMonth: number,
  todayDay: number,
  nowMs: number
): { eventAt: number } | { error: string } | null {
  const dayPatterns: Array<{ regex: RegExp; dayOffset: number; checkPast: boolean }> = [
    { regex: /^(?:hôm nay|hom nay)\s+(\S+)$/i, dayOffset: 0, checkPast: true },
    { regex: /^(\S+)\s+(?:hôm nay|hom nay)$/i, dayOffset: 0, checkPast: true },
    { regex: /^(?:ngày mai|ngay mai|mai)\s+(\S+)$/i, dayOffset: 1, checkPast: false },
    { regex: /^(\S+)\s+(?:ngày mai|ngay mai|mai)$/i, dayOffset: 1, checkPast: false }
  ];

  for (const { regex, dayOffset, checkPast } of dayPatterns) {
    const match = normalizedSpec.match(regex);
    if (!match) {
      continue;
    }
    const time = parseTimeToken(match[1]);
    if (!time) {
      return { error: `Giờ không hợp lệ: "${match[1]}". Ví dụ: 20:00 hoặc 20h30.` };
    }
    const eventAt = utc7ToEpochMs(todayYear, todayMonth, todayDay + dayOffset, time.hour, time.minute);
    if (checkPast && nowMs - eventAt > PAST_TOLERANCE_MS) {
      return { error: 'Thời gian đã qua, vui lòng nhập thời gian trong tương lai.' };
    }
    return { eventAt };
  }

  return null;
}

function parseTimeSpec(
  timeSpec: string,
  nowMs: number
): { eventAt: number; sendImmediately: boolean } | { error: string } {
  if (!timeSpec) {
    return { error: `Thiếu thời gian sự kiện. ${SYNTAX_ERROR_MESSAGE}` };
  }

  const norm = timeSpec.toLowerCase().replace(/\s+/g, ' ').trim();

  if (/^(?:now|ngay|0[mp])$/.test(norm)) {
    return { eventAt: nowMs, sendImmediately: true };
  }

  // Disambiguate single-token <N>h vs HHh clock time:
  // - Leading zero (e.g. 09h) or 13h..23h (e.g. 20h) represents clock time HH:00.
  // - 1h..12h without leading zero or >= 24h represents relative hours offset.
  const isClockHourOnly = /^(?:0\d|1[3-9]|2[0-3])h$/.test(norm);
  const relMatch = isClockHourOnly ? null : norm.match(/^(\d+)\s*(m|p|h|d)$/);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    if (!Number.isSafeInteger(amount) || amount < 1) {
      return { error: 'Khoảng thời gian tương đối phải lớn hơn 0 (ví dụ: 15m, 2h, 1d).' };
    }
    const unit = relMatch[2];
    const unitMs =
      unit === 'd' ? 86_400_000 : unit === 'h' ? 3_600_000 : 60_000;
    return { eventAt: nowMs + amount * unitMs, sendImmediately: false };
  }

  const nowUtc7 = new Date(nowMs + UTC7_OFFSET_MS);
  const todayYear = nowUtc7.getUTCFullYear();
  const todayMonth = nowUtc7.getUTCMonth() + 1;
  const todayDay = nowUtc7.getUTCDate();

  const naturalResult = parseNaturalDayTime(norm, todayYear, todayMonth, todayDay, nowMs);
  if (naturalResult) {
    if ('error' in naturalResult) {
      return naturalResult;
    }
    return { eventAt: naturalResult.eventAt, sendImmediately: false };
  }

  const parts = norm.split(' ');
  if (parts.length === 1) {
    const token = parts[0];
    if (!looksLikeTimeToken(token)) {
      return { error: `Không nhận diện được thời gian "${timeSpec}". ${SYNTAX_ERROR_MESSAGE}` };
    }
    const time = parseTimeToken(token);
    if (!time) {
      return { error: `Giờ không hợp lệ: "${token}".` };
    }
    const todayAt = utc7ToEpochMs(todayYear, todayMonth, todayDay, time.hour, time.minute);
    const eventAt =
      todayAt > nowMs
        ? todayAt
        : utc7ToEpochMs(todayYear, todayMonth, todayDay + 1, time.hour, time.minute);
    return { eventAt, sendImmediately: false };
  }

  if (parts.length === 2) {
    const [first, second] = parts;
    let time: ParsedTimeOfDay | null = null;
    let date: ParsedCalendarDate | null = null;

    if (looksLikeTimeToken(first) && looksLikeDateToken(second)) {
      time = parseTimeToken(first);
      date = parseDateToken(second, todayYear);
    } else if (looksLikeDateToken(first) && looksLikeTimeToken(second)) {
      date = parseDateToken(first, todayYear);
      time = parseTimeToken(second);
    } else {
      return { error: `Định dạng thời gian không hợp lệ "${timeSpec}". ${SYNTAX_ERROR_MESSAGE}` };
    }

    if (!time) {
      return { error: `Giờ không hợp lệ trong "${timeSpec}".` };
    }
    if (!date) {
      return { error: `Ngày không hợp lệ trong "${timeSpec}".` };
    }

    const eventAt = utc7ToEpochMs(date.year, date.month, date.day, time.hour, time.minute);
    if (nowMs - eventAt > PAST_TOLERANCE_MS) {
      return { error: 'Thời gian đã qua, vui lòng nhập thời gian trong tương lai.' };
    }
    return { eventAt, sendImmediately: false };
  }

  return { error: `Định dạng thời gian không hợp lệ "${timeSpec}". ${SYNTAX_ERROR_MESSAGE}` };
}

export function parseEventCommand(
  rawText: string,
  options: { botName: string | null; nowMs?: number }
): ParsedEventCommand | null {
  const body = extractEventCommandBody(rawText, options.botName);
  if (body === null) {
    return null;
  }

  if (body === '' || /^(?:help|huong\s*dan|hướng\s*dẫn)$/i.test(body)) {
    return { kind: 'help' };
  }

  if (/^(?:list|ds|danh\s*sách)$/i.test(body)) {
    return { kind: 'list' };
  }

  if (/^(?:cancel|delete|huy|hủy|huỷ|xoa|xóa)(?=$|\s)/i.test(body)) {
    const cancelMatch = body.match(/^(?:cancel|delete|huy|hủy|huỷ|xoa|xóa)\s+#?(\d+)$/i);
    if (!cancelMatch) {
      return {
        kind: 'error',
        message: 'Vui lòng nhập ID sự kiện hợp lệ để hủy (ví dụ: @bot /event cancel #12).'
      };
    }
    const eventId = Number(cancelMatch[1]);
    if (!Number.isSafeInteger(eventId) || eventId <= 0) {
      return {
        kind: 'error',
        message: 'ID sự kiện phải là số nguyên dương (ví dụ: @bot /event cancel #12).'
      };
    }
    return { kind: 'cancel', eventId };
  }

  const pipeIdx = body.indexOf('|');
  if (pipeIdx === -1) {
    return { kind: 'error', message: SYNTAX_ERROR_MESSAGE };
  }

  const headerPart = body.slice(0, pipeIdx).trim();
  const content = body.slice(pipeIdx + 1).trim();
  if (!content) {
    return {
      kind: 'error',
      message: `Nội dung sự kiện không được để trống. ${SYNTAX_ERROR_MESSAGE}`
    };
  }

  const parsedFlags = parseHeaderFlags(headerPart);
  if ('error' in parsedFlags) {
    return { kind: 'error', message: parsedFlags.error };
  }

  const nowMs = options.nowMs ?? Date.now();
  const parsedTime = parseTimeSpec(parsedFlags.timeSpec, nowMs);
  if ('error' in parsedTime) {
    return { kind: 'error', message: parsedTime.error };
  }

  return {
    kind: 'create',
    targetScope: parsedFlags.targetScope,
    recurrence: parsedFlags.recurrence,
    remindBeforeMinutes: parsedFlags.remindBeforeMinutes,
    sendImmediately: parsedTime.sendImmediately,
    eventAt: parsedTime.eventAt,
    title: '',
    content
  };
}
