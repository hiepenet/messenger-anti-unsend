import { describe, it, expect } from 'vitest';
import {
  shouldTranslateChinese,
  stripMentionsAndNoise
} from '../../src/core/chinese-detector.js';

describe('chinese-detector', () => {
  describe('stripMentionsAndNoise', () => {
    it('strips URLs and normalizes whitespace', () => {
      expect(stripMentionsAndNoise('  Xem https://example.com/a?b=1   nè  ')).toBe('Xem nè');
      expect(stripMentionsAndNoise('http://foo.bar/path')).toBe('');
    });

    it('strips exact mention values longest-first and escapes regex metacharacters', () => {
      expect(
        stripMentionsAndNoise('@阮俊平 xuống đê @阮俊', {
          mentions: {
            '1': '@阮俊',
            '2': '@阮俊平'
          }
        })
      ).toBe('xuống đê');

      expect(
        stripMentionsAndNoise('@a.b(c)+[1] chào bạn', {
          mentions: {
            '1': '@a.b(c)+[1]'
          }
        })
      ).toBe('chào bạn');
    });

    it('strips @knownSenderNames longest-first case-insensitively and skips empty entries', () => {
      expect(
        stripMentionsAndNoise('@阮俊平 @alice xuống đê', {
          knownSenderNames: ['', '   ', '阮俊', '阮俊平', 'Alice']
        })
      ).toBe('xuống đê');
    });

    it('strips uncached @Han fallback mentions without removing surrounding text', () => {
      expect(stripMentionsAndNoise('@李明 đi chưa')).toBe('đi chưa');
      expect(stripMentionsAndNoise('@阮俊平 你什么时候来?')).toBe('你什么时候来?');
    });

    it('returns empty string for empty or whitespace-only input', () => {
      expect(stripMentionsAndNoise('')).toBe('');
      expect(stripMentionsAndNoise('   \t\n  ')).toBe('');
    });
  });

  describe('shouldTranslateChinese', () => {
    it('returns false for empty, whitespace, pure Vietnamese, and pure English', () => {
      expect(shouldTranslateChinese('')).toBe(false);
      expect(shouldTranslateChinese('   \n\t ')).toBe(false);
      expect(shouldTranslateChinese('Ra 14 ngồi lúc đi')).toBe(false);
      expect(shouldTranslateChinese('ok bro gg')).toBe(false);
    });

    it('returns false for URLs, emojis, and numbers only', () => {
      expect(shouldTranslateChinese('https://example.com/你好')).toBe(false);
      expect(shouldTranslateChinese('😂😂😂 👍🔥')).toBe(false);
      expect(shouldTranslateChinese('123456 7890')).toBe(false);
    });

    it('returns false when Han characters come only from mentions metadata (Layer 1)', () => {
      expect(
        shouldTranslateChinese('@阮俊平 xuống đê', {
          mentions: { '1': '@阮俊平' }
        })
      ).toBe(false);
    });

    it('returns false when Han characters come only from @knownSenderNames (Layer 2)', () => {
      expect(
        shouldTranslateChinese('@阮俊平 xuống đê', {
          knownSenderNames: ['阮俊平']
        })
      ).toBe(false);
    });

    it('returns false for uncached @Han mention without mentions or knownSenderNames (Layer 3)', () => {
      expect(shouldTranslateChinese('@李明 đi chưa')).toBe(false);
    });

    it('returns false for standalone Han known sender name without @', () => {
      expect(
        shouldTranslateChinese('阮俊平', {
          knownSenderNames: ['阮俊平']
        })
      ).toBe(false);
    });

    it('returns false for URL combined with Vietnamese and @Han mention', () => {
      expect(
        shouldTranslateChinese('https://youtu.be/abc123 @阮俊平 xem cái này đi', {
          mentions: { '1': '@阮俊平' }
        })
      ).toBe(false);
    });

    it('returns true when real Chinese text remains after stripping @Han mention', () => {
      expect(shouldTranslateChinese('@阮俊平 你什么时候来?')).toBe(true);
    });

    it('returns true for short Chinese and mixed Chinese-Vietnamese text', () => {
      expect(shouldTranslateChinese('好')).toBe(true);
      expect(shouldTranslateChinese('懂了')).toBe(true);
      expect(shouldTranslateChinese('mấy giờ 你来?')).toBe(true);
    });

    it('returns true for non-Han mention followed by Chinese text', () => {
      expect(shouldTranslateChinese('@mọi người 今天几点?')).toBe(true);
    });
  });
});
