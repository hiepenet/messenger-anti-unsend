import type { CachedMessage, IgnoredUserRule } from '../shared/types.js';

export function normalizeDisplayName(name: string): string {
  return name.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function isLikelyProfileUrlOrUid(raw: string): boolean {
  const trimmed = raw.normalize('NFC').trim();
  if (!trimmed) {
    return false;
  }
  if (/^[1-9]\d{5,24}$/.test(trimmed)) {
    return true;
  }
  if (/^(?:https?:\/\/)?(?:www\.|m\.|mbasic\.|web\.)?(?:facebook|fb|messenger)\.com\/.+/i.test(trimmed)) {
    return true;
  }
  return false;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseProfileUidFromFacebookHtml(
  html: string,
  expectedVanity?: string
): string | null {
  if (!html) {
    return null;
  }

  if (expectedVanity && expectedVanity.trim()) {
    const esc = escapeRegExp(expectedVanity.trim());
    const vanityFirst = new RegExp(
      `"userVanity"\\s*:\\s*"${esc}"[^{}]{0,160}?"userID"\\s*:\\s*"([1-9]\\d{4,24})"`,
      'i'
    ).exec(html);
    if (vanityFirst?.[1]) {
      return vanityFirst[1];
    }

    const idFirst = new RegExp(
      `"userID"\\s*:\\s*"([1-9]\\d{4,24})"[^{}]{0,160}?"userVanity"\\s*:\\s*"${esc}"`,
      'i'
    ).exec(html);
    if (idFirst?.[1]) {
      return idFirst[1];
    }
  }

  const patterns: RegExp[] = [
    /"selectedID"\s*:\s*"([1-9]\d{4,24})"\s*,\s*"selectedSpaceType"\s*:\s*"profile"/i,
    /"profile_owner"\s*:\s*\{[^{}]{0,180}?"id"\s*:\s*"([1-9]\d{4,24})"/i,
    /fb:\/\/profile\/([1-9]\d{4,24})/i,
    /"userVanity"\s*:\s*"[^"]+"[^{}]{0,160}?"userID"\s*:\s*"([1-9]\d{4,24})"/i
  ];

  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) {
      return m[1];
    }
  }

  return null;
}

export function normalizeSenderKey(raw: string): string {
  const trimmed = raw.normalize('NFC').trim();
  if (!trimmed) {
    return '';
  }

  let urlToParse: string | null = null;
  if (/^https?:\/\//i.test(trimmed)) {
    urlToParse = trimmed;
  } else if (/^(?:www\.|m\.|mbasic\.|web\.)?(?:facebook|fb|messenger)\.com(?:\/|$)/i.test(trimmed)) {
    urlToParse = `https://${trimmed}`;
  } else if (trimmed.startsWith('/')) {
    urlToParse = `https://www.facebook.com${trimmed}`;
  }

  if (urlToParse !== null) {
    try {
      const url = new URL(urlToParse);
      const segments = url.pathname.split('/').filter(Boolean);
      const first = segments[0]?.toLowerCase();

      if (first === 'profile.php') {
        const id = url.searchParams.get('id');
        return id ? decodeURIComponent(id).normalize('NFC').trim().toLowerCase() : '';
      }

      if (first === 'people' && segments.length >= 3) {
        return decodeURIComponent(segments[2]).normalize('NFC').trim().toLowerCase();
      }

      let idx = 0;
      while (idx < segments.length && ['messages', 'e2ee', 't'].includes(segments[idx].toLowerCase())) {
        idx++;
      }

      if (idx < segments.length) {
        return decodeURIComponent(segments[idx]).normalize('NFC').trim().toLowerCase();
      }

      return '';
    } catch {
      // Fall through to plain string normalization when URL parsing fails
    }
  }

  return trimmed.toLowerCase();
}

export function shouldIgnoreUnsend(input: {
  message: Pick<CachedMessage, 'threadId' | 'senderName' | 'senderKey' | 'isSelf'>;
  isSystemSelfUnsend: boolean;
  botSenderKey: string | null;
  botName: string | null;
  rules: IgnoredUserRule[];
}): { ignore: boolean; reason?: 'self' | 'rule'; matchedRuleId?: number } {
  const { message, isSystemSelfUnsend, botSenderKey, botName, rules } = input;

  if (message.isSelf || isSystemSelfUnsend) {
    return { ignore: true, reason: 'self' };
  }

  const normalizedMsgKey = message.senderKey ? normalizeSenderKey(message.senderKey) : '';
  const normalizedBotKey = botSenderKey ? normalizeSenderKey(botSenderKey) : '';
  if (normalizedMsgKey !== '' && normalizedBotKey !== '' && normalizedMsgKey === normalizedBotKey) {
    return { ignore: true, reason: 'self' };
  }

  const normalizedMsgName = normalizeDisplayName(message.senderName);
  const normalizedBotName = botName ? normalizeDisplayName(botName) : '';
  const hasKnownDifferentUid =
    normalizedMsgKey !== '' && normalizedBotKey !== '' && normalizedMsgKey !== normalizedBotKey;

  if (
    !hasKnownDifferentUid &&
    normalizedMsgName !== '' &&
    normalizedBotName !== '' &&
    normalizedMsgName === normalizedBotName
  ) {
    return { ignore: true, reason: 'self' };
  }

  for (const rule of rules) {
    if (rule.scopeThreadId !== null && rule.scopeThreadId !== message.threadId) {
      continue;
    }

    if (rule.matchType === 'sender_key') {
      const normalizedRuleKey = normalizeSenderKey(rule.matchValue);
      const normalizedResolvedKey = rule.resolvedSenderKey
        ? normalizeSenderKey(rule.resolvedSenderKey)
        : '';
      if (
        normalizedMsgKey !== '' &&
        ((normalizedRuleKey !== '' && normalizedMsgKey === normalizedRuleKey) ||
          (normalizedResolvedKey !== '' && normalizedMsgKey === normalizedResolvedKey))
      ) {
        return { ignore: true, reason: 'rule', matchedRuleId: rule.id };
      }
    } else if (rule.matchType === 'display_name') {
      const normalizedRuleName = normalizeDisplayName(rule.matchValue);
      if (normalizedMsgName !== '' && normalizedRuleName !== '' && normalizedMsgName === normalizedRuleName) {
        return { ignore: true, reason: 'rule', matchedRuleId: rule.id };
      }
    }
  }

  return { ignore: false };
}
