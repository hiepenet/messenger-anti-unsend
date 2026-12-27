import type {
  AppSettings,
  DbRowCounts,
  EventDeliveryLog,
  EventRecurrence,
  EventTargetScope,
  GeminiApiKeySource,
  GroupRecord,
  IgnoredUserRule,
  IgnoreMatchType,
  QuickCookieInput,
  RecentSender,
  RuntimeStatus,
  ScheduledEvent,
  StorageMode,
  UnsendLogEntry,
  WsServerEvent
} from '../shared/types';

export type { QuickCookieInput } from '../shared/types';

export interface SessionAuthResponse {
  ok: boolean;
  status: RuntimeStatus;
  botName: string | null;
  botSenderKey: string | null;
  hasAppState: boolean;
  lastError?: string | null;
  lastErrorAt?: number | null;
}

export type SaveAppStatePayload =
  | string
  | {
      appStateJson?: string;
      quickCookies?: QuickCookieInput;
    };

export interface EventUploadPayload {
  fileName: string;
  base64Data: string;
}

export interface EventSendResult {
  ok: boolean;
  sentCount: number;
  failedCount: number;
  error?: string;
}

export interface CreateEventRequest {
  title?: string;
  content: string;
  creatorName?: string;
  targetScope: EventTargetScope;
  targetThreadIds?: string[];
  recurrence: EventRecurrence;
  eventAt?: number;
  remindBeforeMinutes?: number | null;
  sendImmediately?: boolean;
  enabled?: boolean;
  uploads?: EventUploadPayload[];
}

export interface UpdateEventRequest {
  title?: string;
  content?: string;
  creatorName?: string;
  targetScope?: EventTargetScope;
  targetThreadIds?: string[];
  recurrence?: EventRecurrence;
  eventAt?: number;
  remindBeforeMinutes?: number | null;
  enabled?: boolean;
  keepAttachmentPaths?: string[];
  uploads?: EventUploadPayload[];
}

export type TabStatus = 'listening' | 'loading' | 'error' | 'off';

export interface OverviewData {
  status: RuntimeStatus;
  botName: string | null;
  botSenderKey: string | null;
  listeningEnabled: boolean;
  hasAdminPassword: boolean;
  hasAppState: boolean;
  canUseLocalBrowserLogin?: boolean;
  allowCredentialLogin?: boolean;
  browserLoginStage?: 'launching' | 'waiting_login' | 'extracting' | 'closing' | null;
  lastError?: string | null;
  lastErrorAt?: number | null;
  storageMode: StorageMode;
  dbCounts: DbRowCounts;
  monitoredGroupsCount: number;
  totalGroupsCount: number;
  activeTabsCount: number;
  tabStatuses: Record<string, TabStatus>;
  memoryRssBytes: number;
  memoryRssMb: number;
  cache: {
    totalBytes: number;
    messageCount: number;
    maxCacheSizeMb: number;
    cacheTtlHours: number;
  };
}

const TOKEN_STORAGE_KEY = 'au_admin_token';

export class UnauthorizedError extends Error {
  constructor(message = 'Yêu cầu mật khẩu quản trị') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export function getSavedAdminToken(): string {
  return '';
}

export function setSavedAdminToken(_token?: string): void {
  try {
    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    headers
  });

  if (response.status === 401) {
    throw new UnauthorizedError();
  }

  const contentType = response.headers.get('content-type') ?? '';
  const data = contentType.includes('application/json') ? await response.json() : null;

  if (!response.ok) {
    const errMsg =
      data && typeof data.error === 'string'
        ? data.error
        : `Yêu cầu thất bại (HTTP ${response.status})`;
    throw new Error(errMsg);
  }

  return data as T;
}

export async function verifyAdminPassword(password: string): Promise<{ ok: boolean }> {
  const response = await fetch('/api/auth/verify', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  const data = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!response.ok || !data.ok) {
    throw new Error(data.error ?? 'Mật khẩu quản trị không chính xác');
  }
  setSavedAdminToken('');
  return { ok: true };
}

export async function logoutAdminSession(): Promise<{ ok: boolean }> {
  const response = await fetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'same-origin'
  });
  const data = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!response.ok) {
    throw new Error(data.error ?? `Yêu cầu thất bại (HTTP ${response.status})`);
  }
  setSavedAdminToken('');
  return { ok: Boolean(data.ok ?? true) };
}

export function fetchOverview(): Promise<OverviewData> {
  return apiRequest<OverviewData>('/api/overview');
}

export function saveSessionAppState(
  payload: SaveAppStatePayload
): Promise<SessionAuthResponse> {
  const body = typeof payload === 'string' ? { appStateJson: payload } : payload;
  return apiRequest<SessionAuthResponse>('/api/session/appstate', {
    method: 'POST',
    body: JSON.stringify(body)
  });
}

export function loginWithCredentials(
  email: string,
  password: string
): Promise<SessionAuthResponse> {
  return apiRequest<SessionAuthResponse>('/api/session/credentials', {
    method: 'POST',
    body: JSON.stringify({ email, password })
  });
}

export function startBrowserLogin(options?: {
  freshLogin?: boolean;
}): Promise<SessionAuthResponse> {
  return apiRequest<SessionAuthResponse>('/api/session/browser-login', {
    method: 'POST',
    body: JSON.stringify({ freshLogin: Boolean(options?.freshLogin) })
  });
}

export function cancelBrowserLogin(): Promise<{
  ok: boolean;
  status: RuntimeStatus;
}> {
  return apiRequest('/api/session/browser-login/cancel', {
    method: 'POST',
    body: '{}'
  });
}

export function clearSessionAppState(): Promise<{
  ok: boolean;
  status: RuntimeStatus;
  hasAppState: boolean;
}> {
  return apiRequest('/api/session/appstate', { method: 'DELETE' });
}

export function startHeadlessSession(): Promise<{
  ok: boolean;
  status: RuntimeStatus;
  lastError?: string | null;
  lastErrorAt?: number | null;
}> {
  return apiRequest('/api/session/start-headless', { method: 'POST', body: '{}' });
}

export function togglePauseSession(): Promise<{
  ok: boolean;
  status: RuntimeStatus;
  listeningEnabled: boolean;
}> {
  return apiRequest('/api/session/toggle-pause', { method: 'POST', body: '{}' });
}

export function clearMediaCache(): Promise<{
  ok: boolean;
  deletedMessages: number;
  freedBytes: number;
  prunedLogs: number;
  cache: { totalBytes: number; messageCount: number };
}> {
  return apiRequest('/api/cache/clear', { method: 'POST', body: '{}' });
}

export function fetchGroups(): Promise<{
  groups: GroupRecord[];
  tabStatuses: Record<string, TabStatus>;
}> {
  return apiRequest('/api/groups');
}

export function scanMessengerGroups(): Promise<{
  groups: GroupRecord[];
  tabStatuses: Record<string, TabStatus>;
  discoveredCount?: number;
  groupCount?: number;
}> {
  return apiRequest('/api/groups/scan', { method: 'POST', body: '{}' });
}

export function clearUnmonitoredGroups(): Promise<{
  ok: boolean;
  removedCount: number;
  groups: GroupRecord[];
  tabStatuses: Record<string, TabStatus>;
}> {
  return apiRequest('/api/groups/unmonitored', { method: 'DELETE' });
}

export function addManualGroup(
  url: string,
  name?: string
): Promise<{ group: GroupRecord; groups: GroupRecord[] }> {
  return apiRequest('/api/groups/manual', {
    method: 'POST',
    body: JSON.stringify({ url, name })
  });
}

export function updateGroupSettings(
  threadId: string,
  patch: {
    isMonitored?: boolean;
    antiUnsendEnabled?: boolean;
    botCommandsEnabled?: boolean;
    autoTranslateEnabled?: boolean;
  }
): Promise<{ group: GroupRecord; tabStatuses: Record<string, TabStatus> }> {
  return apiRequest(`/api/groups/${encodeURIComponent(threadId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch)
  });
}

export function setGroupMonitored(
  threadId: string,
  isMonitored: boolean
): Promise<{ group: GroupRecord; tabStatuses: Record<string, TabStatus> }> {
  return updateGroupSettings(threadId, { isMonitored });
}

export function fetchIgnoreList(): Promise<{ rules: IgnoredUserRule[] }> {
  return apiRequest('/api/ignore-list');
}

export function addIgnoreRule(payload: {
  scopeThreadId: string | null;
  matchType: IgnoreMatchType;
  matchValue: string;
  note?: string;
}): Promise<{ rule: IgnoredUserRule }> {
  return apiRequest('/api/ignore-list', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export function deleteIgnoreRule(id: number): Promise<{ ok: boolean; removedId: number }> {
  return apiRequest(`/api/ignore-list/${id}`, { method: 'DELETE' });
}

export function fetchRecentSenders(limit = 50): Promise<{ senders: RecentSender[] }> {
  return apiRequest(`/api/recent-senders?limit=${limit}`);
}

export function fetchUnsendLogs(limit = 100): Promise<{ logs: UnsendLogEntry[] }> {
  return apiRequest(`/api/logs?limit=${limit}`);
}

export function fetchSettings(): Promise<{
  settings: AppSettings;
  hasAdminPassword: boolean;
  hasAppState?: boolean;
  hasGeminiApiKey?: boolean;
  geminiApiKeySource?: GeminiApiKeySource;
}> {
  return apiRequest('/api/settings');
}

export function fetchEvents(): Promise<{
  events: ScheduledEvent[];
  deliveries: EventDeliveryLog[];
}> {
  return apiRequest('/api/events');
}

export function createEvent(payload: CreateEventRequest): Promise<{
  event: ScheduledEvent;
  sendResult?: EventSendResult;
}> {
  return apiRequest('/api/events', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export function updateEvent(
  id: number,
  payload: UpdateEventRequest
): Promise<{ event: ScheduledEvent }> {
  return apiRequest(`/api/events/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload)
  });
}

export function toggleEvent(
  id: number,
  enabled: boolean
): Promise<{ event: ScheduledEvent }> {
  return apiRequest(`/api/events/${id}/toggle`, {
    method: 'PATCH',
    body: JSON.stringify({ enabled })
  });
}

export function sendEventNow(id: number): Promise<{
  ok: boolean;
  result: EventSendResult;
  event: ScheduledEvent | null;
}> {
  return apiRequest(`/api/events/${id}/send-now`, {
    method: 'POST',
    body: '{}'
  });
}

export function deleteEvent(id: number): Promise<{ ok: boolean; removedId: number }> {
  return apiRequest(`/api/events/${id}`, {
    method: 'DELETE'
  });
}

export function saveSettings(
  patch: Partial<AppSettings> & {
    clearAdminPassword?: boolean;
    geminiApiKey?: string;
    clearGeminiApiKey?: boolean;
  }
): Promise<{
  settings: AppSettings;
  hasAdminPassword: boolean;
  hasAppState?: boolean;
  hasGeminiApiKey?: boolean;
  geminiApiKeySource?: GeminiApiKeySource;
  requiresRestartForRemoteBind?: boolean;
}> {
  return apiRequest('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(patch)
  });
}

export function connectRealtimeSocket(callbacks: {
  onEvent: (event: WsServerEvent) => void;
  onConnectionChange: (connected: boolean) => void;
}): () => void {
  let closedByCaller = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: number | null = null;

  const connect = () => {
    if (closedByCaller) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;

    socket = new WebSocket(wsUrl);

    socket.onopen = () => {
      callbacks.onConnectionChange(true);
    };

    socket.onmessage = (msgEvent) => {
      try {
        const parsed = JSON.parse(String(msgEvent.data)) as WsServerEvent;
        callbacks.onEvent(parsed);
      } catch {
        // Ignore malformed event payloads
      }
    };

    socket.onclose = () => {
      callbacks.onConnectionChange(false);
      if (!closedByCaller) {
        reconnectTimer = window.setTimeout(connect, 3000);
      }
    };

    socket.onerror = () => {
      socket?.close();
    };
  };

  connect();

  return () => {
    closedByCaller = true;
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
    }
    socket?.close();
  };
}
