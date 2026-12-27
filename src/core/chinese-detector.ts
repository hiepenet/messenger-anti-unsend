export interface ChineseDetectOptions {
  mentions?: Record<string, string>;
  knownSenderNames?: string[];
}

const URL_REGEX = /https?:\/\/\S+/gi;
const HAN_MENTION_REGEX = /@\p{Script=Han}+/gu;
const HAN_CHAR_REGEX = /\p{Script=Han}/u;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripMentionsAndNoise(text: string, opts?: ChineseDetectOptions): string {
  if (!text || !text.trim()) {
    return '';
  }

  let result = text.replace(URL_REGEX, ' ');

  // Layer 1: strip exact mention strings from message metadata, longest-first.
  if (opts?.mentions) {
    const mentionValues = Object.values(opts.mentions)
      .filter((value) => typeof value === 'string' && value.length > 0)
      .sort((a, b) => b.length - a.length);

    for (const mention of mentionValues) {
      result = result.replace(new RegExp(escapeRegex(mention), 'g'), ' ');
    }
  }

  // Layer 2: strip @<knownSenderName>, longest-first, case-insensitive.
  if (opts?.knownSenderNames) {
    const names = opts.knownSenderNames
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
      .sort((a, b) => b.length - a.length);

    for (const name of names) {
      result = result.replace(new RegExp(`@${escapeRegex(name)}`, 'gi'), ' ');
    }
  }

  // Layer 3: fallback for uncached @ChineseName typed manually.
  result = result.replace(HAN_MENTION_REGEX, ' ');

  return result.replace(/\s+/g, ' ').trim();
}

export function shouldTranslateChinese(text: string, opts?: ChineseDetectOptions): boolean {
  if (!text || !text.trim()) {
    return false;
  }

  const cleaned = stripMentionsAndNoise(text, opts);
  if (!cleaned) {
    return false;
  }

  if (opts?.knownSenderNames) {
    const cleanedLower = cleaned.toLowerCase();
    for (const rawName of opts.knownSenderNames) {
      const name = rawName.trim();
      if (name && HAN_CHAR_REGEX.test(name) && cleanedLower === name.toLowerCase()) {
        return false;
      }
    }
  }

  return HAN_CHAR_REGEX.test(cleaned);
}
