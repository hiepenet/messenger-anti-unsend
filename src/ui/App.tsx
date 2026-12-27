import React, { useCallback, useEffect, useState } from 'react';
import type {
  AppSettings,
  EventDeliveryLog,
  GeminiApiKeySource,
  GroupRecord,
  IgnoredUserRule,
  RecentSender,
  RuntimeStatus,
  ScheduledEvent,
  UnsendLogEntry
} from '../shared/types';
import {
  addIgnoreRule,
  addManualGroup,
  cancelBrowserLogin,
  clearMediaCache,
  clearSessionAppState,
  clearUnmonitoredGroups,
  connectRealtimeSocket,
  createEvent,
  deleteEvent,
  deleteIgnoreRule,
  fetchEvents,
  fetchGroups,
  fetchIgnoreList,
  fetchOverview,
  fetchRecentSenders,
  fetchSettings,
  fetchUnsendLogs,
  loginWithCredentials,
  saveSessionAppState,
  saveSettings,
  scanMessengerGroups,
  sendEventNow,
  setGroupMonitored,
  startBrowserLogin,
  startHeadlessSession,
  toggleEvent,
  togglePauseSession,
  UnauthorizedError,
  updateEvent,
  updateGroupSettings,
  verifyAdminPassword,
  type OverviewData,
  type TabStatus
} from './api';
import { EventsView } from './views/EventsView';
import { GroupsView } from './views/GroupsView';
import { IgnoreListView } from './views/IgnoreListView';
import { LogsSettingsView } from './views/LogsSettingsView';
import { OverviewView } from './views/OverviewView';

type ActiveTab = 'overview' | 'groups' | 'events' | 'ignore' | 'logs';

function renderHeaderStatusChip(status: RuntimeStatus) {
  switch (status) {
    case 'MONITORING':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-600/20">
          <span className="h-2 w-2 rounded-full bg-emerald-500" />
          Đang theo dõi
        </span>
      );
    case 'LOGIN_OPEN':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-3 py-1 text-xs font-semibold text-blue-700 ring-1 ring-blue-600/20">
          <span className="h-2 w-2 animate-pulse rounded-full bg-blue-500" />
          Đang đăng nhập
        </span>
      );
    case 'PAUSED':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-800 ring-1 ring-amber-600/20">
          <span className="h-2 w-2 rounded-full bg-amber-500" />
          Tạm dừng
        </span>
      );
    case 'AUTH_REQUIRED':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-50 px-3 py-1 text-xs font-semibold text-rose-700 ring-1 ring-rose-600/25">
          <span className="h-2 w-2 animate-ping rounded-full bg-rose-500" />
          Cần xác thực lại
        </span>
      );
    case 'STOPPED':
    default:
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-700">
          <span className="h-2 w-2 rounded-full bg-slate-400" />
          Đã dừng
        </span>
      );
  }
}

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<ActiveTab>('overview');
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [groups, setGroups] = useState<GroupRecord[]>([]);
  const [tabStatuses, setTabStatuses] = useState<Record<string, TabStatus>>({});
  const [events, setEvents] = useState<ScheduledEvent[]>([]);
  const [eventDeliveries, setEventDeliveries] = useState<EventDeliveryLog[]>([]);
  const [ignoreRules, setIgnoreRules] = useState<IgnoredUserRule[]>([]);
  const [recentSenders, setRecentSenders] = useState<RecentSender[]>([]);
  const [logs, setLogs] = useState<UnsendLogEntry[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [hasAdminPassword, setHasAdminPassword] = useState(false);
  const [hasGeminiApiKey, setHasGeminiApiKey] = useState(false);
  const [geminiApiKeySource, setGeminiApiKeySource] = useState<GeminiApiKeySource>('none');
  const [wsConnected, setWsConnected] = useState(false);

  // Remote VPS Password Modal State
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [passwordInput, setPasswordInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [verifyingAuth, setVerifyingAuth] = useState(false);
  const [wsSessionNonce, setWsSessionNonce] = useState(0);
  const [appStateModalOpen, setAppStateModalOpen] = useState(false);

  const handleApiError = useCallback((err: unknown) => {
    if (err instanceof UnauthorizedError) {
      setAuthModalOpen(true);
    }
  }, []);

  const loadAllData = useCallback(async () => {
    try {
      const [ov, grp, ev, ign, snd, lg, st] = await Promise.all([
        fetchOverview(),
        fetchGroups(),
        fetchEvents(),
        fetchIgnoreList(),
        fetchRecentSenders(),
        fetchUnsendLogs(),
        fetchSettings()
      ]);
      setOverview(ov);
      setGroups(grp.groups);
      setTabStatuses(grp.tabStatuses);
      setEvents(ev.events);
      setEventDeliveries(ev.deliveries);
      setIgnoreRules(ign.rules);
      setRecentSenders(snd.senders);
      setLogs(lg.logs);
      setSettings(st.settings);
      setHasAdminPassword(Boolean(st.hasAdminPassword));
      setHasGeminiApiKey(Boolean(st.hasGeminiApiKey));
      setGeminiApiKeySource(st.geminiApiKeySource ?? 'none');
      setAuthModalOpen(false);
    } catch (err) {
      handleApiError(err);
    }
  }, [handleApiError]);

  useEffect(() => {
    void loadAllData();
    const pollTimer = window.setInterval(() => {
      if (!authModalOpen) {
        void fetchOverview()
          .then((ov) => {
            setOverview(ov);
            setTabStatuses(ov.tabStatuses);
          })
          .catch(handleApiError);
      }
    }, 15000);

    return () => window.clearInterval(pollTimer);
  }, [loadAllData, authModalOpen, handleApiError]);

  useEffect(() => {
    const disconnect = connectRealtimeSocket({
      onConnectionChange: (connected) => setWsConnected(connected),
      onEvent: (event) => {
        if (event.type === 'state_updated') {
          setTabStatuses(event.tabStatuses);
          setOverview((prev) =>
            prev
              ? {
                  ...prev,
                  status: event.status,
                  tabStatuses: event.tabStatuses,
                  lastError: event.lastError !== undefined ? event.lastError : prev.lastError,
                  lastErrorAt: event.lastErrorAt !== undefined ? event.lastErrorAt : prev.lastErrorAt,
                  activeTabsCount: Object.values(event.tabStatuses).filter(
                    (s) => s === 'listening' || s === 'loading'
                  ).length
                }
              : prev
          );
        } else if (event.type === 'groups_updated') {
          setGroups(event.groups);
        } else if (event.type === 'unsend_logged') {
          setLogs((prev) => {
            const withoutDup = prev.filter((item) => item.id !== event.entry.id);
            return [event.entry, ...withoutDup].slice(0, 200);
          });
        } else if (event.type === 'events_updated') {
          setEvents(event.events);
        } else if (event.type === 'event_delivery_logged') {
          setEventDeliveries((prev) => {
            const withoutDup = prev.filter((item) => item.id !== event.entry.id);
            return [event.entry, ...withoutDup].slice(0, 200);
          });
        }
      }
    });

    return disconnect;
  }, [wsSessionNonce]);

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passwordInput) return;
    setVerifyingAuth(true);
    setAuthError(null);
    try {
      await verifyAdminPassword(passwordInput);
      setPasswordInput('');
      setAuthModalOpen(false);
      setWsSessionNonce((n) => n + 1);
      await loadAllData();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Xác thực thất bại');
    } finally {
      setVerifyingAuth(false);
    }
  };

  const handleStartBrowserLogin = useCallback(async (options?: { freshLogin?: boolean }) => {
    const res = await startBrowserLogin(options);
    await loadAllData();
    return res;
  }, [loadAllData]);

  const handleCancelBrowserLogin = useCallback(async () => {
    await cancelBrowserLogin();
    await loadAllData();
  }, [loadAllData]);

  const currentStatus: RuntimeStatus = overview?.status ?? 'STOPPED';
  const monitoredCount = groups.filter((g) => g.isMonitored).length;
  const upcomingEventsCount = events.filter((e) => e.enabled && e.nextRunAt !== null).length;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Top Header */}
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur-xs">
        <div className="mx-auto flex max-w-7xl flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-600 text-sm font-bold text-white shadow-xs">
              AU
            </div>
            <div>
              <h1 className="text-base font-bold tracking-tight text-slate-900">
                Messenger Anti-Unsend
              </h1>
              <p className="text-xs text-slate-500">
                Chống thu hồi tin nhắn nhóm Messenger &bull; MQTT &amp; SQLite Cloud
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {renderHeaderStatusChip(currentStatus)}
            <span className="inline-flex items-center gap-1.5 text-xs text-slate-500">
              <span
                className={`h-2 w-2 rounded-full ${
                  wsConnected ? 'bg-emerald-500' : 'bg-slate-300'
                }`}
              />
              {wsConnected ? 'Đồng bộ trực tiếp' : 'Đang kết nối WS...'}
            </span>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="mx-auto max-w-7xl px-4 sm:px-6">
          <nav className="-mb-px flex space-x-6 overflow-x-auto" aria-label="Điều hướng chính">
            {(
              [
                ['overview', 'Tổng quan & Kết nối', null],
                ['groups', 'Quản lý Nhóm chat', monitoredCount],
                ['events', 'Sự kiện & Thông báo', upcomingEventsCount],
                ['ignore', 'Danh sách Bỏ qua', ignoreRules.length],
                ['logs', 'Nhật ký & Cài đặt', logs.length]
              ] as const
            ).map(([key, label, count]) => {
              const isActive = activeTab === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => setActiveTab(key)}
                  className={`cursor-pointer whitespace-nowrap border-b-2 py-3 text-sm font-medium transition flex items-center gap-2 ${
                    isActive
                      ? 'border-blue-600 text-blue-600'
                      : 'border-transparent text-slate-600 hover:border-slate-300 hover:text-slate-900'
                  }`}
                >
                  <span>{label}</span>
                  {count !== null && (
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs tabular-nums ${
                        isActive
                          ? 'bg-blue-50 text-blue-700'
                          : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 space-y-5">
        {/* Global Red Security Alert when AUTH_REQUIRED */}
        {currentStatus === 'AUTH_REQUIRED' && (
          <div
            role="alert"
            className="flex flex-col gap-3 rounded-xl border border-rose-300 bg-rose-50 px-5 py-4 text-sm text-rose-900 shadow-xs sm:flex-row sm:items-center sm:justify-between"
          >
            <div>
              <p className="font-semibold">
                Cảnh báo bảo mật: Phiên Facebook yêu cầu cập nhật Cookie (AppState)!
              </p>
              <p className="mt-0.5 text-xs text-rose-800">
                Hệ thống đã dừng kết nối MQTT để bảo vệ tài khoản phụ (không tự giải
                CAPTCHA/checkpoint). Vui lòng xuất Cookie (AppState) mới từ trình duyệt và cập nhật
                lại tại đây.
              </p>
              {overview?.lastError && (
                <p className="mt-1.5 rounded bg-rose-100/80 px-2.5 py-1 font-mono text-xs text-rose-900">
                  Chi tiết lỗi: {overview.lastError}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                setActiveTab('overview');
                setAppStateModalOpen(true);
              }}
              className="shrink-0 cursor-pointer rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-700"
            >
              Kết nối lại tài khoản Facebook
            </button>
          </div>
        )}

        {activeTab === 'overview' && (
          <OverviewView
            overview={overview}
            appStateModalOpen={appStateModalOpen}
            onAppStateModalOpenChange={setAppStateModalOpen}
            onSaveAppState={async (payload) => {
              const res = await saveSessionAppState(payload);
              await loadAllData();
              return res;
            }}
            onLoginWithCredentials={async (email, password) => {
              const res = await loginWithCredentials(email, password);
              await loadAllData();
              return res;
            }}
            onStartBrowserLogin={handleStartBrowserLogin}
            onCancelBrowserLogin={handleCancelBrowserLogin}
            onClearAppState={async () => {
              await clearSessionAppState();
              await loadAllData();
            }}
            onStartHeadless={async () => {
              const res = await startHeadlessSession();
              await loadAllData();
              return res;
            }}
            onTogglePause={async () => {
              await togglePauseSession();
              await loadAllData();
            }}
            onClearCache={async () => {
              const res = await clearMediaCache();
              await loadAllData();
              return { deletedMessages: res.deletedMessages, freedBytes: res.freedBytes };
            }}
            onNavigateGroups={() => setActiveTab('groups')}
          />
        )}

        {activeTab === 'groups' && (
          <GroupsView
            groups={groups}
            tabStatuses={tabStatuses}
            onScanGroups={async () => {
              const res = await scanMessengerGroups();
              setGroups(res.groups);
              setTabStatuses(res.tabStatuses);
              await loadAllData();
              return {
                discoveredCount: res.discoveredCount,
                groupCount: res.groupCount
              };
            }}
            onClearUnmonitored={async () => {
              const res = await clearUnmonitoredGroups();
              setGroups(res.groups);
              setTabStatuses(res.tabStatuses);
              await loadAllData();
              return { removedCount: res.removedCount };
            }}
            onAddManualGroup={async (url, name) => {
              const res = await addManualGroup(url, name);
              setGroups(res.groups);
              await loadAllData();
            }}
            onToggleGroup={async (threadId, isMonitored) => {
              const res = await setGroupMonitored(threadId, isMonitored);
              setGroups((prev) =>
                prev.map((g) => (g.threadId === threadId ? res.group : g))
              );
              setTabStatuses(res.tabStatuses);
              await loadAllData();
            }}
            onUpdateGroupFeatures={async (threadId, patch) => {
              const res = await updateGroupSettings(threadId, patch);
              setGroups((prev) =>
                prev.map((g) => (g.threadId === threadId ? res.group : g))
              );
              setTabStatuses(res.tabStatuses);
            }}
          />
        )}

        {activeTab === 'events' && (
          <EventsView
            events={events}
            deliveries={eventDeliveries}
            groups={groups}
            botName={overview?.botName ?? settings?.botName ?? null}
            onRefresh={async () => {
              const res = await fetchEvents();
              setEvents(res.events);
              setEventDeliveries(res.deliveries);
            }}
            onCreateEvent={async (payload) => {
              const res = await createEvent(payload);
              const latest = await fetchEvents();
              setEvents(latest.events);
              setEventDeliveries(latest.deliveries);
              return res;
            }}
            onUpdateEvent={async (id, payload) => {
              const res = await updateEvent(id, payload);
              setEvents((prev) => prev.map((e) => (e.id === id ? res.event : e)));
              return res;
            }}
            onToggleEvent={async (id, enabled) => {
              const res = await toggleEvent(id, enabled);
              setEvents((prev) => prev.map((e) => (e.id === id ? res.event : e)));
              return res;
            }}
            onSendEventNow={async (id) => {
              const res = await sendEventNow(id);
              const latest = await fetchEvents();
              setEvents(latest.events);
              setEventDeliveries(latest.deliveries);
              return res;
            }}
            onDeleteEvent={async (id) => {
              await deleteEvent(id);
              setEvents((prev) => prev.filter((e) => e.id !== id));
            }}
          />
        )}

        {activeTab === 'ignore' && (
          <IgnoreListView
            rules={ignoreRules}
            recentSenders={recentSenders}
            groups={groups}
            onAddRule={async (payload) => {
              const res = await addIgnoreRule(payload);
              setIgnoreRules((prev) => [res.rule, ...prev]);
            }}
            onDeleteRule={async (id) => {
              await deleteIgnoreRule(id);
              setIgnoreRules((prev) => prev.filter((r) => r.id !== id));
            }}
            onRefreshSenders={async () => {
              const res = await fetchRecentSenders();
              setRecentSenders(res.senders);
            }}
          />
        )}

        {activeTab === 'logs' && (
          <LogsSettingsView
            logs={logs}
            settings={settings}
            hasAdminPassword={hasAdminPassword}
            hasGeminiApiKey={hasGeminiApiKey}
            geminiApiKeySource={geminiApiKeySource}
            onRefreshLogs={async () => {
              const res = await fetchUnsendLogs();
              setLogs(res.logs);
            }}
            onSaveSettings={async (patch) => {
              const res = await saveSettings(patch);
              setSettings(res.settings);
              setHasAdminPassword(Boolean(res.hasAdminPassword));
              setHasGeminiApiKey(Boolean(res.hasGeminiApiKey));
              setGeminiApiKeySource(res.geminiApiKeySource ?? 'none');
              await loadAllData();
              return res;
            }}
          />
        )}
      </main>

      {/* Remote VPS Admin Password Modal */}
      {authModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl">
            <h2 className="text-lg font-semibold text-slate-900">
              Xác thực Quản trị từ xa (VPS)
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-slate-600">
              Máy chủ này đang bật mật khẩu bảo vệ giao diện Web khi truy cập từ IP bên ngoài. Vui
              lòng nhập mật khẩu quản trị để tiếp tục.
            </p>

            {authError && (
              <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {authError}
              </div>
            )}

            <form onSubmit={handlePasswordSubmit} className="mt-4 space-y-4">
              <div>
                <label
                  htmlFor="remote-admin-password"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  Mật khẩu quản trị
                </label>
                <input
                  id="remote-admin-password"
                  type="password"
                  autoFocus
                  required
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder="Nhập mật khẩu..."
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              <button
                type="submit"
                disabled={verifyingAuth || !passwordInput}
                className="w-full cursor-pointer rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white shadow-xs transition hover:bg-blue-700 disabled:opacity-50"
              >
                {verifyingAuth ? 'Đang kiểm tra...' : 'Đăng nhập bảng điều khiển'}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
