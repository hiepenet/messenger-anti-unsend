import React, { useEffect, useRef, useState } from 'react';
import type { OverviewData, SaveAppStatePayload, SessionAuthResponse } from '../api';
import type { RuntimeStatus } from '../../shared/types';

interface OverviewViewProps {
  overview: OverviewData | null;
  appStateModalOpen?: boolean;
  onAppStateModalOpenChange?: (open: boolean) => void;
  onSaveAppState: (payload: SaveAppStatePayload) => Promise<SessionAuthResponse>;
  onLoginWithCredentials?: (email: string, password: string) => Promise<SessionAuthResponse>;
  onStartBrowserLogin?: (options?: { freshLogin?: boolean }) => Promise<SessionAuthResponse>;
  onCancelBrowserLogin?: () => Promise<void>;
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
const MAX_COOKIE_FILE_BYTES = 256 * 1024;

type AuthModalTab = 'browser' | 'quick' | 'paste' | 'credentials';

function getBrowserLoginStageText(stage?: OverviewData['browserLoginStage']): string {
  switch (stage) {
    case 'launching':
      return 'Đang mở trình duyệt...';
    case 'waiting_login':
      return 'Đang chờ bạn đăng nhập Facebook / 2FA trên cửa sổ trình duyệt...';
    case 'extracting':
      return 'Đang trích xuất cookie và thông tin trình duyệt...';
    case 'closing':
      return 'Đang đóng trình duyệt và kết nối MQTT...';
    default:
      return 'Đang chờ bạn đăng nhập Facebook / 2FA trên cửa sổ trình duyệt...';
  }
}

function getAvailableAuthTabs(overview: OverviewData | null): Array<{ id: AuthModalTab; label: string }> {
  const tabs: Array<{ id: AuthModalTab; label: string }> = [];
  if (overview?.canUseLocalBrowserLogin === true) {
    tabs.push({ id: 'browser', label: 'Trình duyệt thật (Khuyên dùng)' });
  }
  tabs.push(
    { id: 'quick', label: 'Nhập nhanh (c_user & xs)' },
    { id: 'paste', label: 'Dán Cookie / Tải tệp' }
  );
  if (overview?.allowCredentialLogin === true) {
    tabs.push({ id: 'credentials', label: 'Tài khoản & Mật khẩu' });
  }
  return tabs;
}

async function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === 'function') {
    return file.text();
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('Không thể đọc nội dung tệp Cookie.'));
    reader.readAsText(file);
  });
}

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
        label: 'Đang chờ đăng nhập trình duyệt',
        description:
          'Cửa sổ trình duyệt đăng nhập Facebook đang mở. Hoàn tất đăng nhập (bao gồm 2FA/checkpoint nếu có) để hệ thống tự lấy cookie và chuyển sang kết nối MQTT.',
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
          'Bấm "Kết nối tài khoản Facebook" để nhập nhanh c_user & xs, dán/tải tệp Cookie hoặc đăng nhập trực tiếp, hoặc bấm "Kết nối lại MQTT" nếu đã lưu sẵn Cookie.',
        badgeClass: 'bg-slate-100 text-slate-700 ring-1 ring-slate-500/20'
      };
  }
}

export const OverviewView: React.FC<OverviewViewProps> = ({
  overview,
  appStateModalOpen: controlledModalOpen,
  onAppStateModalOpenChange,
  onSaveAppState,
  onLoginWithCredentials,
  onStartBrowserLogin,
  onCancelBrowserLogin,
  onClearAppState,
  onStartHeadless,
  onTogglePause,
  onClearCache,
  onNavigateGroups
}) => {
  const availableAuthTabs = getAvailableAuthTabs(overview);
  const defaultAuthTab: AuthModalTab =
    overview?.canUseLocalBrowserLogin === true ? 'browser' : 'quick';

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );
  const [internalModalOpen, setInternalModalOpen] = useState(false);
  const [authModalTab, setAuthModalTab] = useState<AuthModalTab>(defaultAuthTab);
  const [quickCUser, setQuickCUser] = useState('');
  const [quickXs, setQuickXs] = useState('');
  const [quickDatr, setQuickDatr] = useState('');
  const [quickSb, setQuickSb] = useState('');
  const [appStateInput, setAppStateInput] = useState('');
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [credEmail, setCredEmail] = useState('');
  const [credPassword, setCredPassword] = useState('');
  const [freshBrowserLogin, setFreshBrowserLogin] = useState(false);
  const [appStateError, setAppStateError] = useState<string | null>(null);
  const [savingAppState, setSavingAppState] = useState(false);
  const [cancellingBrowserLogin, setCancellingBrowserLogin] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const wasModalOpenRef = useRef(false);

  const isModalControlled = controlledModalOpen !== undefined;
  const appStateModalOpen = isModalControlled ? controlledModalOpen : internalModalOpen;
  const activeAuthTab: AuthModalTab = availableAuthTabs.some((t) => t.id === authModalTab)
    ? authModalTab
    : defaultAuthTab;

  const resetAuthModalFields = () => {
    setQuickCUser('');
    setQuickXs('');
    setQuickDatr('');
    setQuickSb('');
    setAppStateInput('');
    setUploadedFileName(null);
    setCredEmail('');
    setCredPassword('');
    setFreshBrowserLogin(false);
    setAppStateError(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  useEffect(() => {
    if (!appStateModalOpen) {
      resetAuthModalFields();
      setAuthModalTab(defaultAuthTab);
    } else if (!wasModalOpenRef.current) {
      setAppStateError(null);
      setAuthModalTab(defaultAuthTab);
    }
    wasModalOpenRef.current = appStateModalOpen;
  }, [appStateModalOpen, defaultAuthTab]);

  const setAppStateModalOpen = (open: boolean) => {
    if (!open) {
      resetAuthModalFields();
    } else {
      setAppStateError(null);
      setAuthModalTab(defaultAuthTab);
    }
    if (!isModalControlled) {
      setInternalModalOpen(open);
    }
    onAppStateModalOpenChange?.(open);
  };

  const handleCancelBrowserLoginClick = async () => {
    if (!onCancelBrowserLogin || cancellingBrowserLogin) return;
    setCancellingBrowserLogin(true);
    setAppStateError(null);
    setFeedback(null);
    try {
      await onCancelBrowserLogin();
      setFeedback({
        type: 'success',
        text: 'Đã huỷ phiên đăng nhập trình duyệt.'
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Không thể huỷ phiên đăng nhập trình duyệt.';
      if (appStateModalOpen) {
        setAppStateError(msg);
      } else {
        setFeedback({ type: 'error', text: msg });
      }
    } finally {
      setCancellingBrowserLogin(false);
    }
  };

  const handleSelectAuthTab = (tab: AuthModalTab) => {
    if (savingAppState) return;
    setAuthModalTab(tab);
    setAppStateError(null);
  };

  const handleCookieFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setAppStateError(null);
    if (file.size > MAX_COOKIE_FILE_BYTES) {
      setUploadedFileName(null);
      setAppStateError(
        'Tệp Cookie vượt quá giới hạn 256 KB. Vui lòng chọn đúng tệp .json hoặc .txt xuất từ trình duyệt.'
      );
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      return;
    }

    try {
      const content = await readFileAsText(file);
      if (!content.trim()) {
        setUploadedFileName(null);
        setAppStateError('Tệp Cookie trống. Vui lòng kiểm tra lại nội dung tệp.');
        return;
      }
      setAppStateInput(content);
      setUploadedFileName(file.name);
    } catch (err) {
      setUploadedFileName(null);
      setAppStateError(
        err instanceof Error ? err.message : 'Không thể đọc nội dung tệp Cookie đã chọn.'
      );
    } finally {
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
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

  const handleAuthModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (activeAuthTab === 'browser') {
      if (!onStartBrowserLogin) {
        setAppStateError('Máy chủ chưa bật tính năng đăng nhập bằng trình duyệt cục bộ.');
        return;
      }

      setSavingAppState(true);
      setAppStateError(null);
      setFeedback(null);
      try {
        const res = await onStartBrowserLogin({ freshLogin: freshBrowserLogin });
        if (!res.ok) {
          const detailSuffix = res.lastError ? ` (Chi tiết: ${res.lastError})` : '';
          setAppStateError(
            res.lastError
              ? `Đăng nhập bằng trình duyệt chưa hoàn tất.${detailSuffix}`
              : 'Phiên đăng nhập bằng trình duyệt đã bị huỷ hoặc chưa hoàn tất.'
          );
          return;
        }

        resetAuthModalFields();
        setAppStateModalOpen(false);
        setFeedback({
          type: 'success',
          text: res.botName
            ? `Đã lấy cookie từ trình duyệt và kết nối MQTT thành công (${res.botName}).`
            : 'Đã lấy cookie từ trình duyệt và kết nối Messenger MQTT thành công.'
        });
      } catch (err) {
        setAppStateError(
          err instanceof Error
            ? err.message
            : 'Không thể mở trình duyệt đăng nhập Facebook.'
        );
      } finally {
        setSavingAppState(false);
      }
      return;
    }

    if (activeAuthTab === 'quick') {
      const cUser = quickCUser.trim();
      const xs = quickXs.trim();
      if (!cUser || !xs) {
        setAppStateError('Vui lòng nhập đầy đủ cả c_user (UID số) và xs.');
        return;
      }

      const datr = quickDatr.trim();
      const sb = quickSb.trim();
      setSavingAppState(true);
      setAppStateError(null);
      setFeedback(null);
      try {
        const res = await onSaveAppState({
          quickCookies: {
            cUser,
            xs,
            ...(datr ? { datr } : {}),
            ...(sb ? { sb } : {})
          }
        });
        if (!res.ok) {
          const detailSuffix = res.lastError ? ` (Chi tiết: ${res.lastError})` : '';
          setAppStateError(
            res.status === 'AUTH_REQUIRED'
              ? `Facebook từ chối Cookie này hoặc tài khoản đang bị checkpoint. Hãy kiểm tra lại trên trình duyệt rồi lấy c_user & xs mới.${detailSuffix}`
              : `Không thể kết nối Messenger MQTT bằng Cookie này.${detailSuffix}`
          );
          return;
        }

        resetAuthModalFields();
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
      return;
    }

    if (activeAuthTab === 'paste') {
      const trimmed = appStateInput.trim();
      if (!trimmed) {
        setAppStateError(
          'Vui lòng dán dữ liệu Cookie (JSON, Base64, Cookie header hoặc cookies.txt) hoặc tải tệp.'
        );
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

        resetAuthModalFields();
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
      return;
    }

    // Tab 3: Facebook credentials (trim email only, NEVER trim password)
    const email = credEmail.trim();
    if (!email || credPassword.length === 0) {
      setAppStateError('Vui lòng nhập đầy đủ Email/SĐT và mật khẩu Facebook.');
      return;
    }
    if (!onLoginWithCredentials) {
      setAppStateError('Máy chủ chưa bật tính năng đăng nhập bằng tài khoản/mật khẩu.');
      return;
    }

    setSavingAppState(true);
    setAppStateError(null);
    setFeedback(null);
    try {
      const res = await onLoginWithCredentials(email, credPassword);
      if (!res.ok) {
        const detailSuffix = res.lastError ? ` (Chi tiết: ${res.lastError})` : '';
        setAppStateError(
          `Đăng nhập Facebook không thành công. Hãy kiểm tra lại thông tin hoặc chuyển sang tab Cookie.${detailSuffix}`
        );
        return;
      }

      resetAuthModalFields();
      setAppStateModalOpen(false);
      setFeedback({
        type: 'success',
        text: res.botName
          ? `Đã đăng nhập Facebook và kết nối MQTT thành công (${res.botName}).`
          : 'Đã đăng nhập Facebook và kết nối Messenger MQTT thành công.'
      });
    } catch (err) {
      setAppStateError(err instanceof Error ? err.message : 'Đăng nhập Facebook thất bại');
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
            {overview.status === 'LOGIN_OPEN' && (
              <div
                role="status"
                className="mt-2 flex flex-col gap-2.5 rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-3 text-xs text-blue-950 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex items-center gap-2.5">
                  <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-blue-600" />
                  <div>
                    <p className="font-semibold text-blue-900">
                      Đang đăng nhập Facebook qua trình duyệt
                    </p>
                    <p className="mt-0.5 text-blue-800">
                      {getBrowserLoginStageText(overview.browserLoginStage)}
                    </p>
                  </div>
                </div>
                {onCancelBrowserLogin && (
                  <button
                    type="button"
                    disabled={cancellingBrowserLogin}
                    onClick={() => {
                      void handleCancelBrowserLoginClick();
                    }}
                    className="shrink-0 cursor-pointer rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-xs font-semibold text-rose-700 transition hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {cancellingBrowserLogin ? 'Đang huỷ...' : 'Huỷ đăng nhập'}
                  </button>
                )}
              </div>
            )}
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
                setAppStateModalOpen(true);
              }}
              className="cursor-pointer rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-medium text-white shadow-xs transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Kết nối tài khoản Facebook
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

      {/* 3-Tab Facebook Authentication Modal */}
      {appStateModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="appstate-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs"
        >
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-slate-200 bg-white p-6 shadow-xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 id="appstate-modal-title" className="text-lg font-semibold text-slate-900">
                  Kết nối tài khoản phụ Facebook
                </h3>
                <p className="mt-1 text-xs text-slate-600">
                  Chọn phương thức phù hợp nhất: nhập nhanh <code>c_user</code> &amp;{' '}
                  <code>xs</code>, dán/tải tệp Cookie đa định dạng, hoặc đăng nhập bằng tài khoản
                  &amp; mật khẩu.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAppStateModalOpen(false)}
                disabled={savingAppState}
                aria-label="Đóng hộp thoại kết nối Facebook"
                className="cursor-pointer rounded-lg px-2 py-1 text-sm text-slate-500 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
              >
                &times;
              </button>
            </div>

            {/* Dynamic Auth Tab Switcher */}
            <div
              role="tablist"
              aria-label="Phương thức kết nối Facebook"
              className={`grid grid-cols-1 gap-1.5 rounded-xl border border-slate-200 bg-slate-100/80 p-1 ${
                availableAuthTabs.length === 4
                  ? 'sm:grid-cols-4'
                  : availableAuthTabs.length === 3
                    ? 'sm:grid-cols-3'
                    : 'sm:grid-cols-2'
              }`}
            >
              {availableAuthTabs.map((tab) => {
                const isSelected = activeAuthTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    id={`auth-tab-${tab.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    aria-controls={`auth-panel-${tab.id}`}
                    disabled={savingAppState}
                    onClick={() => handleSelectAuthTab(tab.id)}
                    className={`cursor-pointer rounded-lg px-3 py-2 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-60 ${
                      isSelected
                        ? 'bg-white text-blue-700 shadow-xs ring-1 ring-slate-200/80'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {appStateError && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs leading-relaxed text-rose-700"
              >
                {appStateError}
              </div>
            )}

            <form
              onSubmit={handleAuthModalSubmit}
              className="space-y-4"
              role="tabpanel"
              id={`auth-panel-${activeAuthTab}`}
              aria-labelledby={`auth-tab-${activeAuthTab}`}
            >
              {activeAuthTab === 'browser' && (
                <div className="space-y-4">
                  <div className="rounded-xl border border-blue-200 bg-blue-50/70 p-4 text-xs leading-relaxed text-blue-950 space-y-2">
                    <p className="font-semibold text-blue-900">
                      Đăng nhập an toàn bằng trình duyệt thật trên máy
                    </p>
                    <p>
                      Mở Google Chrome (hoặc Microsoft Edge) thật trên máy này để đăng nhập Facebook
                      (hỗ trợ 2FA/checkpoint). Sau khi lấy cookie xong, trình duyệt tự đóng để tiết
                      kiệm RAM và chạy MQTT trên cùng IP nhà.
                    </p>
                  </div>

                  <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700 hover:bg-slate-100/80">
                    <input
                      type="checkbox"
                      checked={freshBrowserLogin}
                      disabled={savingAppState || overview.status === 'LOGIN_OPEN'}
                      onChange={(e) => setFreshBrowserLogin(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    <span>
                      <span className="font-semibold text-slate-900">
                        Đổi tài khoản khác (mở trang đăng nhập trống)
                      </span>
                      <span className="mt-0.5 block text-slate-500">
                        Xoá phiên Facebook cũ trong profile trình duyệt của app trước khi mở để bạn
                        tự chọn tài khoản muốn đăng nhập.
                      </span>
                    </span>
                  </label>

                  {(overview.status === 'LOGIN_OPEN' || savingAppState) && (
                    <div
                      role="status"
                      className="flex flex-col gap-3 rounded-xl border border-blue-300 bg-blue-50 px-4 py-3 text-xs text-blue-950 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-blue-600" />
                        <span className="font-medium">
                          {getBrowserLoginStageText(
                            overview.browserLoginStage ??
                              (savingAppState ? 'launching' : null)
                          )}
                        </span>
                      </div>
                      {onCancelBrowserLogin && (
                        <button
                          type="button"
                          disabled={cancellingBrowserLogin}
                          onClick={() => {
                            void handleCancelBrowserLoginClick();
                          }}
                          className="shrink-0 cursor-pointer rounded-lg border border-rose-300 bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {cancellingBrowserLogin ? 'Đang huỷ...' : 'Huỷ'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {activeAuthTab === 'quick' && (
                <div className="space-y-4">
                  <ol className="space-y-1.5 rounded-xl border border-blue-200 bg-blue-50/70 p-4 text-xs leading-relaxed text-blue-950">
                    <li>
                      <strong>Bước 1:</strong> Mở <code>https://www.facebook.com</code> đã đăng nhập
                      tài khoản phụ, nhấn <strong>F12</strong> &rarr; <strong>Application</strong>{' '}
                      &rarr; <strong>Cookies</strong> &rarr; <code>https://www.facebook.com</code>.
                    </li>
                    <li>
                      <strong>Bước 2:</strong> Sao chép giá trị (cột <em>Value</em>) của 2 dòng{' '}
                      <code>c_user</code> và <code>xs</code> dán vào bên dưới (có thể điền thêm{' '}
                      <code>datr</code> và <code>sb</code> để phiên ổn định hơn).
                    </li>
                    <li>
                      <strong>Bước 3:</strong> Bấm{' '}
                      <strong>&ldquo;Lưu &amp; Kết nối MQTT&rdquo;</strong>. Cookie sẽ được lưu kín
                      trong CSDL và không hiển thị lại ra giao diện.
                    </li>
                  </ol>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="quick-c-user-input"
                        className="mb-1 block text-xs font-medium text-slate-700"
                      >
                        c_user (UID số) <span className="text-rose-600">*</span>
                      </label>
                      <input
                        id="quick-c-user-input"
                        type="text"
                        required
                        autoComplete="off"
                        value={quickCUser}
                        onChange={(e) => setQuickCUser(e.target.value)}
                        placeholder="100012345678901"
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="quick-xs-input"
                        className="mb-1 block text-xs font-medium text-slate-700"
                      >
                        xs <span className="text-rose-600">*</span>
                      </label>
                      <input
                        id="quick-xs-input"
                        type="text"
                        required
                        autoComplete="off"
                        value={quickXs}
                        onChange={(e) => setQuickXs(e.target.value)}
                        placeholder="44%3A..."
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="quick-datr-input"
                        className="mb-1 block text-xs font-medium text-slate-700"
                      >
                        datr <span className="font-normal text-slate-400">(tùy chọn)</span>
                      </label>
                      <input
                        id="quick-datr-input"
                        type="text"
                        autoComplete="off"
                        value={quickDatr}
                        onChange={(e) => setQuickDatr(e.target.value)}
                        placeholder="Tùy chọn (tăng ổn định)"
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="quick-sb-input"
                        className="mb-1 block text-xs font-medium text-slate-700"
                      >
                        sb <span className="font-normal text-slate-400">(tùy chọn)</span>
                      </label>
                      <input
                        id="quick-sb-input"
                        type="text"
                        autoComplete="off"
                        value={quickSb}
                        onChange={(e) => setQuickSb(e.target.value)}
                        placeholder="Tùy chọn (tăng ổn định)"
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                      />
                    </div>
                  </div>
                </div>
              )}

              {activeAuthTab === 'paste' && (
                <div className="space-y-3.5">
                  <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 text-xs text-slate-700 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="font-semibold text-slate-800">
                          Tải nhanh từ tệp Cookie (.json hoặc .txt)
                        </p>
                        <p className="mt-0.5 text-[11px] text-slate-500">
                          Hỗ trợ tệp xuất từ Cookie-Editor, C3C FbState, Netscape{' '}
                          <code>cookies.txt</code> hoặc chuỗi <code>Cookie:</code> (tối đa 256 KB).
                        </p>
                      </div>
                      <label
                        htmlFor="cookie-file-upload"
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 shadow-2xs transition hover:bg-slate-100"
                      >
                        Chọn tệp (.json / .txt)
                      </label>
                      <input
                        ref={fileInputRef}
                        id="cookie-file-upload"
                        type="file"
                        accept=".json,.txt"
                        disabled={savingAppState}
                        onChange={(e) => {
                          void handleCookieFileChange(e);
                        }}
                        className="sr-only"
                      />
                    </div>
                    {uploadedFileName && (
                      <p className="inline-flex items-center gap-1.5 rounded-md bg-emerald-50 px-2.5 py-1 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-600/15">
                        Đã nạp tệp: <code>{uploadedFileName}</code>
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="appstate-json-input"
                      className="mb-1.5 block text-xs font-medium text-slate-700"
                    >
                      Dữ liệu Cookie đa định dạng (Cookie-Editor JSON, C3C FbState, Base64, chuỗi{' '}
                      <code>c_user=...; xs=...</code> hoặc Netscape <code>cookies.txt</code>)
                    </label>
                    <textarea
                      id="appstate-json-input"
                      rows={6}
                      required
                      value={appStateInput}
                      onChange={(e) => setAppStateInput(e.target.value)}
                      placeholder={'Cookie: c_user=1000...; xs=44%3A...; datr=...\nhoặc [{"name":"c_user","value":"1000..."}, ...]'}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                    />
                  </div>
                </div>
              )}

              {activeAuthTab === 'credentials' && (
                <div className="space-y-4">
                  <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs leading-relaxed text-amber-950 space-y-1">
                    <p className="font-semibold text-amber-900">
                      Lưu ý quan trọng về bảo mật &amp; 2FA / checkpoint
                    </p>
                    <p>
                      Đăng nhập trực tiếp từ IP máy chủ (như Render) dễ bị Facebook chặn{' '}
                      <strong>checkpoint</strong> hoặc từ chối nếu tài khoản đang bật{' '}
                      <strong>2FA</strong>. Nếu tài khoản bật 2FA hoặc đăng nhập bị lỗi, vui lòng
                      chuyển sang tab <strong>Nhập nhanh (c_user &amp; xs)</strong> hoặc{' '}
                      <strong>Dán Cookie / Tải tệp</strong>.
                    </p>
                    <p className="text-amber-800">
                      Hệ thống chỉ lấy và lưu <strong>Cookie phiên</strong> sau khi đăng nhập thành
                      công — <strong>không bao giờ lưu mật khẩu</strong> vào cơ sở dữ liệu hay nhật
                      ký.
                    </p>
                  </div>

                  <div className="space-y-3">
                    <div>
                      <label
                        htmlFor="fb-cred-email-input"
                        className="mb-1 block text-xs font-medium text-slate-700"
                      >
                        Email hoặc SĐT Facebook <span className="text-rose-600">*</span>
                      </label>
                      <input
                        id="fb-cred-email-input"
                        type="text"
                        required
                        autoComplete="off"
                        value={credEmail}
                        onChange={(e) => setCredEmail(e.target.value)}
                        placeholder="email@example.com hoặc số điện thoại"
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="fb-cred-password-input"
                        className="mb-1 block text-xs font-medium text-slate-700"
                      >
                        Mật khẩu <span className="text-rose-600">*</span>
                      </label>
                      <input
                        id="fb-cred-password-input"
                        type="password"
                        required
                        autoComplete="off"
                        value={credPassword}
                        onChange={(e) => setCredPassword(e.target.value)}
                        placeholder="Nhập mật khẩu tài khoản phụ..."
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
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
                  disabled={
                    savingAppState ||
                    (activeAuthTab === 'browser'
                      ? !onStartBrowserLogin || overview.status === 'LOGIN_OPEN'
                      : activeAuthTab === 'quick'
                        ? !quickCUser.trim() || !quickXs.trim()
                        : activeAuthTab === 'paste'
                          ? !appStateInput.trim()
                          : !credEmail.trim() || credPassword.length === 0)
                  }
                  className="cursor-pointer rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white shadow-xs transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {savingAppState
                    ? activeAuthTab === 'browser'
                      ? 'Đang mở trình duyệt...'
                      : activeAuthTab === 'credentials'
                        ? 'Đang đăng nhập Facebook...'
                        : 'Đang lưu & Kết nối MQTT...'
                    : activeAuthTab === 'browser'
                      ? 'Mở trình duyệt đăng nhập'
                      : activeAuthTab === 'credentials'
                        ? 'Đăng nhập & Kết nối MQTT'
                        : 'Lưu & Kết nối MQTT'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
