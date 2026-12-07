import React, { useState } from 'react';
import type { OverviewData } from '../api';
import type { RuntimeStatus } from '../../shared/types';

interface OverviewViewProps {
  overview: OverviewData | null;
  appStateModalOpen?: boolean;
  onAppStateModalOpenChange?: (open: boolean) => void;
  onSaveAppState: (appStateJson: string) => Promise<{
    ok: boolean;
    status: RuntimeStatus;
    botName: string | null;
    botSenderKey: string | null;
    hasAppState: boolean;
    lastError?: string | null;
    lastErrorAt?: number | null;
  }>;
  onClearAppState: () => Promise<void>;
  onStartHeadless: () => Promise<{
    ok: boolean;
    status: RuntimeStatus;
    lastError?: string | null;
    lastErrorAt?: number | null;
  }>;
  onTogglePause: () => Promise<void>;
  onClearCache: () => Promise<{ deletedMessages: number; freedBytes: number }>;
  onNavigateGroups: () => void;
}

const MAX_CACHED_MESSAGES_CAP = 3000;
const MAX_UNSEND_LOGS_CAP = 1000;
const MAX_EVENT_DELIVERIES_CAP = 2000;

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${mb.toFixed(1)} MB`;
}

function formatViCount(value: number): string {
  const safe = Math.max(0, Math.floor(value));
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function formatErrorTime(ts?: number | null): string {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    return new Date(ts).toLocaleString('vi-VN', { hour12: false });
  } catch {
    return '';
  }
}

function getStatusMeta(status: RuntimeStatus): {
  label: string;
  description: string;
  badgeClass: string;
} {
  switch (status) {
    case 'MONITORING':
      return {
        label: 'Đang lắng nghe MQTT',
        description:
          'Kết nối Messenger MQTT đang hoạt động 24/7 với mức RAM tối giản. Các nhóm đã bật sẽ tự động bắt và gửi lại tin nhắn thu hồi.',
        badgeClass: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/20'
      };
    case 'LOGIN_OPEN':
      return {
        label: 'Đang cập nhật Cookie (AppState)',
        description:
          'Vui lòng dán chuỗi JSON Cookie (AppState) từ Cookie-Editor hoặc C3C FbState để kết nối phiên Messenger MQTT.',
        badgeClass: 'bg-blue-50 text-blue-700 ring-1 ring-blue-600/20'
      };
    case 'PAUSED':
      return {
        label: 'Đang tạm dừng lắng nghe',
        description:
          'Phiên MQTT vẫn được giữ nguyên nhưng hệ thống đang tạm ngưng gửi lại tin nhắn thu hồi.',
        badgeClass: 'bg-amber-50 text-amber-800 ring-1 ring-amber-600/20'
      };
    case 'AUTH_REQUIRED':
      return {
        label: 'Cần cập nhật Cookie (AppState)',
        description:
          'Cookie Facebook hết hạn, bị checkpoint hoặc chưa cấu hình. Hệ thống đã dừng mọi kết nối tự động để bảo vệ tài khoản phụ.',
        badgeClass: 'bg-rose-50 text-rose-700 ring-1 ring-rose-600/25'
      };
    case 'STOPPED':
    default:
      return {
        label: 'Chưa kết nối MQTT',
        description:
          'Bấm "Nhập / Đổi Cookie (AppState)" để dán cookie tài khoản phụ, hoặc bấm "Kết nối lại MQTT" nếu đã lưu sẵn Cookie.',
        badgeClass: 'bg-slate-100 text-slate-700 ring-1 ring-slate-500/20'
      };
  }
}

export const OverviewView: React.FC<OverviewViewProps> = ({
  overview,
  appStateModalOpen: controlledModalOpen,
  onAppStateModalOpenChange,
  onSaveAppState,
  onClearAppState,
  onStartHeadless,
  onTogglePause,
  onClearCache,
  onNavigateGroups
}) => {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );
  const [internalModalOpen, setInternalModalOpen] = useState(false);
  const [appStateInput, setAppStateInput] = useState('');
  const [appStateError, setAppStateError] = useState<string | null>(null);
  const [savingAppState, setSavingAppState] = useState(false);

  const isModalControlled = controlledModalOpen !== undefined;
  const appStateModalOpen = isModalControlled ? controlledModalOpen : internalModalOpen;
  const setAppStateModalOpen = (open: boolean) => {
    setAppStateError(null);
    if (!open) {
      setAppStateInput('');
    }
    if (!isModalControlled) {
      setInternalModalOpen(open);
    }
    onAppStateModalOpenChange?.(open);
  };

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    setFeedback(null);
    try {
      await fn();
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Thao tác thất bại'
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveAppStateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = appStateInput.trim();
    if (!trimmed) {
      setAppStateError('Vui lòng dán dữ liệu JSON hoặc Base64 Cookie (AppState).');
      return;
    }

    setSavingAppState(true);
    setAppStateError(null);
    setFeedback(null);
    try {
      const res = await onSaveAppState(trimmed);
      if (!res.ok) {
        const detailSuffix = res.lastError ? ` (Chi tiết: ${res.lastError})` : '';
        setAppStateError(
          res.status === 'AUTH_REQUIRED'
            ? `Facebook từ chối Cookie này hoặc tài khoản đang bị checkpoint. Hãy kiểm tra lại trên trình duyệt rồi xuất Cookie mới.${detailSuffix}`
            : `Không thể kết nối Messenger MQTT bằng Cookie này.${detailSuffix}`
        );
        return;
      }

      setAppStateInput('');
      setAppStateModalOpen(false);
      setFeedback({
        type: 'success',
        text: res.botName
          ? `Đã lưu Cookie và kết nối MQTT thành công (${res.botName}).`
          : 'Đã lưu Cookie (AppState) và kết nối Messenger MQTT thành công.'
      });
    } catch (err) {
      setAppStateError(
        err instanceof Error ? err.message : 'Không thể lưu Cookie (AppState) và kết nối MQTT'
      );
    } finally {
      setSavingAppState(false);
    }
  };

  if (!overview) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500 shadow-xs">
        Đang tải thông tin tổng quan hệ thống...
      </div>
    );
  }

  const statusMeta = getStatusMeta(overview.status);
  const cacheUsedMb = overview.cache.totalBytes / (1024 * 1024);
  const cacheRatio = Math.min(
    100,
    overview.cache.maxCacheSizeMb > 0
      ? Math.round((cacheUsedMb / overview.cache.maxCacheSizeMb) * 100)
      : 0
  );

  const dbCounts = overview.dbCounts ?? {
    cachedMessages: 0,
    unsendLogs: 0,
    eventDeliveries: 0
  };
  const isTursoCloud = overview.storageMode === 'turso';

  return (
    <div className="space-y-6">
      {feedback && (
        <div
          className={`rounded-lg border px-4 py-3 text-sm ${
            feedback.type === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* Session & Bot Identity Card */}
      <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-base font-semibold text-slate-900">
                Phiên kết nối MQTT Tài khoản Phụ (Facebook Messenger)
              </h2>
              <span
                className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${statusMeta.badgeClass}`}
              >
                {statusMeta.label}
              </span>
              <span
                className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${
                  overview.hasAppState
                    ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/15'
                    : 'bg-slate-100 text-slate-600'
                }`}
              >
                {overview.hasAppState ? 'Đã lưu Cookie (AppState)' : 'Chưa có Cookie'}
              </span>
            </div>
            <p className="max-w-2xl text-sm leading-relaxed text-slate-600">
              {statusMeta.description}
            </p>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-1 pt-1 text-xs text-slate-500">
              <span>
                Tài khoản nhận diện:{' '}
                <strong className="font-medium text-slate-800">
                  {overview.botName ?? 'Chưa nhận diện (cần nhập Cookie)'}
                </strong>
              </span>
              {overview.botSenderKey && (
                <span>
                  UID tài khoản phụ:{' '}
                  <code className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700">
                    {overview.botSenderKey}
                  </code>
                </span>
              )}
            </div>
            {overview.lastError && overview.status !== 'MONITORING' && (
              <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
                  <span>Lỗi kết nối MQTT gần nhất</span>
                  {overview.lastErrorAt && (
                    <span className="font-normal text-amber-700 tabular-nums">
                      {formatErrorTime(overview.lastErrorAt)}
                    </span>
                  )}
                </div>
                <p className="mt-1 break-words font-mono text-[11px] text-amber-950">
                  {overview.lastError}
                </p>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => {
                setAppStateError(null);
                setAppStateModalOpen(true);
              }}
              className="cursor-pointer rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-medium text-white shadow-xs transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Nhập / Đổi Cookie (AppState)
            </button>

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('headless', async () => {
                  const res = await onStartHeadless();
                  if (res.ok) {
                    setFeedback({
                      type: 'success',
                      text: 'Đã kích hoạt kết nối lại phiên Messenger MQTT.'
                    });
                  } else {
                    const detailSuffix = res.lastError ? ` Chi tiết: ${res.lastError}` : '';
                    setFeedback({
                      type: 'error',
                      text:
                        res.status === 'AUTH_REQUIRED'
                          ? `Không thể kết nối lại Messenger MQTT (thiếu Cookie hoặc phiên đã hết hạn). Hãy nhập / cập nhật lại Cookie (AppState).${detailSuffix}`
                          : `Không thể kết nối lại Messenger MQTT.${detailSuffix || ' Hãy kiểm tra hoặc cập nhật lại Cookie (AppState).'}`
                    });
                  }
                })
              }
              className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busyAction === 'headless' ? 'Đang kết nối MQTT...' : 'Kết nối lại MQTT'}
            </button>

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('pause', async () => {
                  await onTogglePause();
                })
              }
              className={`cursor-pointer rounded-lg px-3.5 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
                !overview.listeningEnabled || overview.status === 'PAUSED'
                  ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                  : 'border border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
              }`}
            >
              {busyAction === 'pause'
                ? 'Đang xử lý...'
                : !overview.listeningEnabled || overview.status === 'PAUSED'
                  ? 'Tiếp tục lắng nghe'
                  : 'Tạm dừng'}
            </button>

            {overview.hasAppState && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() =>
                  runAction('logout', async () => {
                    await onClearAppState();
                    setFeedback({
                      type: 'success',
                      text: 'Đã đăng xuất và xóa Cookie (AppState) khỏi cơ sở dữ liệu.'
                    });
                  })
                }
                className="cursor-pointer rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-sm font-medium text-rose-700 transition hover:bg-rose-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busyAction === 'logout' ? 'Đang xóa...' : 'Đăng xuất / Xóa Cookie'}
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Metrics Grid */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div>
            <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">
              Nhóm đang theo dõi
            </p>
            <div className="mt-2 flex items-baseline gap-2 tabular-nums">
              <span className="text-2xl font-bold text-slate-900">
                {overview.monitoredGroupsCount}
              </span>
              <span className="text-sm text-slate-500">/ {overview.totalGroupsCount} nhóm</span>
            </div>
            <p className="mt-1.5 text-xs text-slate-500 tabular-nums">
              {overview.activeTabsCount} nhóm đang lắng nghe trực tiếp qua MQTT
            </p>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={onNavigateGroups}
              className="cursor-pointer text-xs font-medium text-blue-600 hover:text-blue-700"
            >
              Chọn nhóm theo dõi &rarr;
            </button>
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div>
            <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">
              Bộ nhớ tiến trình (RAM)
            </p>
            <div className="mt-2 flex items-baseline gap-2 tabular-nums">
              <span className="text-2xl font-bold text-slate-900">{overview.memoryRssMb}</span>
              <span className="text-sm text-slate-500">MB (Node MQTT)</span>
            </div>
            <p className="mt-1.5 text-xs text-slate-500">
              Dùng 1 kết nối MQTT duy nhất (~40–70 MB RAM), phù hợp Render Free 512 MB.
            </p>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-500">
            Không chạy trình duyệt nền tốn RAM
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div>
            <div className="flex items-center justify-between">
              <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">
                Dung lượng Cache Media
              </p>
              <span className="text-xs font-medium text-slate-600 tabular-nums">{cacheRatio}%</span>
            </div>
            <div className="mt-2 flex items-baseline gap-2 tabular-nums">
              <span className="text-2xl font-bold text-slate-900">
                {formatBytes(overview.cache.totalBytes)}
              </span>
              <span className="text-sm text-slate-500">
                / {overview.cache.maxCacheSizeMb} MB
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className="h-full rounded-full bg-blue-600 transition-all"
                style={{ width: `${cacheRatio}%` }}
              />
            </div>
            <p className="mt-1.5 text-xs text-slate-500 tabular-nums">
              {overview.cache.messageCount} tin nhắn lưu tạm (TTL {overview.cache.cacheTtlHours} giờ)
            </p>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('cache', async () => {
                  const res = await onClearCache();
                  setFeedback({
                    type: 'success',
                    text: `Đã dọn dẹp ${res.deletedMessages} tin nhắn lưu tạm (${formatBytes(res.freedBytes)} được giải phóng).`
                  });
                })
              }
              className="cursor-pointer rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50"
            >
              {busyAction === 'cache' ? 'Đang dọn Cache...' : 'Dọn Cache ngay'}
            </button>
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div>
            <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">
              Bảo vệ Truy cập Web UI
            </p>
            <div className="mt-2">
              <span
                className={`inline-flex items-center rounded-md px-2.5 py-1 text-xs font-semibold ${
                  overview.hasAdminPassword
                    ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/20'
                    : 'bg-slate-100 text-slate-700 ring-1 ring-slate-500/15'
                }`}
              >
                {overview.hasAdminPassword
                  ? 'Đã bật mật khẩu quản trị từ xa'
                  : 'Chỉ truy cập nội bộ (127.0.0.1)'}
              </span>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-500">
              Endpoint <code className="rounded bg-slate-100 px-1">/health</code> mở công khai cho
              keep-alive; trang quản trị yêu cầu mật khẩu khi truy cập từ xa.
            </p>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-500">
            Tự bỏ qua thu hồi của chính nick phụ
          </div>
        </div>
      </section>

      {/* SQLite Cloud / Storage Health Card */}
      <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-base font-semibold text-slate-900">
                SQLite Cloud &amp; Sức khỏe Lưu trữ
              </h2>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  isTursoCloud
                    ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-600/20'
                    : 'bg-slate-100 text-slate-700 ring-1 ring-slate-500/20'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    isTursoCloud ? 'bg-indigo-500' : 'bg-slate-500'
                  }`}
                />
                {isTursoCloud ? 'Turso SQLite Cloud' : 'Local SQLite'}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              Tự động dọn dẹp theo TTL và giới hạn số dòng tối đa để tránh tràn hạn mức lưu trữ
              SQLite Cloud.
            </p>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
          {(
            [
              {
                label: 'Tin nhắn đệm',
                count: dbCounts.cachedMessages,
                cap: MAX_CACHED_MESSAGES_CAP,
                capLabel: '3.000',
                note: `Tự xóa quá ${overview.cache.cacheTtlHours} giờ hoặc vượt trần 3.000 dòng`
              },
              {
                label: 'Nhật ký thu hồi',
                count: dbCounts.unsendLogs,
                cap: MAX_UNSEND_LOGS_CAP,
                capLabel: '1.000',
                note: 'Giữ tối đa 7 ngày hoặc 1.000 dòng mới nhất'
              },
              {
                label: 'Lịch sử sự kiện',
                count: dbCounts.eventDeliveries,
                cap: MAX_EVENT_DELIVERIES_CAP,
                capLabel: '2.000',
                note: 'Giữ tối đa 30 ngày hoặc 2.000 dòng mới nhất'
              }
            ] as const
          ).map((item) => {
            const pct = Math.min(100, Math.round((item.count / item.cap) * 100));
            return (
              <div
                key={item.label}
                className="rounded-lg border border-slate-200 bg-slate-50/60 p-4 space-y-2"
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-800">
                    {item.label}: {formatViCount(item.count)} / {item.capLabel}
                  </span>
                  <span className="tabular-nums text-slate-500">{pct}%</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200/80">
                  <div
                    className={`h-full rounded-full transition-all ${
                      pct >= 90 ? 'bg-amber-500' : 'bg-indigo-600'
                    }`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <p className="text-[11px] text-slate-500">{item.note}</p>
              </div>
            );
          })}
        </div>
      </section>

      {/* AppState Cookie Input Modal */}
      {appStateModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="appstate-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs"
        >
          <div className="w-full max-w-xl rounded-2xl border border-slate-200 bg-white p-6 shadow-xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 id="appstate-modal-title" className="text-lg font-semibold text-slate-900">
                  Nhập / Đổi Cookie (AppState) Facebook
                </h3>
                <p className="mt-1 text-xs text-slate-600">
                  Hỗ trợ trực tiếp JSON từ <strong>Cookie-Editor</strong> (<code>name/value</code>),{' '}
                  <strong>C3C FbState</strong> (<code>key/value</code>) hoặc chuỗi Base64.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAppStateModalOpen(false)}
                disabled={savingAppState}
                aria-label="Đóng hộp thoại Cookie"
                className="cursor-pointer rounded-lg px-2 py-1 text-sm text-slate-500 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
              >
                &times;
              </button>
            </div>

            <ol className="space-y-1.5 rounded-xl border border-blue-200 bg-blue-50/70 p-4 text-xs leading-relaxed text-blue-950">
              <li>
                <strong>Bước 1:</strong> Đăng nhập tài khoản Facebook phụ trên trình duyệt (
                <code>facebook.com</code> hoặc <code>messenger.com</code>).
              </li>
              <li>
                <strong>Bước 2:</strong> Mở tiện ích <strong>Cookie-Editor</strong> (chọn{' '}
                <em>Export &rarr; Export as JSON</em>) hoặc tiện ích <strong>C3C FbState</strong>{' '}
                (chọn <em>Export AppState</em>) để sao chép toàn bộ cookie.
              </li>
              <li>
                <strong>Bước 3:</strong> Dán dữ liệu vào ô bên dưới rồi bấm{' '}
                <strong>&ldquo;Lưu &amp; Kết nối MQTT&rdquo;</strong>. Cookie sẽ được lưu kín trong
                CSDL và không hiển thị lại ra giao diện.
              </li>
            </ol>

            {appStateError && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700"
              >
                {appStateError}
              </div>
            )}

            <form onSubmit={handleSaveAppStateSubmit} className="space-y-4">
              <div>
                <label
                  htmlFor="appstate-json-input"
                  className="mb-1.5 block text-xs font-medium text-slate-700"
                >
                  Dữ liệu Cookie (AppState JSON hoặc Base64)
                </label>
                <textarea
                  id="appstate-json-input"
                  rows={7}
                  required
                  value={appStateInput}
                  onChange={(e) => setAppStateInput(e.target.value)}
                  placeholder='[{"name":"c_user","value":"1000...","domain":".facebook.com","path":"/"},{"name":"xs","value":"...","domain":".facebook.com","path":"/"}]'
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={savingAppState}
                  onClick={() => setAppStateModalOpen(false)}
                  className="cursor-pointer rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={savingAppState || !appStateInput.trim()}
                  className="cursor-pointer rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white shadow-xs transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {savingAppState ? 'Đang lưu & Kết nối MQTT...' : 'Lưu & Kết nối MQTT'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
