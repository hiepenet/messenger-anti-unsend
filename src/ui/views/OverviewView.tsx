import React, { useState } from 'react';
import type { OverviewData } from '../api';
import type { RuntimeStatus } from '../../shared/types';

interface OverviewViewProps {
  overview: OverviewData | null;
  onOpenLogin: () => Promise<void>;
  onStartHeadless: () => Promise<void>;
  onTogglePause: () => Promise<void>;
  onClearCache: () => Promise<{ deletedMessages: number; freedBytes: number }>;
  onNavigateGroups: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${mb.toFixed(1)} MB`;
}

function getStatusMeta(status: RuntimeStatus): {
  label: string;
  description: string;
  badgeClass: string;
} {
  switch (status) {
    case 'MONITORING':
      return {
        label: 'Đang theo dõi ngầm (Headless)',
        description:
          'Trình duyệt Chromium đang chạy ẩn ổn định 24/7. Các nhóm đã bật sẽ tự động bắt và gửi lại tin nhắn thu hồi.',
        badgeClass: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/20'
      };
    case 'LOGIN_OPEN':
      return {
        label: 'Đang mở cửa sổ trình duyệt đăng nhập',
        description:
          'Hãy đăng nhập tài khoản phụ, xác nhận 2FA và nhập mã PIN 6 số E2EE trên cửa sổ Chromium vừa mở, sau đó bấm "Lưu & Chuyển sang chạy ngầm".',
        badgeClass: 'bg-blue-50 text-blue-700 ring-1 ring-blue-600/20'
      };
    case 'PAUSED':
      return {
        label: 'Đang tạm dừng lắng nghe',
        description:
          'Phiên đăng nhập vẫn được giữ nguyên nhưng hệ thống đang tạm ngưng gửi lại tin nhắn thu hồi.',
        badgeClass: 'bg-amber-50 text-amber-800 ring-1 ring-amber-600/20'
      };
    case 'AUTH_REQUIRED':
      return {
        label: 'Cần xác thực lại phiên Facebook',
        description:
          'Phát hiện điều hướng về /login hoặc /checkpoint. Hệ thống đã dừng mọi thao tác tự động để an toàn tuyệt đối cho tài khoản phụ.',
        badgeClass: 'bg-rose-50 text-rose-700 ring-1 ring-rose-600/25'
      };
    case 'STOPPED':
    default:
      return {
        label: 'Chưa khởi động phiên theo dõi',
        description:
          'Mở trình duyệt đăng nhập ở lần đầu sử dụng, hoặc bấm "Lưu & Chuyển sang chạy ngầm" nếu hồ sơ đã đăng nhập sẵn.',
        badgeClass: 'bg-slate-100 text-slate-700 ring-1 ring-slate-500/20'
      };
  }
}

export const OverviewView: React.FC<OverviewViewProps> = ({
  overview,
  onOpenLogin,
  onStartHeadless,
  onTogglePause,
  onClearCache,
  onNavigateGroups
}) => {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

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
                Phiên kết nối Tài khoản Phụ (Facebook Messenger)
              </h2>
              <span
                className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${statusMeta.badgeClass}`}
              >
                {statusMeta.label}
              </span>
            </div>
            <p className="max-w-2xl text-sm leading-relaxed text-slate-600">
              {statusMeta.description}
            </p>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-1 pt-1 text-xs text-slate-500">
              <span>
                Tài khoản nhận diện:{' '}
                <strong className="font-medium text-slate-800">
                  {overview.botName ?? 'Chưa nhận diện (cần đăng nhập)'}
                </strong>
              </span>
              {overview.botSenderKey && (
                <span>
                  Định danh nick phụ:{' '}
                  <code className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-700">
                    {overview.botSenderKey}
                  </code>
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('login', async () => {
                  await onOpenLogin();
                  setFeedback({
                    type: 'success',
                    text: 'Đã mở cửa sổ Chromium đăng nhập trực tiếp trên máy chủ.'
                  });
                })
              }
              className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busyAction === 'login' ? 'Đang mở cửa sổ...' : 'Mở trình duyệt đăng nhập'}
            </button>

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('headless', async () => {
                  await onStartHeadless();
                  setFeedback({
                    type: 'success',
                    text: 'Đã lưu phiên và chuyển sang chế độ theo dõi ngầm (Headless).'
                  });
                })
              }
              className="cursor-pointer rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-medium text-white shadow-xs transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busyAction === 'headless'
                ? 'Đang khởi chạy ngầm...'
                : 'Lưu & Chuyển sang chạy ngầm'}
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
              {overview.activeTabsCount} tab nền đang kết nối trực tiếp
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
              <span className="text-sm text-slate-500">MB (Node Core)</span>
            </div>
            <p className="mt-1.5 text-xs text-slate-500">
              Khuyến nghị tối ưu 1–15 nhóm đồng thời (~80–120 MB/tab Chromium)
            </p>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-500">
            Hỗ trợ treo 24/7 khi ngắt Remote Desktop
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
              Bảo vệ Truy cập VPS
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
              Kết nối trực tiếp trên máy hiện tại (localhost) luôn được miễn hỏi mật khẩu.
            </p>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-500">
            Tự bỏ qua thu hồi của chính nick phụ
          </div>
        </div>
      </section>
    </div>
  );
};
