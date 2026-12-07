export interface FcaCookieEntry {
  key: string;
  value: string;
  domain: string;
  path: string;
  hostOnly?: boolean;
  creation?: string;
  lastAccessed?: string;
}

export type MqttAttachmentKind =
  | 'photo'
  | 'animated_image'
  | 'sticker'
  | 'video'
  | 'audio'
  | 'file';

export interface MqttIncomingAttachment {
  type: MqttAttachmentKind;
  id: string | null;
  url: string | null;
  filename: string | null;
  fileSize: number | null;
}

export type MqttIncomingEvent =
  | {
      type: 'message';
      threadId: string;
      messageId: string;
      senderId: string;
      body: string;
      attachments: MqttIncomingAttachment[];
      timestampMs: number;
    }
  | {
      type: 'message_unsend';
      threadId: string;
      messageId: string;
      senderId: string;
      deletionTimestampMs: number;
    };

export interface MqttThreadSummary {
  threadId: string;
  name: string;
  isGroup: boolean;
  avatarUrl: string | null;
}

export interface MessengerApiClient {
  getCurrentUserId(): string;
  getUserInfo(ids: string[]): Promise<Record<string, { name: string }>>;
  getThreadList(limit?: number): Promise<MqttThreadSummary[]>;
  sendMessage(
    threadId: string,
    payload: { body?: string; sticker?: string; attachmentPaths?: string[] }
  ): Promise<{ messageId?: string }>;
  getAppState(): FcaCookieEntry[];
  listen(
    onEvent: (event: MqttIncomingEvent) => void,
    onError: (err: Error) => void
  ): () => void;
  disconnect(): Promise<void>;
}

export interface MessengerTransport {
  connect(appState: FcaCookieEntry[]): Promise<MessengerApiClient>;
}

const FATAL_AUTH_ERROR_RE =
  /not logged in|checkpoint|account locked|facebook blocked the login|wrong password \/ email|no cookie or credentials found|1357001|1357004|session expired|invalid appstate|error retrieving userid|blocked by facebook|logging in from an unknown location|please log in|you must log in/i;
const WS3_GET_SEQ_ID_WRAPPER_RE = /failed to get sequence id[\s\S]*invalid appstate/i;
const FATAL_AUTH_ERROR_CODES = new Set([1357001, 1357004]);
const NUMERIC_UID_RE = /^[1-9]\d*$/;
const BASE64_FORMAT_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;
const GENERIC_FACEBOOK_NAME_RE = /^(?:facebook|facebook user|messenger|unknown)$/i;

export function isGenericFacebookName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') {
    return true;
  }
  const trimmed = name.trim();
  return trimmed.length === 0 || GENERIC_FACEBOOK_NAME_RE.test(trimmed);
}

function toIsoStringIfPresent(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    return raw;
  }
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return raw.toISOString();
  }
  return undefined;
}

export function normalizeFcaCookieEntry(raw: unknown): FcaCookieEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const key =
    (typeof record.key === 'string' && record.key.trim()) ||
    (typeof record.name === 'string' && record.name.trim()) ||
    '';
  if (!key) {
    return null;
  }

  const value = record.value !== undefined && record.value !== null ? String(record.value) : '';
  const domain =
    typeof record.domain === 'string' && record.domain.trim()
      ? record.domain.trim()
      : '.facebook.com';
  const cookiePath =
    typeof record.path === 'string' && record.path.trim() ? record.path.trim() : '/';

  const entry: FcaCookieEntry = {
    key,
    value,
    domain,
    path: cookiePath
  };

  if (typeof record.hostOnly === 'boolean') {
    entry.hostOnly = record.hostOnly;
  }
  const creation = toIsoStringIfPresent(record.creation);
  if (creation !== undefined) {
    entry.creation = creation;
  }
  const lastAccessed = toIsoStringIfPresent(record.lastAccessed);
  if (lastAccessed !== undefined) {
    entry.lastAccessed = lastAccessed;
  }

  return entry;
}

function parseRawCookieJson(trimmed: string): unknown {
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new Error('AppState cookie JSON không hợp lệ. Vui lòng kiểm tra lại dữ liệu đã dán.');
    }
  }

  const compact = trimmed.replace(/\s+/g, '');
  if (!BASE64_FORMAT_RE.test(compact)) {
    throw new Error('AppState cookie không đúng định dạng JSON hoặc Base64 hợp lệ.');
  }

  const normalizedB64 = compact.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const decoded = Buffer.from(normalizedB64, 'base64').toString('utf8').trim();
    if (!decoded.startsWith('[') && !decoded.startsWith('{')) {
      throw new Error('Decoded payload is not JSON');
    }
    return JSON.parse(decoded);
  } catch {
    throw new Error('AppState cookie không đúng định dạng JSON hoặc Base64 hợp lệ.');
  }
}

export function normalizeAppStateInput(rawInput: string): {
  cookies: FcaCookieEntry[];
  cUserId: string;
} {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    throw new Error('AppState cookie không được để trống.');
  }

  const parsed = parseRawCookieJson(rawInput.trim());

  let rawEntries: unknown[];
  if (Array.isArray(parsed)) {
    rawEntries = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.cookies)) {
      rawEntries = obj.cookies;
    } else if (Array.isArray(obj.appState)) {
      rawEntries = obj.appState;
    } else {
      throw new Error(
        'AppState cookie phải là mảng JSON hoặc object có chứa trường cookies / appState.'
      );
    }
  } else {
    throw new Error(
      'AppState cookie phải là mảng JSON hoặc object có chứa trường cookies / appState.'
    );
  }

  const cookies = rawEntries
    .map(normalizeFcaCookieEntry)
    .filter((item): item is FcaCookieEntry => item !== null);

  if (cookies.length === 0) {
    throw new Error('AppState không chứa cookie hợp lệ nào.');
  }

  const cUserCookie =
    cookies.find((c) => c.key === 'c_user' && NUMERIC_UID_RE.test(c.value.trim())) ??
    cookies.find((c) => c.key === 'c_user');
  if (!cUserCookie) {
    throw new Error('AppState thiếu cookie c_user (UID tài khoản Facebook).');
  }

  const cUserId = cUserCookie.value.trim();
  if (!NUMERIC_UID_RE.test(cUserId)) {
    throw new Error('Giá trị cookie c_user không hợp lệ (cần UID Facebook dạng số khác 0).');
  }

  const xsCookie = cookies.find((c) => c.key === 'xs' && c.value.trim().length > 0);
  if (!xsCookie) {
    throw new Error('AppState thiếu cookie xs hợp lệ của Facebook.');
  }

  return { cookies, cUserId };
}

function inspectErrorForFatalAuth(
  err: unknown,
  visited: Set<object>,
  depth: number
): boolean {
  if (err == null || depth > 5) {
    return false;
  }
  if (typeof err === 'string') {
    return FATAL_AUTH_ERROR_RE.test(err);
  }
  if (typeof err === 'number') {
    return FATAL_AUTH_ERROR_CODES.has(err);
  }
  if (typeof err !== 'object') {
    return false;
  }
  if (visited.has(err)) {
    return false;
  }
  visited.add(err);

  const obj = err as Record<string, unknown>;
  for (const codeKey of ['error', 'code', 'errorCode', 'subcode'] as const) {
    const val = obj[codeKey];
    if (typeof val === 'number' && FATAL_AUTH_ERROR_CODES.has(val)) {
      return true;
    }
  }

  // ws3-fca's getSeqID() wraps any transient HTTP/network error in a generic "invalid appstate" message
  // with descriptiveError.originalError = err; inspect originalError first instead of trusting wrapper text alone.
  const isWs3GetSeqIdWrapper =
    typeof obj.message === 'string' &&
    WS3_GET_SEQ_ID_WRAPPER_RE.test(obj.message) &&
    obj.originalError != null;

  if (isWs3GetSeqIdWrapper && inspectErrorForFatalAuth(obj.originalError, visited, depth + 1)) {
    return true;
  }

  for (const strKey of [
    'message',
    'error',
    'errorSummary',
    'errorDescription',
    'detail'
  ] as const) {
    if (strKey === 'message' && isWs3GetSeqIdWrapper) {
      continue;
    }
    const val = obj[strKey];
    if (typeof val === 'string' && FATAL_AUTH_ERROR_RE.test(val)) {
      return true;
    }
  }

  for (const nestedKey of ['originalError', 'detail', 'cause', 'error'] as const) {
    if (isWs3GetSeqIdWrapper && nestedKey === 'originalError') {
      continue;
    }
    const nested = obj[nestedKey];
    if (nested != null && inspectErrorForFatalAuth(nested, visited, depth + 1)) {
      return true;
    }
  }

  return false;
}

export function isFatalFacebookAuthError(err: unknown): boolean {
  return inspectErrorForFatalAuth(err, new Set<object>(), 0);
}

function formatErrorDetailRecursive(
  err: unknown,
  visited: Set<object>,
  depth: number
): string {
  if (err == null) {
    return 'Lỗi không xác định';
  }
  if (typeof err === 'string') {
    const trimmed = err.trim();
    return trimmed && trimmed !== '[object Object]' ? trimmed : 'Lỗi không xác định';
  }
  if (typeof err === 'number' || typeof err === 'boolean') {
    return String(err);
  }
  if (typeof err !== 'object') {
    return String(err);
  }
  if (visited.has(err) || depth > 4) {
    return '';
  }
  visited.add(err);

  const obj = err as Record<string, unknown>;
  const parts: string[] = [];

  const msgCandidate =
    err instanceof Error && typeof err.message === 'string' ? err.message.trim() : '';
  const hasUsefulErrorMsg = Boolean(msgCandidate && msgCandidate !== '[object Object]');
  if (hasUsefulErrorMsg) {
    parts.push(msgCandidate);
  }

  for (const key of ['errorDescription', 'errorSummary', 'message', 'detail', 'error', 'type'] as const) {
    const val = obj[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed && trimmed !== '[object Object]' && !parts.includes(trimmed)) {
        parts.push(trimmed);
      }
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      const tag = `mã ${val}`;
      if (!parts.some((p) => p.includes(String(val)))) {
        parts.push(tag);
      }
    }
  }

  for (const codeKey of ['code', 'statusCode', 'subcode'] as const) {
    const val = obj[codeKey];
    if ((typeof val === 'string' && val.trim()) || (typeof val === 'number' && Number.isFinite(val))) {
      const str = String(val).trim();
      if (!parts.some((p) => p.includes(str))) {
        parts.push(`${codeKey}: ${str}`);
      }
    }
  }

  for (const nestedKey of ['originalError', 'cause', 'detail', 'error'] as const) {
    const nested = obj[nestedKey];
    if (nested && typeof nested === 'object') {
      const nestedText = formatErrorDetailRecursive(nested, visited, depth + 1).trim();
      if (nestedText && !parts.some((p) => p.includes(nestedText))) {
        parts.push(`Chi tiết: ${nestedText}`);
      }
    }
  }

  if (parts.length > 0) {
    return parts.join(' — ');
  }

  try {
    const json = JSON.stringify(obj);
    if (json && json !== '{}') {
      return json;
    }
  } catch {
    // Ignore circular serialization failures
  }
  return 'Lỗi không xác định từ Facebook Messenger';
}

export function formatErrorDetail(err: unknown): string {
  return formatErrorDetailRecursive(err, new Set<object>(), 0) || 'Lỗi không xác định từ Facebook Messenger';
}
