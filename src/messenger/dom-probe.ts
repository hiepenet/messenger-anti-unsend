import type { MediaType, SpecialIconType } from '../shared/types.js';

export interface DomMediaCandidate {
  mediaType: MediaType;
  src: string | null;
  altOrName: string;
  displayedSizeText: string | null;
}

export interface ObservedDomMessage {
  localMsgId: string;
  senderName: string;
  senderKey: string | null;
  isSelf: boolean;
  textContent: string;
  specialIcon?: SpecialIconType | null;
  stickerId?: string | null;
  stickerUri?: string | null;
  media: DomMediaCandidate[];
}

export interface ObservedDomUnsend {
  localMsgId: string;
  isSystemSelfUnsend: boolean;
}

export interface ObservedDomEdit {
  localMsgId: string;
  newTextContent: string;
}

export interface ObservedDomMediaUpdate {
  localMsgId: string;
  senderName: string;
  senderKey: string | null;
  isSelf: boolean;
  specialIcon?: SpecialIconType | null;
  stickerId?: string | null;
  stickerUri?: string | null;
  media: DomMediaCandidate[];
}

export interface DomProbeCallbacks {
  onNewMessage(msg: ObservedDomMessage): void;
  onMessageEdited(edit: ObservedDomEdit): void;
  onMessageUnsent(unsend: ObservedDomUnsend): void;
  onMessageMediaAdded?(update: ObservedDomMediaUpdate): void;
}

export function attachDomProbe(
  mainRoot: HTMLElement,
  callbacks: DomProbeCallbacks,
  options?: { throttleMs?: number; maxTrackedRows?: number }
): { scanExisting(): void; disconnect(): void; getTrackedCount(): number } {
  const win = mainRoot.ownerDocument?.defaultView;
  const ObserverCtor =
    win?.MutationObserver ??
    (typeof MutationObserver !== 'undefined' ? MutationObserver : undefined);

  if (!ObserverCtor) {
    throw new Error('MutationObserver is not available in the target DOM environment');
  }

  interface SenderContext {
    senderName: string;
    senderKey: string | null;
    isSelf: boolean;
  }

  interface TrackedRow {
    localMsgId: string;
    status: 'active' | 'unsent';
    textContent: string;
    mediaCount: number;
    specialIcon: SpecialIconType | null;
    senderContext: SenderContext;
    userBubbleList: Element[];
    rowEl: Element;
  }

  const ROW_SELECTOR =
    '[role="row"], [data-scope="messages_table"][data-message-id], [data-scope="messages_table"][aria-roledescription]';
  const SELF_LABEL_EXACT_RE = /^(?:bạn đã gửi|you sent)$/i;
  const SELF_LABEL_PREFIX_RE = /^(?:bạn đã gửi|you sent)(?:\s|:|$)/i;
  const VIETNAMESE_SELF_RE = /bạn đã gửi/i;
  const EDITED_BADGE_EXACT_RE = /^(?:đã chỉnh sửa|edited)$/i;
  const UNSEND_NOTICE_RE =
    /đã (?:thu hồi|xóa) (?:một )?tin nhắn|tin nhắn đã (?:xóa|thu hồi)|(?:unsent|removed) a message|message (?:unsent|removed)/i;
  const SELF_UNSEND_RE =
    /(?:^|[^\p{L}\p{N}])(?:bạn đã (?:thu hồi|xóa) (?:một )?tin nhắn|you (?:unsent|removed) a message)|,\s*(?:bạn|you):\s*(?:tin nhắn đã (?:xóa|thu hồi)|message (?:unsent|removed))/iu;
  const ARIA_TOMBSTONE_RE =
    /:\s*(?:tin nhắn đã (?:xóa|thu hồi)|message (?:unsent|removed))\s*$/i;
  const ARIA_SENDER_RE = /^(?:lúc|at)\s+[^,]+,\s*([^:]+):/i;
  const SCREEN_READER_SUMMARY_RE = /^(?:nhập,\s*tin nhắn|enter,\s*message)/i;
  const SEEN_BY_RE = /^(?:đã xem bởi|seen by)\b/i;
  const STICKER_RE = /sticker|nhãn dán/i;
  const LIKE_ICON_RE = /thumbs?\s*up|dấu thích|lượt thích|ký hiệu thích|^(?:like|thích)$/i;
  const ARIA_STICKER_TITLE_RE = /(?:titled|tiêu đề là)\s+(.+)$/i;
  const VOICE_RE = /tin nhắn thoại|voice/i;
  const VIDEO_PLAY_RE = /(?:phát video|play video)/i;
  const GENERIC_MEDIA_ALT_RE =
    /^(?:ảnh|hình ảnh|mở ảnh|open photo|photo|image|gif|hình ảnh gif|video|sticker|nhãn dán|no photo description available|có thể là hình ảnh|may be an image)\b/i;
  const REACTION_ACTION_RE = /bày tỏ cảm xúc|react|trả lời|reply|xem thêm|more actions/i;
  const EMOJI_CHAR_RE = /\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{Regional_Indicator}/u;
  const PURE_SIZE_RE = /^\d+(?:[.,]\d+)?\s*(?:B|KB|MB|GB|TB)$/i;
  const SIZE_EXTRACT_RE = /\b(\d+(?:[.,]\d+)?\s*(?:B|KB|MB|GB|TB))\b/i;
  const PURE_TIME_RE = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?$/i;
  const DOWNLOAD_WORD_RE = /^(?:tải xuống|download)$/i;
  const TOMBSTONE_CLASS_RE = /\b(?:unsent|unsend|tombstone|recalled)\b/i;
  const ITALIC_STYLE_RE = /font-style\s*:\s*italic/i;

  const throttleMs = Math.max(0, options?.throttleMs ?? 40);
  const maxTrackedRows = Math.max(1, options?.maxTrackedRows ?? 400);
  const trackedRows = new Map<string, TrackedRow>();
  const knownFullNames = new Map<string, string>();
  const fiberSenderKeyCache = new WeakMap<Element, string>();
  const seededAvatarRows = new WeakSet<Element>();
  const MAX_KNOWN_NAMES = 500;
  const instancePrefix = `au-${Date.now().toString(36)}`;
  let seq = 0;
  let disconnected = false;
  let lastScanAt = 0;
  let pendingScanTimer: ReturnType<typeof setTimeout> | null = null;

  const ops = {
    isElement(node: Node): node is Element {
      return node.nodeType === 1;
    },

    normalizeProfileHref(rawHref: string): string | null {
      const trimmed = rawHref.trim();
      if (!trimmed || /^(?:blob:|data:|javascript:|#)/i.test(trimmed)) {
        return null;
      }
      if (/\/photo|\/videos|fbsbx\.com|fbcdn\.net|scontent/i.test(trimmed)) {
        return null;
      }
      return trimmed.length > 1 && trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
    },

    isHeadingOrSenderMeta(el: Element): boolean {
      return (
        el.closest('h1, h2, h3, h4, h5, h6, [role="heading"], header, [data-sender], .sender-name') !== null
      );
    },

    isUiChrome(el: Element): boolean {
      if (el.closest('time, [data-timestamp], [data-reactions], script, style, [role="tooltip"]')) {
        return true;
      }
      const btn = el.closest('button, [role="button"]');
      if (!btn) {
        return false;
      }
      if (btn.tagName.toUpperCase() === 'BUTTON') {
        return true;
      }
      const aria = btn.getAttribute('aria-label') ?? '';
      if (btn.getAttribute('tabindex') === '-1' && SCREEN_READER_SUMMARY_RE.test(aria)) {
        return true;
      }
      return REACTION_ACTION_RE.test(aria);
    },

    hasEditedOrActionControls(row: Element): boolean {
      const actionEls = Array.from(row.querySelectorAll('button, [role="button"]'));
      for (const btn of actionEls) {
        const aria = btn.getAttribute('aria-label') ?? '';
        if (REACTION_ACTION_RE.test(aria)) {
          return true;
        }
      }
      const leaves = Array.from(row.querySelectorAll('*'));
      for (const leaf of leaves) {
        if (leaf.children.length === 0) {
          const t = leaf.textContent?.trim() ?? '';
          if (EDITED_BADGE_EXACT_RE.test(t)) {
            return true;
          }
        }
      }
      return false;
    },

    isSafeAttachmentHref(rawHref: string | null): boolean {
      if (!rawHref) {
        return true;
      }
      const trimmed = rawHref.trim();
      if (!trimmed) {
        return true;
      }
      if (/^javascript:/i.test(trimmed)) {
        return false;
      }
      if (/^https?:\/\/l\.(?:messenger|facebook)\.com\/l\.php/i.test(trimmed)) {
        return false;
      }
      if (/^(?:blob:|data:|\/|\?|\.)/i.test(trimmed)) {
        return true;
      }
      if (/^https?:\/\//i.test(trimmed)) {
        try {
          const parsed = new URL(trimmed);
          const host = parsed.hostname.toLowerCase();
          if (
            host === 'localhost' ||
            host === '127.0.0.1' ||
            host === '::1' ||
            host === '[::1]'
          ) {
            return true;
          }
          if (host === 'l.messenger.com' || host === 'l.facebook.com') {
            return false;
          }
          return (
            host === 'messenger.com' ||
            host.endsWith('.messenger.com') ||
            host === 'facebook.com' ||
            host.endsWith('.facebook.com') ||
            host.endsWith('.fbsbx.com') ||
            host.endsWith('.fbcdn.net')
          );
        } catch {
          return false;
        }
      }
      return true;
    },

    isTombstoneElement(el: Element, row: Element, tracked?: TrackedRow): boolean {
      const text = el.textContent?.trim() ?? '';
      const rowAria = row.getAttribute('aria-label')?.trim() ?? '';
      const hasAriaTombstone = ARIA_TOMBSTONE_RE.test(rowAria);
      if (!UNSEND_NOTICE_RE.test(text) && !hasAriaTombstone) {
        return false;
      }
      if (el.closest('[data-message-bubble]')) {
        return false;
      }
      if (ops.hasEditedOrActionControls(row)) {
        return false;
      }
      if (tracked && tracked.status === 'active') {
        if (tracked.userBubbleList.some((b) => b === el || b.contains(el))) {
          return false;
        }
        if (
          tracked.userBubbleList.length > 0 &&
          !tracked.userBubbleList.some((b) => row.contains(b))
        ) {
          return true;
        }
      }
      if (hasAriaTombstone) {
        return true;
      }
      if (
        el.matches('[data-unsent], [data-unsend], [data-tombstone], [data-system-message]') ||
        el.closest('[data-unsent], [data-unsend], [data-tombstone], [data-system-message]') !== null
      ) {
        return true;
      }
      if (
        (el.matches('i, em') || el.closest('i, em') !== null) &&
        el.closest('[dir="auto"]') === null
      ) {
        return true;
      }
      if (ITALIC_STYLE_RE.test(el.getAttribute('style') ?? '')) {
        return true;
      }
      const cls = typeof el.className === 'string' ? el.className : '';
      return TOMBSTONE_CLASS_RE.test(cls);
    },

    findStickerLabel(el: Element, row: Element): string | null {
      let cur: Element | null = el;
      while (cur && cur !== row && row.contains(cur)) {
        const aria = cur.getAttribute('aria-label')?.trim() ?? '';
        if (STICKER_RE.test(aria)) {
          return aria;
        }
        const alt = cur.getAttribute('alt')?.trim() ?? '';
        if (STICKER_RE.test(alt)) {
          return alt;
        }
        const testId = cur.getAttribute('data-testid') ?? '';
        const mediaAttr = cur.getAttribute('data-media-type') ?? '';
        const cls = typeof cur.className === 'string' ? cur.className : '';
        if (
          cur.hasAttribute('data-sticker') ||
          STICKER_RE.test(testId) ||
          STICKER_RE.test(mediaAttr) ||
          STICKER_RE.test(cls)
        ) {
          return aria || alt || 'sticker';
        }
        cur = cur.parentElement;
      }
      return null;
    },

    isInlineEmojiImg(img: Element, row: Element): boolean {
      if (ops.findStickerLabel(img, row) !== null) {
        return false;
      }
      const src = img.getAttribute('src') ?? '';
      const cls = typeof img.className === 'string' ? img.className : '';
      if (img.hasAttribute('data-emoji') || /images\/emoji\.php|\/emoji\//i.test(src) || /\bemoji\b/i.test(cls)) {
        return true;
      }
      const alt = img.getAttribute('alt')?.trim() ?? '';
      if (alt && alt.length <= 16 && EMOJI_CHAR_RE.test(alt) && img.closest('[dir="auto"]') !== null) {
        return true;
      }
      return false;
    },

    decodeFiberSenderId(raw: unknown): string | null {
      if (
        Array.isArray(raw) &&
        raw.length === 2 &&
        typeof raw[0] === 'number' &&
        typeof raw[1] === 'number' &&
        Number.isFinite(raw[0]) &&
        Number.isFinite(raw[1])
      ) {
        try {
          const val = (BigInt(Math.trunc(raw[0])) << 32n) | BigInt(raw[1] >>> 0);
          const str = val.toString();
          return /^[1-9]\d{4,24}$/.test(str) ? str : null;
        } catch {
          return null;
        }
      }
      if (typeof raw === 'string') {
        const s = raw.trim();
        return /^[1-9]\d{4,24}$/.test(s) ? s : null;
      }
      if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
        const s = String(raw);
        return /^[1-9]\d{4,24}$/.test(s) ? s : null;
      }
      if (typeof raw === 'bigint' && raw > 0n) {
        const s = raw.toString();
        return /^[1-9]\d{4,24}$/.test(s) ? s : null;
      }
      return null;
    },

    extractFiberMessageMeta(row: Element): { senderKey: string | null; stickerId: string | null } {
      type FiberLike = {
        memoizedProps?: Record<string, unknown>;
        return?: FiberLike | null;
        child?: FiberLike | null;
        sibling?: FiberLike | null;
      };

      let senderKey: string | null = null;
      let stickerId: string | null = null;

      const inspectProps = (props: Record<string, unknown> | undefined): void => {
        if (!props || typeof props !== 'object') return;
        const msg = props.message as Record<string, unknown> | undefined;
        if (msg && typeof msg === 'object') {
          if (!senderKey) {
            senderKey = ops.decodeFiberSenderId(
              msg.senderId ?? msg.author ?? msg.actorId ?? msg.sender_id
            );
          }
          if (!stickerId) {
            stickerId = ops.decodeFiberSenderId(msg.stickerId ?? msg.sticker_id);
          }
        }
        if (!senderKey) {
          senderKey = ops.decodeFiberSenderId(
            props.senderId ?? props.authorId ?? props.actorID
          );
        }
        if (!stickerId) {
          stickerId = ops.decodeFiberSenderId(props.stickerId ?? props.stickerID);
        }
      };

      const getFiber = (el: Element | null): FiberLike | null => {
        if (!el) return null;
        const ownKeys = Object.keys(el);
        const fiberKey = ownKeys.find(
          (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
        );
        if (!fiberKey) return null;
        return ((el as unknown as Record<string, unknown>)[fiberKey] as FiberLike | null) ?? null;
      };

      const walkUp = (start: FiberLike | null): void => {
        let cur = start;
        let depth = 0;
        while (cur && typeof cur === 'object' && depth < 30 && (!senderKey || !stickerId)) {
          inspectProps(cur.memoizedProps);
          cur = cur.return ?? null;
          depth++;
        }
      };

      const walkDown = (start: FiberLike | null): void => {
        if (!start) return;
        const queue: Array<{ node: FiberLike; depth: number }> = [{ node: start, depth: 0 }];
        const visited = new Set<FiberLike>();
        let visitedCount = 0;
        while (queue.length > 0 && visitedCount < 45 && (!senderKey || !stickerId)) {
          const item = queue.shift()!;
          const { node, depth } = item;
          if (visited.has(node)) continue;
          visited.add(node);
          visitedCount++;
          inspectProps(node.memoizedProps);
          if (depth < 8 && node.child) {
            let child: FiberLike | null | undefined = node.child;
            let siblings = 0;
            while (child && siblings < 8) {
              queue.push({ node: child, depth: depth + 1 });
              child = child.sibling;
              siblings++;
            }
          }
        }
      };

      const rowFiber = getFiber(row);
      walkUp(rowFiber);
      if (!senderKey || !stickerId) {
        walkDown(rowFiber);
      }
      if (!senderKey || !stickerId) {
        const inner = row.querySelector('img, [role="img"], h4, [dir="auto"]');
        if (inner) {
          walkUp(getFiber(inner));
        }
      }

      return { senderKey, stickerId };
    },

    extractFiberSenderKey(row: Element): string | null {
      const cached = fiberSenderKeyCache.get(row);
      if (cached !== undefined) {
        return cached;
      }
      const resolved = ops.extractFiberMessageMeta(row).senderKey;
      if (resolved) {
        fiberSenderKeyCache.set(row, resolved);
      }
      return resolved;
    },

    isMoreCompleteName(candidate: string, existing: string | null): boolean {
      const c = candidate.trim();
      if (!c || c === 'Unknown' || SELF_LABEL_EXACT_RE.test(c)) {
        return false;
      }
      if (!existing || !existing.trim() || existing.trim() === 'Unknown') {
        return true;
      }
      const e = existing.trim();
      const cWords = c.split(/\s+/).length;
      const eWords = e.split(/\s+/).length;
      if (cWords !== eWords) {
        return cWords > eWords;
      }
      return c.length > e.length;
    },

    recordKnownFullName(senderKey: string | null, name: string | null): void {
      if (!senderKey || !name) {
        return;
      }
      const existing = knownFullNames.get(senderKey) ?? null;
      if (ops.isMoreCompleteName(name, existing)) {
        knownFullNames.set(senderKey, name.trim());
        while (knownFullNames.size > MAX_KNOWN_NAMES) {
          const oldest = knownFullNames.keys().next().value;
          if (oldest === undefined) break;
          knownFullNames.delete(oldest);
        }
      }
    },

    extractAvatarFullName(row: Element, senderLinkEl: Element | null): string | null {
      const imgs = Array.from(row.querySelectorAll('img'));
      for (const img of imgs) {
        if (
          img.closest(
            '[data-seen-avatar], [data-reactions], [data-message-bubble], a[href*="/photo"], [aria-label*="Mở ảnh" i], [aria-label*="Open photo" i], [aria-label*="Phát video" i], [aria-label*="Play video" i], [dir="auto"]'
          ) !== null
        ) {
          continue;
        }
        if (ops.findStickerLabel(img, row) !== null || ops.isInlineEmojiImg(img, row)) {
          continue;
        }
        const btn = img.closest('button, [role="button"]');
        if (
          btn &&
          (btn.tagName.toUpperCase() === 'BUTTON' ||
            REACTION_ACTION_RE.test(btn.getAttribute('aria-label') ?? ''))
        ) {
          continue;
        }

        const alt = img.getAttribute('alt')?.trim() ?? '';
        const parentAria =
          img.getAttribute('aria-label')?.trim() ||
          (img.parentElement && img.parentElement !== row
            ? img.parentElement.getAttribute('aria-label')?.trim() ?? ''
            : '');
        if (
          !alt ||
          alt.length < 2 ||
          alt.length > 100 ||
          SEEN_BY_RE.test(alt) ||
          SEEN_BY_RE.test(parentAria) ||
          SELF_LABEL_EXACT_RE.test(alt) ||
          STICKER_RE.test(alt) ||
          GENERIC_MEDIA_ALT_RE.test(alt) ||
          PURE_TIME_RE.test(alt) ||
          PURE_SIZE_RE.test(alt) ||
          UNSEND_NOTICE_RE.test(alt)
        ) {
          continue;
        }

        const w = Number(img.getAttribute('width') || 0);
        const h = Number(img.getAttribute('height') || 0);
        const rect =
          typeof img.getBoundingClientRect === 'function'
            ? img.getBoundingClientRect()
            : { width: 0, height: 0 };
        const isExplicitAvatar =
          img.closest('[data-avatar]') !== null ||
          Boolean(senderLinkEl && senderLinkEl.contains(img)) ||
          (w >= 20 && w <= 48 && h >= 20 && h <= 48) ||
          (rect.width >= 20 && rect.width <= 48 && rect.height >= 20 && rect.height <= 48);

        if (isExplicitAvatar) {
          return alt;
        }
      }
      return null;
    },

    resolveSender(
      row: Element,
      lastContext: SenderContext
    ): { context: SenderContext; senderLinkEl: Element | null } {
      let explicitSelf =
        row.getAttribute('data-self') === 'true' ||
        row.getAttribute('data-outgoing') === 'true' ||
        row.querySelector('[data-self="true"], [data-outgoing="true"]') !== null;
      let selfDefaultName = 'You';

      const rowAria = row.getAttribute('aria-label')?.trim() ?? '';
      if (SELF_LABEL_PREFIX_RE.test(rowAria)) {
        explicitSelf = true;
        if (VIETNAMESE_SELF_RE.test(rowAria)) {
          selfDefaultName = 'Bạn';
        }
      }

      const allElements = Array.from(row.querySelectorAll('*'));
      for (const el of allElements) {
        if (el.closest('[dir="auto"]') && !ops.isHeadingOrSenderMeta(el)) {
          continue;
        }
        const elAria = el.getAttribute('aria-label')?.trim() ?? '';
        if (SELF_LABEL_PREFIX_RE.test(elAria)) {
          explicitSelf = true;
          if (VIETNAMESE_SELF_RE.test(elAria)) {
            selfDefaultName = 'Bạn';
          }
        }
        if (el.children.length === 0) {
          const leafText = el.textContent?.trim() ?? '';
          if (SELF_LABEL_EXACT_RE.test(leafText)) {
            explicitSelf = true;
            if (VIETNAMESE_SELF_RE.test(leafText)) {
              selfDefaultName = 'Bạn';
            }
          }
        }
      }

      let explicitSenderKey: string | null =
        row.getAttribute('data-sender-key')?.trim() ||
        row.querySelector('[data-sender-key]')?.getAttribute('data-sender-key')?.trim() ||
        null;
      let senderLinkEl: Element | null = null;

      const anchors = Array.from(row.querySelectorAll('a[href]'));
      for (const a of anchors) {
        if (a.hasAttribute('download')) {
          continue;
        }
        if (a.closest('[dir="auto"]') && !ops.isHeadingOrSenderMeta(a)) {
          continue;
        }
        const rawHref = a.getAttribute('href') ?? '';
        const normalized = ops.normalizeProfileHref(rawHref);
        if (!normalized) {
          continue;
        }
        if (SIZE_EXTRACT_RE.test(a.textContent ?? '')) {
          continue;
        }
        if (
          /facebook\.com\/|messenger\.com\/|\/messages\/|\/profile\.php|^\/[a-z0-9._-]+$/i.test(normalized) ||
          a.hasAttribute('data-sender-key')
        ) {
          senderLinkEl = a;
          if (!explicitSenderKey) {
            explicitSenderKey = normalized;
          }
          break;
        }
      }

      if (!explicitSenderKey) {
        explicitSenderKey = ops.extractFiberSenderKey(row);
      }

      const dataSenderName: string | null =
        row.getAttribute('data-sender-name')?.trim() ||
        row.querySelector('[data-sender-name]')?.getAttribute('data-sender-name')?.trim() ||
        null;

      const avatarFullName = ops.extractAvatarFullName(row, senderLinkEl);

      let headerName: string | null = null;
      const headers = Array.from(
        row.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"], header, [data-sender], .sender-name')
      );
      for (const h of headers) {
        const text = h.textContent?.trim() ?? '';
        if (
          !text ||
          SELF_LABEL_EXACT_RE.test(text) ||
          EDITED_BADGE_EXACT_RE.test(text) ||
          PURE_TIME_RE.test(text) ||
          UNSEND_NOTICE_RE.test(text)
        ) {
          continue;
        }
        headerName = text;
        break;
      }

      let linkName: string | null = null;
      if (senderLinkEl) {
        const fromLink =
          senderLinkEl.getAttribute('aria-label')?.trim() ||
          senderLinkEl.textContent?.trim() ||
          senderLinkEl.querySelector('img[alt]')?.getAttribute('alt')?.trim() ||
          '';
        if (fromLink && !SELF_LABEL_EXACT_RE.test(fromLink)) {
          linkName = fromLink;
        }
      }

      let ariaName: string | null = null;
      if (rowAria) {
        const ariaMatch = ARIA_SENDER_RE.exec(rowAria);
        const ariaWho = ariaMatch?.[1]?.trim() ?? '';
        if (ariaWho) {
          if (/^(?:bạn|you)$/i.test(ariaWho)) {
            explicitSelf = true;
            selfDefaultName = /^bạn$/i.test(ariaWho) ? 'Bạn' : 'You';
          } else {
            ariaName = ariaWho;
          }
        }
      }

      if (avatarFullName && explicitSenderKey && !explicitSelf) {
        ops.recordKnownFullName(explicitSenderKey, avatarFullName);
      }

      const knownByKey = explicitSenderKey ? knownFullNames.get(explicitSenderKey) ?? null : null;
      const fallbackName = headerName || linkName || ariaName;

      let explicitSenderName: string | null = dataSenderName;
      if (!explicitSenderName) {
        if (avatarFullName) {
          explicitSenderName = avatarFullName;
        } else if (knownByKey && (!fallbackName || ops.isMoreCompleteName(knownByKey, fallbackName))) {
          explicitSenderName = knownByKey;
        } else {
          explicitSenderName = fallbackName;
        }
      }

      if (explicitSelf) {
        return {
          context: {
            senderName: explicitSenderName || selfDefaultName,
            senderKey: explicitSenderKey,
            isSelf: true
          },
          senderLinkEl
        };
      }

      if (explicitSenderName !== null || explicitSenderKey !== null) {
        const sameSenderAsLast =
          explicitSenderName === null &&
          explicitSenderKey !== null &&
          lastContext.senderKey !== null &&
          explicitSenderKey === lastContext.senderKey;
        const canInheritLastName =
          explicitSenderName === null &&
          (lastContext.senderKey === null || explicitSenderKey === lastContext.senderKey);
        const finalName =
          explicitSenderName ||
          (canInheritLastName ? lastContext.senderName : '') ||
          'Unknown';
        if (explicitSenderKey && finalName !== 'Unknown') {
          ops.recordKnownFullName(explicitSenderKey, finalName);
        }
        return {
          context: {
            senderName: finalName,
            senderKey: explicitSenderKey,
            isSelf: sameSenderAsLast ? lastContext.isSelf : false
          },
          senderLinkEl
        };
      }

      return {
        context: {
          senderName: lastContext.senderName,
          senderKey: lastContext.senderKey,
          isSelf: lastContext.isSelf
        },
        senderLinkEl: null
      };
    },

    extractFileCards(
      row: Element,
      senderLinkEl: Element | null
    ): { cards: Element[]; candidates: DomMediaCandidate[] } {
      const cardSet = new Set<Element>();

      // 1. Explicit [download] links and explicit file markers
      const explicitEls = Array.from(
        row.querySelectorAll('a[download], [data-file], [data-attachment], [data-media-type="file"]')
      );
      for (const el of explicitEls) {
        if (senderLinkEl && (el === senderLinkEl || senderLinkEl.contains(el))) {
          continue;
        }
        cardSet.add(el);
      }

      // 2. Attachment links / clickable cards containing a standalone byte-size leaf element
      const allEls = Array.from(row.querySelectorAll('*'));
      for (const el of allEls) {
        if (el.children.length > 0) {
          continue;
        }
        const leafText = el.textContent?.trim() ?? '';
        if (!PURE_SIZE_RE.test(leafText)) {
          continue;
        }
        // Walk up to find an explicit attachment link or card container inside row
        let container: Element | null = el.parentElement;
        let chosen: Element | null = null;
        while (container && container !== row && row.contains(container)) {
          if (
            container.getAttribute('role') === 'gridcell' ||
            container.hasAttribute('data-message-bubble')
          ) {
            break;
          }
          const tag = container.tagName.toUpperCase();
          const role = container.getAttribute('role') ?? '';
          if (
            tag === 'A' ||
            role === 'button' ||
            role === 'link' ||
            container.hasAttribute('download') ||
            container.hasAttribute('data-file') ||
            container.hasAttribute('data-attachment') ||
            /\b(?:file|attachment)\b/i.test(typeof container.className === 'string' ? container.className : '')
          ) {
            chosen = container;
            break;
          }
          container = container.parentElement;
        }
        if (chosen && (!senderLinkEl || (!senderLinkEl.contains(chosen) && chosen !== senderLinkEl))) {
          cardSet.add(chosen);
        }
      }

      // Deduplicate nested card elements (keep outermost card container)
      const rawCards = Array.from(cardSet);
      const unfilteredCards = rawCards.filter((c) => !rawCards.some((other) => other !== c && other.contains(c)));

      const validCards: Element[] = [];
      const candidates: DomMediaCandidate[] = [];
      for (const card of unfilteredCards) {
        const anchor = card.tagName.toUpperCase() === 'A' ? card : card.querySelector('a[href]');
        const src =
          anchor?.getAttribute('href')?.trim() ||
          card.getAttribute('data-src')?.trim() ||
          card.getAttribute('src')?.trim() ||
          null;

        const isExplicitDownload =
          card.hasAttribute('download') ||
          Boolean(anchor?.hasAttribute('download')) ||
          card.hasAttribute('data-file') ||
          card.hasAttribute('data-attachment') ||
          card.getAttribute('data-media-type') === 'file';

        if (!ops.isSafeAttachmentHref(src)) {
          continue;
        }

        let displayedSizeText: string | null = null;
        const leafStrings: string[] = [];
        const descendants = Array.from(card.querySelectorAll('*'));
        for (const d of descendants) {
          if (d.children.length === 0) {
            const t = d.textContent?.trim() ?? '';
            if (t) {
              if (!displayedSizeText && PURE_SIZE_RE.test(t)) {
                displayedSizeText = t;
              } else if (!PURE_SIZE_RE.test(t) && !DOWNLOAD_WORD_RE.test(t)) {
                leafStrings.push(t);
              }
            }
          }
        }

        if (!displayedSizeText) {
          const fullCardText = `${card.textContent ?? ''} ${card.getAttribute('aria-label') ?? ''}`;
          const m = SIZE_EXTRACT_RE.exec(fullCardText);
          if (m) {
            displayedSizeText = m[1].trim();
          }
        }

        const downloadAttr =
          (card.tagName.toUpperCase() === 'A' ? card.getAttribute('download') : anchor?.getAttribute('download'))?.trim() ||
          '';

        let altOrName = downloadAttr;
        if (!altOrName && leafStrings.length > 0) {
          altOrName = leafStrings.find((s) => /\.[a-z0-9]{1,8}$/i.test(s)) ?? leafStrings[0];
        }
        if (!altOrName) {
          let cleaned = (card.textContent ?? '').trim();
          if (displayedSizeText) {
            cleaned = cleaned.replace(displayedSizeText, '');
          }
          cleaned = cleaned.replace(/[()[\]·•]+/g, ' ').trim();
          if (cleaned && !DOWNLOAD_WORD_RE.test(cleaned)) {
            altOrName = cleaned;
          }
        }
        if (!altOrName && src) {
          const cleanPath = src.split('?')[0].split('#')[0];
          const lastSeg = cleanPath.split('/').pop()?.trim() ?? '';
          if (lastSeg) {
            altOrName = lastSeg;
          }
        }

        if (!isExplicitDownload && leafStrings.length === 0) {
          continue;
        }

        validCards.push(card);
        candidates.push({
          mediaType: 'file',
          src: src || null,
          altOrName: altOrName || 'file',
          displayedSizeText
        });
      }

      return { cards: validCards, candidates };
    },

    isInsideFileCard(el: Element, fileCards: Element[]): boolean {
      return fileCards.some((c) => c === el || c.contains(el));
    },

    extractMedia(
      row: Element,
      senderLinkEl: Element | null,
      senderName: string,
      fileCards: Element[],
      fileCandidates: DomMediaCandidate[]
    ): { media: DomMediaCandidate[]; specialIcon: SpecialIconType | null } {
      const rowAria = row.getAttribute('aria-label')?.trim() ?? '';
      if (ARIA_TOMBSTONE_RE.test(rowAria)) {
        return { media: [], specialIcon: null };
      }

      const media: DomMediaCandidate[] = [];
      let specialIcon: SpecialIconType | null = null;

      // 1. Images & Stickers
      const imgs = Array.from(row.querySelectorAll('img'));
      for (const img of imgs) {
        if (ops.isInsideFileCard(img, fileCards)) {
          continue;
        }
        if (senderLinkEl && senderLinkEl.contains(img)) {
          continue;
        }
        if (img.closest('[data-avatar], [data-seen-avatar], [data-reactions]')) {
          continue;
        }
        if (
          img.closest(
            '[aria-label*="Phát video" i], [aria-label*="Play video" i], [data-media-type="video"]'
          ) !== null
        ) {
          continue;
        }
        const btn = img.closest('button, [role="button"]');
        if (btn && (btn.tagName.toUpperCase() === 'BUTTON' || REACTION_ACTION_RE.test(btn.getAttribute('aria-label') ?? ''))) {
          continue;
        }

        const alt = img.getAttribute('alt')?.trim() ?? '';
        const ariaOnImgOrParent =
          img.getAttribute('aria-label')?.trim() ||
          img.parentElement?.getAttribute('aria-label')?.trim() ||
          '';
        if (SEEN_BY_RE.test(alt) || SEEN_BY_RE.test(ariaOnImgOrParent)) {
          continue;
        }

        // Exclude sender avatars & seen-by thumbnails BEFORE sticker/image classification
        const isExplicitPhotoBubble =
          img.closest(
            '[data-message-bubble], a[href*="/photo"], [aria-label*="Mở ảnh" i], [aria-label*="Open photo" i]'
          ) !== null;
        if (!isExplicitPhotoBubble && !img.hasAttribute('data-sticker')) {
          const w = Number(img.getAttribute('width') || 0);
          const h = Number(img.getAttribute('height') || 0);
          const rect =
            typeof img.getBoundingClientRect === 'function'
              ? img.getBoundingClientRect()
              : { width: 0, height: 0 };
          const isTinyAvatarSize =
            (w > 0 && w <= 44 && h > 0 && h <= 44) ||
            (rect.width > 0 && rect.width <= 44 && rect.height > 0 && rect.height <= 44);
          const normSender = senderName.trim().toLowerCase();
          const normAlt = alt.toLowerCase();
          const matchesSenderAlt =
            Boolean(normAlt) &&
            Boolean(normSender) &&
            normSender !== 'unknown' &&
            (normAlt === normSender ||
              (normSender.length >= 2 && normAlt.split(/\s+/).includes(normSender)));

          if (
            isTinyAvatarSize ||
            matchesSenderAlt ||
            img.closest('[data-visualcompletion="ignore-dynamic"]') !== null
          ) {
            continue;
          }
        }

        const stickerLabel = ops.findStickerLabel(img, row);
        if (stickerLabel !== null) {
          media.push({
            mediaType: 'sticker',
            src: img.getAttribute('src')?.trim() || null,
            altOrName: stickerLabel,
            displayedSizeText: null
          });
          continue;
        }

        if (ops.isInlineEmojiImg(img, row)) {
          continue;
        }

        if (!isExplicitPhotoBubble && STICKER_RE.test(rowAria)) {
          media.push({
            mediaType: 'sticker',
            src: img.getAttribute('src')?.trim() || null,
            altOrName:
              alt ||
              ARIA_STICKER_TITLE_RE.exec(rowAria)?.[1]?.trim() ||
              img.getAttribute('aria-label')?.trim() ||
              'sticker',
            displayedSizeText: null
          });
          continue;
        }

        media.push({
          mediaType: 'image',
          src: img.getAttribute('src')?.trim() || null,
          altOrName: alt || img.getAttribute('aria-label')?.trim() || 'image',
          displayedSizeText: null
        });
      }

      // Background-image sprite stickers & vector <svg> stickers (e.g. Messenger Like / thumbs up icon)
      const consumedSvgs = new Set<Element>();
      const rowStickerTitle = STICKER_RE.test(rowAria)
        ? ARIA_STICKER_TITLE_RE.exec(rowAria)?.[1]?.trim() || null
        : null;

      const roleImgs = Array.from(row.querySelectorAll('[role="img"]'));
      for (const rImg of roleImgs) {
        if (
          rImg.tagName.toUpperCase() === 'IMG' ||
          rImg.querySelector('img') ||
          ops.isInsideFileCard(rImg, fileCards) ||
          (senderLinkEl && senderLinkEl.contains(rImg)) ||
          rImg.closest('[data-avatar], [data-seen-avatar], [data-reactions]') !== null ||
          ops.isUiChrome(rImg)
        ) {
          continue;
        }
        const rImgAria = rImg.getAttribute('aria-label')?.trim() ?? '';
        if (SEEN_BY_RE.test(rImgAria)) {
          continue;
        }
        const stickerLabel = ops.findStickerLabel(rImg, row);
        const matchedLabel =
          stickerLabel ||
          (LIKE_ICON_RE.test(rImgAria) ? rImgAria : null) ||
          (STICKER_RE.test(rowAria) ? rImgAria || rowStickerTitle || 'sticker' : null);

        if (matchedLabel !== null) {
          if (rImg.tagName.toUpperCase() === 'SVG') {
            consumedSvgs.add(rImg);
          }
          for (const innerSvg of Array.from(rImg.querySelectorAll('svg'))) {
            consumedSvgs.add(innerSvg);
          }
          const styleAttr = rImg.getAttribute('style') ?? '';
          const bgMatch = /url\(["']?([^"')]+)["']?\)/i.exec(styleAttr);
          if (!bgMatch && (LIKE_ICON_RE.test(rImgAria) || LIKE_ICON_RE.test(matchedLabel))) {
            specialIcon = 'like';
          } else {
            media.push({
              mediaType: 'sticker',
              src: bgMatch ? bgMatch[1] : null,
              altOrName: matchedLabel,
              displayedSizeText: null
            });
          }
        }
      }

      const svgs = Array.from(row.querySelectorAll('svg'));
      for (const svg of svgs) {
        if (
          consumedSvgs.has(svg) ||
          ops.isInsideFileCard(svg, fileCards) ||
          (senderLinkEl && senderLinkEl.contains(svg)) ||
          svg.closest('[data-avatar], [data-seen-avatar], [data-reactions]') !== null ||
          ops.isUiChrome(svg)
        ) {
          continue;
        }
        const w = Number(svg.getAttribute('width') || 0);
        const h = Number(svg.getAttribute('height') || 0);
        const rect =
          typeof svg.getBoundingClientRect === 'function'
            ? svg.getBoundingClientRect()
            : { width: 0, height: 0 };
        const isSmallActionSvg =
          svg.getAttribute('aria-hidden') === 'true' ||
          (w > 0 && w <= 24 && h > 0 && h <= 24) ||
          (rect.width > 0 && rect.width <= 24 && rect.height > 0 && rect.height <= 24);

        const parentNotRow =
          svg.parentElement && svg.parentElement !== row ? svg.parentElement : null;
        const svgAria =
          svg.getAttribute('aria-label')?.trim() ||
          svg.querySelector('title')?.textContent?.trim() ||
          parentNotRow?.getAttribute('aria-label')?.trim() ||
          '';
        const stickerLabel = ops.findStickerLabel(svg, row);
        if (
          !isSmallActionSvg &&
          (stickerLabel !== null || LIKE_ICON_RE.test(svgAria) || STICKER_RE.test(rowAria))
        ) {
          const resolvedLabel = stickerLabel || svgAria || rowStickerTitle || 'sticker';
          if (LIKE_ICON_RE.test(svgAria) || LIKE_ICON_RE.test(resolvedLabel)) {
            specialIcon = 'like';
          } else {
            media.push({
              mediaType: 'sticker',
              src: null,
              altOrName: resolvedLabel,
              displayedSizeText: null
            });
          }
        }
      }

      // 2. Videos (mounted <video> or deferred "Phát video" / "Play video" widgets)
      const videos = Array.from(row.querySelectorAll('video'));
      for (const video of videos) {
        if (ops.isInsideFileCard(video, fileCards)) {
          continue;
        }
        const src =
          video.getAttribute('src')?.trim() ||
          video.querySelector('source')?.getAttribute('src')?.trim() ||
          null;
        media.push({
          mediaType: 'video',
          src,
          altOrName: video.getAttribute('aria-label')?.trim() || video.getAttribute('title')?.trim() || 'video',
          displayedSizeText: null
        });
      }

      if (videos.length === 0) {
        const rawDeferredVideos = Array.from(
          row.querySelectorAll('[aria-label], [data-media-type="video"]')
        ).filter((el) => {
          if (el.tagName.toUpperCase() === 'VIDEO' || ops.isInsideFileCard(el, fileCards)) {
            return false;
          }
          if (el.closest('[dir="auto"]')) {
            return false;
          }
          const aria = el.getAttribute('aria-label') ?? '';
          return VIDEO_PLAY_RE.test(aria) || el.getAttribute('data-media-type') === 'video';
        });
        const outerDeferredVideos = rawDeferredVideos.filter(
          (el) => !rawDeferredVideos.some((other) => other !== el && other.contains(el))
        );
        for (const vidEl of outerDeferredVideos) {
          const src =
            vidEl.getAttribute('data-src')?.trim() ||
            vidEl.getAttribute('src')?.trim() ||
            null;
          media.push({
            mediaType: 'video',
            src,
            altOrName: vidEl.getAttribute('aria-label')?.trim() || 'video',
            displayedSizeText: null
          });
        }
      }

      // 3. Audio (<audio> and voice message widgets)
      const consumedAudioEls = new Set<Element>();
      const rawVoiceEls = Array.from(row.querySelectorAll('[aria-label], [data-media-type="audio"]')).filter((el) => {
        if (el.tagName.toUpperCase() === 'AUDIO' || ops.isInsideFileCard(el, fileCards)) {
          return false;
        }
        if (el.closest('[dir="auto"]')) {
          return false;
        }
        const aria = el.getAttribute('aria-label') ?? '';
        return VOICE_RE.test(aria) || el.getAttribute('data-media-type') === 'audio';
      });
      const outerVoiceEls = rawVoiceEls.filter(
        (el) => !rawVoiceEls.some((other) => other !== el && other.contains(el))
      );

      for (const voiceEl of outerVoiceEls) {
        const innerAudio = voiceEl.querySelector('audio');
        if (innerAudio) {
          consumedAudioEls.add(innerAudio);
        }
        const src =
          innerAudio?.getAttribute('src')?.trim() ||
          innerAudio?.querySelector('source')?.getAttribute('src')?.trim() ||
          voiceEl.getAttribute('data-src')?.trim() ||
          voiceEl.getAttribute('src')?.trim() ||
          voiceEl.getAttribute('href')?.trim() ||
          null;
        media.push({
          mediaType: 'audio',
          src,
          altOrName: voiceEl.getAttribute('aria-label')?.trim() || 'voice-message',
          displayedSizeText: null
        });
      }

      const audioEls = Array.from(row.querySelectorAll('audio'));
      for (const audio of audioEls) {
        if (consumedAudioEls.has(audio) || ops.isInsideFileCard(audio, fileCards)) {
          continue;
        }
        const src =
          audio.getAttribute('src')?.trim() ||
          audio.querySelector('source')?.getAttribute('src')?.trim() ||
          null;
        media.push({
          mediaType: 'audio',
          src,
          altOrName: audio.getAttribute('aria-label')?.trim() || audio.getAttribute('title')?.trim() || 'audio',
          displayedSizeText: null
        });
      }

      // 4. File attachments
      for (const fc of fileCandidates) {
        media.push(fc);
      }

      return { media, specialIcon };
    },

    extractNodeText(node: Node, row: Element): string {
      if (node.nodeType === 3) {
        return node.nodeValue ?? '';
      }
      if (!ops.isElement(node)) {
        return '';
      }
      const tag = node.tagName.toUpperCase();
      if (tag === 'BR') {
        return '\n';
      }
      if (tag === 'IMG') {
        if (ops.isInlineEmojiImg(node, row)) {
          return node.getAttribute('alt') ?? '';
        }
        return '';
      }
      if (ops.isUiChrome(node)) {
        return '';
      }
      const trimmedChild = node.textContent?.trim() ?? '';
      if (EDITED_BADGE_EXACT_RE.test(trimmedChild)) {
        return '';
      }

      let acc = '';
      const children = node.childNodes;
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        let chunk = ops.extractNodeText(child, row);
        if (
          i > 0 &&
          ops.isElement(children[i - 1]) &&
          (children[i - 1] as Element).tagName.toUpperCase() === 'BR' &&
          child.nodeType === 3
        ) {
          chunk = chunk.replace(/^\r?\n[ \t]*/, '');
        }
        const isBlock =
          ops.isElement(child) && /^(?:DIV|P|LI|BLOCKQUOTE)$/.test(child.tagName.toUpperCase());
        if (isBlock && acc.length > 0 && !acc.endsWith('\n') && chunk.length > 0) {
          acc += '\n';
        }
        acc += chunk;
      }
      return acc;
    },

    extractUserBubbles(
      row: Element,
      fileCards: Element[],
      tracked?: TrackedRow
    ): { bubbleCount: number; textContent: string; bubbleEls: Element[] } {
      const rawDirs = Array.from(row.querySelectorAll('[dir="auto"]')).filter((el) => {
        if (ops.isHeadingOrSenderMeta(el) || ops.isUiChrome(el)) {
          return false;
        }
        if (fileCards.some((c) => c === el || c.contains(el))) {
          return false;
        }
        const raw = el.textContent?.trim() ?? '';
        if (EDITED_BADGE_EXACT_RE.test(raw) || SELF_LABEL_EXACT_RE.test(raw)) {
          return false;
        }
        if (ops.isTombstoneElement(el, row, tracked)) {
          return false;
        }
        return true;
      });

      // Keep top-level [dir="auto"] elements so nested spans are not extracted twice
      const topBubbles = rawDirs.filter(
        (el) => !rawDirs.some((other) => other !== el && other.contains(el))
      );

      const parts: string[] = [];
      for (const bubble of topBubbles) {
        const text = ops.extractNodeText(bubble, row).trim();
        if (text.length > 0) {
          parts.push(text);
        }
      }

      if (topBubbles.length === 0 && !ARIA_TOMBSTONE_RE.test(row.getAttribute('aria-label')?.trim() ?? '')) {
        const standaloneEmojis = Array.from(row.querySelectorAll('img')).filter((img) => {
          if (
            ops.isHeadingOrSenderMeta(img) ||
            ops.isUiChrome(img) ||
            ops.isInsideFileCard(img, fileCards) ||
            img.closest('[data-reactions], [data-avatar], [data-seen-avatar]') !== null
          ) {
            return false;
          }
          return ops.isInlineEmojiImg(img, row);
        });
        const emojiChars = standaloneEmojis
          .map((img) => img.getAttribute('alt')?.trim() ?? '')
          .filter(Boolean);
        if (emojiChars.length > 0) {
          return {
            bubbleCount: standaloneEmojis.length,
            textContent: emojiChars.join(''),
            bubbleEls: standaloneEmojis
          };
        }
      }

      return {
        bubbleCount: topBubbles.length,
        textContent: parts.join('\n'),
        bubbleEls: topBubbles
      };
    },

    pruneTrackedRows(): void {
      if (trackedRows.size <= maxTrackedRows) {
        return;
      }
      // 1. Evict detached DOM rows first (virtualized out by Messenger)
      for (const [id, entry] of trackedRows.entries()) {
        if (trackedRows.size <= maxTrackedRows) {
          break;
        }
        if (!mainRoot.contains(entry.rowEl)) {
          trackedRows.delete(id);
        }
      }
      // 2. If still over cap, evict oldest entries
      for (const id of trackedRows.keys()) {
        if (trackedRows.size <= maxTrackedRows) {
          break;
        }
        trackedRows.delete(id);
      }
    },

    isNoiseOnlyMutationBatch(records: MutationRecord[]): boolean {
      if (!records || records.length === 0) {
        return false;
      }
      for (const rec of records) {
        const targetEl = ops.isElement(rec.target)
          ? rec.target
          : rec.target?.parentElement ?? null;
        if (!targetEl) {
          return false;
        }
        if (targetEl.closest('[role="textbox"], form') === null) {
          return false;
        }
      }
      return true;
    },

    scheduleScan(records: MutationRecord[]): void {
      if (disconnected || ops.isNoiseOnlyMutationBatch(records)) {
        return;
      }
      if (throttleMs <= 0) {
        ops.scanRows();
        return;
      }
      const now = Date.now();
      const elapsed = now - lastScanAt;
      if (elapsed >= throttleMs) {
        if (pendingScanTimer !== null) {
          clearTimeout(pendingScanTimer);
          pendingScanTimer = null;
        }
        lastScanAt = now;
        ops.scanRows();
        return;
      }
      if (pendingScanTimer === null) {
        pendingScanTimer = setTimeout(() => {
          pendingScanTimer = null;
          if (!disconnected) {
            lastScanAt = Date.now();
            ops.scanRows();
          }
        }, Math.max(1, throttleMs - elapsed));
      }
    },

    scanRows(): void {
      if (disconnected) {
        return;
      }

      const allRowCandidates = Array.from(mainRoot.querySelectorAll(ROW_SELECTOR));
      const rows = allRowCandidates.filter((r) => r.querySelector(ROW_SELECTOR) === null);

      // Pre-seed full Facebook display names from sender avatars across ALL rows (including tombstones & bottom-of-cluster bubbles)
      for (const seedRow of rows) {
        if (seededAvatarRows.has(seedRow)) {
          continue;
        }
        const seedKey =
          seedRow.getAttribute('data-sender-key')?.trim() ||
          seedRow.querySelector('[data-sender-key]')?.getAttribute('data-sender-key')?.trim() ||
          ops.extractFiberSenderKey(seedRow);
        if (!seedKey) {
          continue;
        }
        const avatarName = ops.extractAvatarFullName(seedRow, null);
        if (avatarName) {
          ops.recordKnownFullName(seedKey, avatarName);
          seededAvatarRows.add(seedRow);
        }
      }

      let lastContext: SenderContext = {
        senderName: 'Unknown',
        senderKey: null,
        isSelf: false
      };

      for (const row of rows) {
        const existingId =
          row.getAttribute('data-message-id')?.trim() ||
          row.getAttribute('data-au-id')?.trim() ||
          null;
        const tracked = existingId ? trackedRows.get(existingId) : undefined;

        if (tracked && tracked.status === 'unsent') {
          tracked.rowEl = row;
          lastContext = tracked.senderContext;
          continue;
        }

        const { context: resolvedSender, senderLinkEl } = ops.resolveSender(
          row,
          tracked ? tracked.senderContext : lastContext
        );

        const { cards: fileCards, candidates: fileCandidates } = ops.extractFileCards(row, senderLinkEl);
        const { media, specialIcon } = ops.extractMedia(
          row,
          senderLinkEl,
          resolvedSender.senderName,
          fileCards,
          fileCandidates
        );
        const { bubbleCount, textContent, bubbleEls } = ops.extractUserBubbles(row, fileCards, tracked);

        const stickerCandidate = media.find((m) => m.mediaType === 'sticker' && Boolean(m.src));
        const fiberMeta =
          specialIcon !== 'like' && stickerCandidate
            ? ops.extractFiberMessageMeta(row)
            : { senderKey: null, stickerId: null };
        const nativeStickerId = specialIcon !== 'like' ? fiberMeta.stickerId : null;
        const nativeStickerUri = nativeStickerId && stickerCandidate?.src ? stickerCandidate.src : null;

        const hasActiveUserContent = bubbleCount > 0 || media.length > 0 || specialIcon !== null;

        if (tracked && tracked.status === 'active') {
          tracked.rowEl = row;
          if (ops.isMoreCompleteName(resolvedSender.senderName, tracked.senderContext.senderName)) {
            tracked.senderContext = {
              ...tracked.senderContext,
              senderName: resolvedSender.senderName
            };
          }
          lastContext = tracked.senderContext;
          if (row.getAttribute('data-au-id') !== tracked.localMsgId) {
            row.setAttribute('data-au-id', tracked.localMsgId);
          }

          if (!hasActiveUserContent) {
            const fullRowText = `${row.getAttribute('aria-label') ?? ''} ${row.textContent ?? ''}`.trim();
            if (UNSEND_NOTICE_RE.test(fullRowText) || ARIA_TOMBSTONE_RE.test(row.getAttribute('aria-label') ?? '')) {
              tracked.status = 'unsent';
              tracked.userBubbleList = [];
              callbacks.onMessageUnsent({
                localMsgId: tracked.localMsgId,
                isSystemSelfUnsend: SELF_UNSEND_RE.test(fullRowText)
              });
            }
            continue;
          }

          if (bubbleEls.length > 0) {
            tracked.userBubbleList = bubbleEls;
          }
          if (textContent !== tracked.textContent) {
            tracked.textContent = textContent;
            callbacks.onMessageEdited({
              localMsgId: tracked.localMsgId,
              newTextContent: textContent
            });
          }
          if (
            (tracked.mediaCount === 0 && media.length > 0) ||
            (tracked.specialIcon === null && specialIcon !== null)
          ) {
            tracked.mediaCount = Math.max(tracked.mediaCount, media.length);
            tracked.specialIcon = tracked.specialIcon ?? specialIcon;
            callbacks.onMessageMediaAdded?.({
              localMsgId: tracked.localMsgId,
              senderName: tracked.senderContext.senderName,
              senderKey: tracked.senderContext.senderKey,
              isSelf: tracked.senderContext.isSelf,
              specialIcon: tracked.specialIcon,
              ...(nativeStickerId && nativeStickerUri
                ? { stickerId: nativeStickerId, stickerUri: nativeStickerUri }
                : {}),
              media
            });
          }
          continue;
        }

        // Not yet tracked: ignore empty rows, date dividers, or historical tombstones
        if (!hasActiveUserContent) {
          continue;
        }

        const localMsgId = existingId || `${instancePrefix}-${++seq}`;
        if (row.getAttribute('data-au-id') !== localMsgId) {
          row.setAttribute('data-au-id', localMsgId);
        }

        lastContext = resolvedSender;
        trackedRows.set(localMsgId, {
          localMsgId,
          status: 'active',
          textContent,
          mediaCount: media.length,
          specialIcon,
          senderContext: resolvedSender,
          userBubbleList: bubbleEls,
          rowEl: row
        });

        callbacks.onNewMessage({
          localMsgId,
          senderName: resolvedSender.senderName,
          senderKey: resolvedSender.senderKey,
          isSelf: resolvedSender.isSelf,
          textContent,
          specialIcon,
          ...(nativeStickerId && nativeStickerUri
            ? { stickerId: nativeStickerId, stickerUri: nativeStickerUri }
            : {}),
          media
        });
      }

      ops.pruneTrackedRows();
    }
  };

  const observer = new ObserverCtor((records) => {
    ops.scheduleScan(records);
  });

  observer.observe(mainRoot, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: [
      'src',
      'href',
      'aria-label',
      'aria-roledescription',
      'alt',
      'data-message-id',
      'data-self',
      'data-unsent',
      'data-tombstone',
      'style',
      'class'
    ]
  });

  return {
    scanExisting(): void {
      ops.scanRows();
    },
    disconnect(): void {
      disconnected = true;
      if (pendingScanTimer !== null) {
        clearTimeout(pendingScanTimer);
        pendingScanTimer = null;
      }
      observer.disconnect();
    },
    getTrackedCount(): number {
      return trackedRows.size;
    }
  };
}
