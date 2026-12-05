import { describe, it, expect } from 'vitest';
import {
  UTC7_OFFSET_MS,
  DEFAULT_EVENT_TEMPLATE,
  formatDateTimeUtc7,
  computeNextRunAtUtc7,
  formatEventAnnouncement,
  formatEventReminder
} from '../../src/core/event-formatter.js';
import {
  extractEventCommandBody,
  parseEventCommand
} from '../../src/core/event-command-parser.js';

function utc7(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  return Date.UTC(year, month - 1, day, hour, minute, second, 0) - UTC7_OFFSET_MS;
}

describe('event-formatter', () => {
  it('exports UTC7_OFFSET_MS and DEFAULT_EVENT_TEMPLATE', () => {
    expect(UTC7_OFFSET_MS).toBe(7 * 60 * 60 * 1000);
    expect(DEFAULT_EVENT_TEMPLATE).toBe(
      '📢 [THÔNG BÁO SỰ KIỆN]\n👤 Người tạo: {{creator}}\n🕒 Thời gian: {{time}}\n📌 {{content}}'
    );
  });

  it('formatDateTimeUtc7 formats zero-padded HH:mm DD/MM/YYYY in UTC+7 across UTC date boundary', () => {
    // 2026-05-10 18:05:00 UTC -> 2026-05-11 01:05:00 UTC+7
    const epochMs = Date.UTC(2026, 4, 10, 18, 5, 0);
    expect(formatDateTimeUtc7(epochMs)).toBe('01:05 11/05/2026');
  });

  describe('computeNextRunAtUtc7', () => {
    it('returns null for once recurrence', () => {
      expect(computeNextRunAtUtc7(utc7(2026, 5, 10, 9, 0), 'once')).toBeNull();
    });

    it('advances daily by +24h and catches up past afterMs', () => {
      const start = utc7(2026, 5, 10, 9, 0);
      expect(computeNextRunAtUtc7(start, 'daily')).toBe(utc7(2026, 5, 11, 9, 0));

      const after = utc7(2026, 5, 13, 12, 0);
      expect(computeNextRunAtUtc7(start, 'daily', after)).toBe(utc7(2026, 5, 14, 9, 0));
    });

    it('advances weekly by +7 days and catches up past afterMs', () => {
      const start = utc7(2026, 5, 10, 9, 0);
      expect(computeNextRunAtUtc7(start, 'weekly')).toBe(utc7(2026, 5, 17, 9, 0));

      const after = utc7(2026, 5, 25, 9, 0);
      expect(computeNextRunAtUtc7(start, 'weekly', after)).toBe(utc7(2026, 5, 31, 9, 0));
    });

    it('handles monthly clamping Jan 31 -> Feb 28 (non-leap) and Feb 29 (leap) and March 31 -> April 30 in UTC+7 (Review Focus #3)', () => {
      // Non-leap year: 2025-01-31 09:00 UTC+7 -> 2025-02-28 09:00 UTC+7
      expect(computeNextRunAtUtc7(utc7(2025, 1, 31, 9, 0), 'monthly')).toBe(
        utc7(2025, 2, 28, 9, 0)
      );

      // Leap year: 2024-01-31 09:00 UTC+7 -> 2024-02-29 09:00 UTC+7
      expect(computeNextRunAtUtc7(utc7(2024, 1, 31, 9, 0), 'monthly')).toBe(
        utc7(2024, 2, 29, 9, 0)
      );

      // Preserves anchor day 31 when skipping over Feb into March
      expect(
        computeNextRunAtUtc7(utc7(2025, 1, 31, 9, 0), 'monthly', utc7(2025, 3, 1, 0, 0))
      ).toBe(utc7(2025, 3, 31, 9, 0));

      // March 31 -> April 30
      expect(computeNextRunAtUtc7(utc7(2025, 3, 31, 9, 0), 'monthly')).toBe(
        utc7(2025, 4, 30, 9, 0)
      );

      // Year rollover Dec 15 -> Jan 15
      expect(computeNextRunAtUtc7(utc7(2025, 12, 15, 20, 30), 'monthly')).toBe(
        utc7(2026, 1, 15, 20, 30)
      );
    });
  });

  describe('formatEventAnnouncement', () => {
    it('formats default template with creator, UTC+7 time, content, and literal dollar signs', () => {
      const eventAt = utc7(2026, 5, 20, 20, 30);
      const out = formatEventAnnouncement({
        template: DEFAULT_EVENT_TEMPLATE,
        creatorName: 'Nguyễn Văn A',
        content: 'Họp team ngân sách $100 $$ $&',
        eventAt
      });

      expect(out).toBe(
        '📢 [THÔNG BÁO SỰ KIỆN]\n👤 Người tạo: Nguyễn Văn A\n🕒 Thời gian: 20:30 20/05/2026\n📌 Họp team ngân sách $100 $$ $&'
      );
    });

    it('prepends title before content when title is non-empty and template lacks {{title}}', () => {
      const eventAt = utc7(2026, 5, 20, 9, 0);
      const out = formatEventAnnouncement({
        template: DEFAULT_EVENT_TEMPLATE,
        creatorName: 'Minh',
        title: '  Họp đầu tuần  ',
        content: 'Báo cáo tiến độ',
        eventAt
      });

      expect(out).toBe(
        '📢 [THÔNG BÁO SỰ KIỆN]\n👤 Người tạo: Minh\n🕒 Thời gian: 09:00 20/05/2026\n📌 Họp đầu tuần\nBáo cáo tiến độ'
      );
    });

    it('replaces {{title}} separately when template includes {{title}}', () => {
      const eventAt = utc7(2026, 5, 20, 9, 0);
      const out = formatEventAnnouncement({
        template: '[{{title}}] ({{time}}) - {{creator}}: {{content}}',
        creatorName: 'Minh',
        title: 'Lịch trực',
        content: 'Ca sáng',
        eventAt
      });

      expect(out).toBe('[Lịch trực] (09:00 20/05/2026) - Minh: Ca sáng');
    });

    it('always appends creator attribution when custom template omits {{creator}} (Review Focus #2)', () => {
      const eventAt = utc7(2026, 5, 20, 14, 0);
      const out = formatEventAnnouncement({
        template: '🔔 {{time}} — {{content}}',
        creatorName: 'Trần Bình',
        content: 'Review PR',
        eventAt
      });

      expect(out).toBe('🔔 14:00 20/05/2026 — Review PR\n👤 Người tạo: Trần Bình');
    });

    it('does not duplicate creator attribution when template uses whitespace inside {{ creator }}', () => {
      const eventAt = utc7(2026, 5, 20, 14, 0);
      const out = formatEventAnnouncement({
        template: 'Người tạo: {{ creator }} | {{time}} | {{content}}',
        creatorName: 'Trần Bình',
        content: 'Review PR',
        eventAt
      });

      expect(out).toBe('Người tạo: Trần Bình | 14:00 20/05/2026 | Review PR');
    });
  });

  describe('formatEventReminder', () => {
    it('formats advance reminder with creator attribution and optional title', () => {
      const eventAt = utc7(2026, 5, 20, 20, 0);
      expect(
        formatEventReminder({
          creatorName: 'Lê Hoa',
          title: 'Họp Sprint',
          content: 'Vào link Meet đúng giờ',
          eventAt,
          remindBeforeMinutes: 15
        })
      ).toBe(
        '⏰ [NHẮC SỰ KIỆN TRƯỚC 15 PHÚT]\n👤 Người tạo: Lê Hoa\n🕒 Diễn ra lúc: 20:00 20/05/2026\n📌 Họp Sprint\nVào link Meet đúng giờ'
      );

      expect(
        formatEventReminder({
          creatorName: 'Lê Hoa',
          content: 'Nộp báo cáo',
          eventAt,
          remindBeforeMinutes: 30
        })
      ).toBe(
        '⏰ [NHẮC SỰ KIỆN TRƯỚC 30 PHÚT]\n👤 Người tạo: Lê Hoa\n🕒 Diễn ra lúc: 20:00 20/05/2026\n📌 Nộp báo cáo'
      );
    });
  });
});

describe('event-command-parser', () => {
  describe('extractEventCommandBody (Review Focus #1)', () => {
    const botName = 'Nguyễn Hoàng Hiệp';

    it('matches @full botName, bare full botName, and word/prefix mentions with flexible whitespace & NFD/NFC', () => {
      expect(extractEventCommandBody('@Nguyễn Hoàng Hiệp /event list', botName)).toBe('list');
      expect(
        extractEventCommandBody(
          '  @nguyễn   hoàng  hiệp   /EVENT   help '.normalize('NFD'),
          botName.normalize('NFC')
        )
      ).toBe('help');

      // Bare full botName without @ (Messenger DOM innerText sometimes strips @)
      expect(extractEventCommandBody('Nguyễn Hoàng Hiệp /event 20:00 | Họp', botName)).toBe(
        '20:00 | Họp'
      );

      // Word / prefix mentions (length >= 2)
      expect(extractEventCommandBody('@Nguyễn /event list', botName)).toBe('list');
      expect(extractEventCommandBody('@Hiệp /event 20:00 | Họp', botName)).toBe('20:00 | Họp');
      expect(extractEventCommandBody('@Nguyễn Hoàng /event now | Test', botName)).toBe('now | Test');

      // Empty body after /event
      expect(extractEventCommandBody('@Hiệp /event', botName)).toBe('');
    });

    it('matches @bot fallback when botName is null/empty or configured', () => {
      expect(extractEventCommandBody('@bot /event help', null)).toBe('help');
      expect(extractEventCommandBody('@BOT /event list', '')).toBe('list');
      expect(extractEventCommandBody('@bot /event list', botName)).toBe('list');
    });

    it('returns null for casual mid-sentence /event, other-person mentions, bare /event, or partial non-word prefix', () => {
      expect(extractEventCommandBody('hôm qua gõ /event bị lỗi', botName)).toBeNull();
      expect(extractEventCommandBody('@Trần Bình /event 20:00 | Họp', botName)).toBeNull();
      expect(extractEventCommandBody('/event 20:00 | Họp', botName)).toBeNull();
      expect(extractEventCommandBody('@Ngọc /event list', botName)).toBeNull();
      expect(extractEventCommandBody('@Ng /event list', botName)).toBeNull();
      expect(extractEventCommandBody('@A /event list', 'A Bình')).toBeNull();
      expect(extractEventCommandBody('@Hiệp /eventuality list', botName)).toBeNull();
      expect(extractEventCommandBody('@Hiệp chào cả nhà', botName)).toBeNull();
    });
  });

  describe('parseEventCommand', () => {
    const botName = 'Nguyễn Hoàng Hiệp';
    // Fixed now: 2026-05-10 14:30:00 UTC+7
    const nowMs = utc7(2026, 5, 10, 14, 30, 0);

    it('returns null for non-command messages', () => {
      expect(parseEventCommand('hello @Nguyễn Hoàng Hiệp', { botName, nowMs })).toBeNull();
      expect(parseEventCommand('hôm qua gõ /event bị lỗi', { botName, nowMs })).toBeNull();
    });

    it('parses help, list, and cancel subcommands', () => {
      expect(parseEventCommand('@Hiệp /event', { botName, nowMs })).toEqual({ kind: 'help' });
      expect(parseEventCommand('@Hiệp /event help', { botName, nowMs })).toEqual({ kind: 'help' });
      expect(parseEventCommand('@Hiệp /event huong dan', { botName, nowMs })).toEqual({ kind: 'help' });

      expect(parseEventCommand('@Hiệp /event list', { botName, nowMs })).toEqual({ kind: 'list' });
      expect(parseEventCommand('@Hiệp /event DS', { botName, nowMs })).toEqual({ kind: 'list' });

      expect(parseEventCommand('@Hiệp /event cancel 12', { botName, nowMs })).toEqual({
        kind: 'cancel',
        eventId: 12
      });
      expect(parseEventCommand('@Hiệp /event delete #45', { botName, nowMs })).toEqual({
        kind: 'cancel',
        eventId: 45
      });
      expect(parseEventCommand('@Hiệp /event huy #7', { botName, nowMs })).toEqual({
        kind: 'cancel',
        eventId: 7
      });
      expect(parseEventCommand('@Hiệp /event xoa 9', { botName, nowMs })).toEqual({
        kind: 'cancel',
        eventId: 9
      });

      const badCancel = parseEventCommand('@Hiệp /event cancel abc', { botName, nowMs });
      expect(badCancel?.kind).toBe('error');

      const zeroCancel = parseEventCommand('@Hiệp /event cancel #0', { botName, nowMs });
      expect(zeroCancel?.kind).toBe('error');
    });

    it('parses immediate commands (now, ngay, 0m) and flags (--all, --daily, --weekly, --monthly, --remind)', () => {
      expect(
        parseEventCommand('@Hiệp /event --all now | Thông báo khẩn', { botName, nowMs })
      ).toEqual({
        kind: 'create',
        targetScope: 'all_monitored',
        recurrence: 'once',
        remindBeforeMinutes: null,
        sendImmediately: true,
        eventAt: nowMs,
        title: '',
        content: 'Thông báo khẩn'
      });

      expect(
        parseEventCommand('@Hiệp /event --remind=1h --daily all ngay | Họp mỗi ngày', {
          botName,
          nowMs
        })
      ).toEqual({
        kind: 'create',
        targetScope: 'all_monitored',
        recurrence: 'daily',
        remindBeforeMinutes: 60,
        sendImmediately: true,
        eventAt: nowMs,
        title: '',
        content: 'Họp mỗi ngày'
      });

      expect(
        parseEventCommand('@Hiệp /event --weekly --remind 15p 0m | Tổng kết tuần', {
          botName,
          nowMs
        })
      ).toEqual({
        kind: 'create',
        targetScope: 'specific',
        recurrence: 'weekly',
        remindBeforeMinutes: 15,
        sendImmediately: true,
        eventAt: nowMs,
        title: '',
        content: 'Tổng kết tuần'
      });
    });

    it('parses relative durations (m, p, h, d)', () => {
      expect(
        parseEventCommand('@Hiệp /event 30m | Nghỉ giải lao', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        sendImmediately: false,
        eventAt: nowMs + 30 * 60_000,
        content: 'Nghỉ giải lao'
      });

      expect(
        parseEventCommand('@Hiệp /event 15p | Check server', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        sendImmediately: false,
        eventAt: nowMs + 15 * 60_000
      });

      expect(
        parseEventCommand('@Hiệp /event 2h | Gửi báo cáo', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        sendImmediately: false,
        eventAt: nowMs + 2 * 3_600_000
      });

      expect(
        parseEventCommand('@Hiệp /event --monthly 1d | Đóng tiền phòng', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        recurrence: 'monthly',
        sendImmediately: false,
        eventAt: nowMs + 86_400_000
      });
    });

    it('parses explicit date and time formats in UTC+7', () => {
      expect(
        parseEventCommand('@Hiệp /event 20:00 15/05/2026 | Họp dự án', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        eventAt: utc7(2026, 5, 15, 20, 0)
      });

      expect(
        parseEventCommand('@Hiệp /event 09h30 15/05 | Họp sáng', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        eventAt: utc7(2026, 5, 15, 9, 30)
      });

      expect(
        parseEventCommand('@Hiệp /event 15-05-2026 8h | Ca sáng', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        eventAt: utc7(2026, 5, 15, 8, 0)
      });

      expect(
        parseEventCommand('@Hiệp /event 15/05 18h45 | Chốt đơn', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        eventAt: utc7(2026, 5, 15, 18, 45)
      });
    });

    it('parses natural day keywords (hôm nay, ngày mai, mai) and time-only rollover in UTC+7', () => {
      expect(
        parseEventCommand('@Hiệp /event 20:00 hôm nay | Tối nay họp', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        eventAt: utc7(2026, 5, 10, 20, 0)
      });

      expect(
        parseEventCommand('@Hiệp /event ngay mai 08:30 | Chào buổi sáng', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        eventAt: utc7(2026, 5, 11, 8, 30)
      });

      expect(
        parseEventCommand('@Hiệp /event 9h mai | Giao ban', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        eventAt: utc7(2026, 5, 11, 9, 0)
      });

      // Time-only in future today (now is 14:30)
      expect(
        parseEventCommand('@Hiệp /event 16:00 | Chiều nay', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        eventAt: utc7(2026, 5, 10, 16, 0)
      });

      expect(
        parseEventCommand('@Hiệp /event 20h | Họp tối nay', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        sendImmediately: false,
        eventAt: utc7(2026, 5, 10, 20, 0)
      });

      // Time-only already passed today (09:00 < 14:30) -> rolls to tomorrow in UTC+7
      expect(
        parseEventCommand('@Hiệp /event 09h | Sáng mai', { botName, nowMs })
      ).toMatchObject({
        kind: 'create',
        eventAt: utc7(2026, 5, 11, 9, 0)
      });

      // UTC midnight crossing check: 2026-05-10 18:00 UTC = 2026-05-11 01:00 UTC+7
      const utcMidnightCrossNow = Date.UTC(2026, 4, 10, 18, 0, 0);
      expect(
        parseEventCommand('@Hiệp /event 08:00 | Sáng ngày 11', {
          botName,
          nowMs: utcMidnightCrossNow
        })
      ).toMatchObject({
        kind: 'create',
        eventAt: utc7(2026, 5, 11, 8, 0)
      });
    });

    it('preserves multiline content and additional pipes inside content', () => {
      const cmd = parseEventCommand(
        '@Hiệp /event 20:00 | Dòng 1 | phần phụ\nDòng 2\n- Dòng 3',
        { botName, nowMs }
      );
      expect(cmd).toMatchObject({
        kind: 'create',
        content: 'Dòng 1 | phần phụ\nDòng 2\n- Dòng 3'
      });
    });

    it('rejects missing pipe, empty content, invalid calendar dates/times, bad remind, and past dates', () => {
      expect(parseEventCommand('@Hiệp /event 20:00 Họp', { botName, nowMs })?.kind).toBe('error');
      expect(parseEventCommand('@Hiệp /event 20:00 |   ', { botName, nowMs })?.kind).toBe('error');
      expect(
        parseEventCommand('@Hiệp /event 20:00 31/02/2027 | Sai ngày', { botName, nowMs })?.kind
      ).toBe('error');
      expect(
        parseEventCommand('@Hiệp /event 25:00 15/05/2026 | Sai giờ', { botName, nowMs })?.kind
      ).toBe('error');
      expect(
        parseEventCommand('@Hiệp /event 12:65 15/05/2026 | Sai phút', { botName, nowMs })?.kind
      ).toBe('error');
      expect(
        parseEventCommand('@Hiệp /event --remind 0m 20:00 | Sai remind', { botName, nowMs })?.kind
      ).toBe('error');
      expect(
        parseEventCommand('@Hiệp /event --remind 200h 20:00 | Quá hạn remind', { botName, nowMs })
          ?.kind
      ).toBe('error');

      // Explicit date in the past (> 60_000ms)
      expect(
        parseEventCommand('@Hiệp /event 10:00 10/05/2026 | Quá khứ', { botName, nowMs })
      ).toEqual({
        kind: 'error',
        message: 'Thời gian đã qua, vui lòng nhập thời gian trong tương lai.'
      });

      // Today keyword in the past (> 60_000ms)
      expect(
        parseEventCommand('@Hiệp /event 10:00 hôm nay | Quá khứ', { botName, nowMs })
      ).toEqual({
        kind: 'error',
        message: 'Thời gian đã qua, vui lòng nhập thời gian trong tương lai.'
      });

      // Within 60_000ms grace tolerance (14:29:30 when now is 14:30:00)
      expect(
        parseEventCommand('@Hiệp /event 14:29 10/05/2026 | Vừa kịp', {
          botName,
          nowMs: utc7(2026, 5, 10, 14, 29, 30)
        })
      ).toMatchObject({
        kind: 'create',
        eventAt: utc7(2026, 5, 10, 14, 29, 0)
      });
    });
  });
});
