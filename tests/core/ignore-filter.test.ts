import { describe, it, expect } from 'vitest';
import {
  isLikelyProfileUrlOrUid,
  normalizeDisplayName,
  normalizeSenderKey,
  parseProfileUidFromFacebookHtml,
  shouldIgnoreUnsend
} from '../../src/core/ignore-filter.js';
import type { IgnoredUserRule } from '../../src/shared/types.js';

describe('ignore-filter', () => {
  describe('normalizeDisplayName', () => {
    it('normalizes NFD decomposed Vietnamese text, collapses whitespace, and lowercases', () => {
      const nfd = '  Nguyễn   Văn\tÁnh  '.normalize('NFD');
      const nfc = 'Nguyễn Văn Ánh'.normalize('NFC');
      expect(normalizeDisplayName(nfd)).toBe(normalizeDisplayName(nfc));
      expect(normalizeDisplayName(nfd)).toBe('nguyễn văn ánh');
    });
  });

  describe('normalizeSenderKey', () => {
    it('extracts numeric id from profile.php URLs and username from vanity profile URLs', () => {
      expect(
        normalizeSenderKey('https://www.facebook.com/profile.php?id=1000998877&sk=about')
      ).toBe('1000998877');
      expect(
        normalizeSenderKey('https://m.facebook.com/minh.nguyen?ref=1')
      ).toBe('minh.nguyen');
      expect(
        normalizeSenderKey('https://www.messenger.com/e2ee/t/1000998877/')
      ).toBe('1000998877');
      expect(
        normalizeSenderKey('https://www.facebook.com/messages/t/Minh.Nguyen')
      ).toBe('minh.nguyen');
    });
  });

  describe('shouldIgnoreUnsend', () => {
    it('always ignores when message.isSelf is true, isSystemSelfUnsend is true, senderKey matches botSenderKey, or senderName matches botName', () => {
      expect(
        shouldIgnoreUnsend({
          message: { threadId: 'g1', senderName: 'User A', senderKey: 'u1', isSelf: true },
          isSystemSelfUnsend: false,
          botSenderKey: null,
          botName: null,
          rules: []
        })
      ).toEqual({ ignore: true, reason: 'self' });

      expect(
        shouldIgnoreUnsend({
          message: { threadId: 'g1', senderName: 'User A', senderKey: 'u1', isSelf: false },
          isSystemSelfUnsend: true,
          botSenderKey: null,
          botName: null,
          rules: []
        })
      ).toEqual({ ignore: true, reason: 'self' });

      expect(
        shouldIgnoreUnsend({
          message: {
            threadId: 'g1',
            senderName: 'Other Name',
            senderKey: 'https://www.facebook.com/profile.php?id=999888',
            isSelf: false
          },
          isSystemSelfUnsend: false,
          botSenderKey: '999888',
          botName: 'Bot Phụ',
          rules: []
        })
      ).toEqual({ ignore: true, reason: 'self' });

      expect(
        shouldIgnoreUnsend({
          message: {
            threadId: 'g1',
            senderName: '  Bot   Phụ '.normalize('NFD'),
            senderKey: null,
            isSelf: false
          },
          isSystemSelfUnsend: false,
          botSenderKey: '999888',
          botName: 'Bot Phụ'.normalize('NFC'),
          rules: []
        })
      ).toEqual({ ignore: true, reason: 'self' });
    });

    it('matches NFD decomposed Vietnamese display names and extra spaces against NFC ignore rules (Review Focus #2)', () => {
      const nfcRuleName = 'Nguyễn Văn Ánh'.normalize('NFC');
      const nfdDomName = '  Nguyễn   Văn Ánh '.normalize('NFD');
      const rules: IgnoredUserRule[] = [
        {
          id: 7,
          scopeThreadId: null,
          matchType: 'display_name',
          matchValue: nfcRuleName,
          note: '',
          createdAt: 1
        }
      ];

      const res = shouldIgnoreUnsend({
        message: { threadId: 'g1', senderName: nfdDomName, senderKey: null, isSelf: false },
        isSystemSelfUnsend: false,
        botSenderKey: null,
        botName: null,
        rules
      });

      expect(res).toEqual({ ignore: true, reason: 'rule', matchedRuleId: 7 });
    });

    it('normalizes full Facebook profile URLs for sender_key and respects global (null) vs per-group scopeThreadId', () => {
      const rules: IgnoredUserRule[] = [
        {
          id: 3,
          scopeThreadId: 'g2',
          matchType: 'sender_key',
          matchValue: 'https://facebook.com/profile.php?id=1000998877',
          note: 'Chỉ bỏ qua ở nhóm g2',
          createdAt: 1
        },
        {
          id: 4,
          scopeThreadId: null,
          matchType: 'sender_key',
          matchValue: 'minh.nguyen',
          note: 'Bỏ qua toàn cục',
          createdAt: 2
        }
      ];

      // Scoped rule matches in 'g2'
      expect(
        shouldIgnoreUnsend({
          message: {
            threadId: 'g2',
            senderName: 'User 99',
            senderKey: 'https://www.facebook.com/profile.php?id=1000998877&sk=about',
            isSelf: false
          },
          isSystemSelfUnsend: false,
          botSenderKey: null,
          botName: null,
          rules
        })
      ).toEqual({ ignore: true, reason: 'rule', matchedRuleId: 3 });

      // Scoped rule does NOT match in 'g1'
      expect(
        shouldIgnoreUnsend({
          message: {
            threadId: 'g1',
            senderName: 'User 99',
            senderKey: 'https://www.facebook.com/profile.php?id=1000998877&sk=about',
            isSelf: false
          },
          isSystemSelfUnsend: false,
          botSenderKey: null,
          botName: null,
          rules
        })
      ).toEqual({ ignore: false });

      // Global rule (scopeThreadId: null) matches in any group against mobile profile URL
      expect(
        shouldIgnoreUnsend({
          message: {
            threadId: 'g99',
            senderName: 'Minh',
            senderKey: 'https://m.facebook.com/minh.nguyen?ref=1',
            isSelf: false
          },
          isSystemSelfUnsend: false,
          botSenderKey: null,
          botName: null,
          rules
        })
      ).toEqual({ ignore: true, reason: 'rule', matchedRuleId: 4 });
    });

    it('matches vanity Facebook profile URL rules via resolvedSenderKey against numeric Messenger UID and avoids false self-ignore on shared display names', () => {
      expect(isLikelyProfileUrlOrUid('https://www.facebook.com/nguyenhoang.hiep2804')).toBe(true);
      expect(isLikelyProfileUrlOrUid('fb.com/nguyenhoang.hiep2804')).toBe(true);
      expect(isLikelyProfileUrlOrUid('100030652008713')).toBe(true);
      expect(isLikelyProfileUrlOrUid('Nguyễn Hoàng Hiệp')).toBe(false);

      const sampleFbHtml =
        '{"props":{"viewerID":"100092325038237","userVanity":"nguyenhoang.hiep2804","userID":"100030652008713"}}';
      expect(parseProfileUidFromFacebookHtml(sampleFbHtml, 'nguyenhoang.hiep2804')).toBe(
        '100030652008713'
      );

      // Different numeric UIDs with the exact same Vietnamese full name must NOT be treated as 'self'
      expect(
        shouldIgnoreUnsend({
          message: {
            threadId: '30498844719718191',
            senderName: 'Nguyễn Hoàng Hiệp',
            senderKey: '100030652008713',
            isSelf: false
          },
          isSystemSelfUnsend: false,
          botSenderKey: '100092325038237',
          botName: 'Nguyễn Hoàng Hiệp',
          rules: []
        })
      ).toEqual({ ignore: false });

      // Vanity URL rule with resolvedSenderKey matches numeric message.senderKey
      const rules: IgnoredUserRule[] = [
        {
          id: 1,
          scopeThreadId: null,
          matchType: 'sender_key',
          matchValue: 'https://www.facebook.com/nguyenhoang.hiep2804',
          resolvedSenderKey: '100030652008713',
          note: '',
          createdAt: 1
        }
      ];

      expect(
        shouldIgnoreUnsend({
          message: {
            threadId: '30498844719718191',
            senderName: 'Hiệp',
            senderKey: '100030652008713',
            isSelf: false
          },
          isSystemSelfUnsend: false,
          botSenderKey: '100092325038237',
          botName: 'Nguyễn Hoàng Hiệp',
          rules
        })
      ).toEqual({ ignore: true, reason: 'rule', matchedRuleId: 1 });
    });
  });
});
