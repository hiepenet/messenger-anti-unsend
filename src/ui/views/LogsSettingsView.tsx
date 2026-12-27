import React, { useEffect, useState } from 'react';
import type {
  AppSettings,
  GeminiApiKeySource,
  UnsendAction,
  UnsendLogEntry
} from '../../shared/types';
import { setSavedAdminToken } from '../api';

interface LogsSettingsViewProps {
  logs: UnsendLogEntry[];
  settings: AppSettings | null;
  hasAdminPassword: boolean;
  hasGeminiApiKey?: boolean;
  geminiApiKeySource?: GeminiApiKeySource;
  onRefreshLogs: () => Promise<void>;
  onSaveSettings: (
    patch: Partial<AppSettings> & {
      clearAdminPassword?: boolean;
      geminiApiKey?: string;
      clearGeminiApiKey?: boolean;
    }
  ) => Promise<{
    settings: AppSettings;
    hasAdminPassword: boolean;
    hasGeminiApiKey?: boolean;
    geminiApiKeySource?: GeminiApiKeySource;
    requiresRestartForRemoteBind?: boolean;
  }>;
}

function renderActionPill(action: UnsendAction) {
  switch (action) {
    case 'RESENT':
      return (
        <span className="inline-flex rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700 ring-1 ring-emerald-600/20">
          Đã gửi lại
        </span>
      );
    case 'IGNORED':
      return (
        <span className="inline-flex rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
          Đã bỏ qua (Ignore)
        </span>
      );
    case 'FAILED':
      return (
        <span className="inline-flex rounded-full bg-rose-50 px-2.5 py-0.5 text-xs font-medium text-rose-700 ring-1 ring-rose-600/20">
          Gửi thất bại
        </span>
      );
  }
}

const DEFAULT_EVENT_TEMPLATE =
  '📢 [THÔNG BÁO SỰ KIỆN]\n👤 Người tạo: {{creator}}\n🕒 Thời gian: {{time}}\n📌 {{content}}';
const DEFAULT_TRANSLATE_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_TRANSLATE_TEMPLATE = '{{translation}}';

export const LogsSettingsView: React.FC<LogsSettingsViewProps> = ({
  logs,
  settings,
  hasAdminPassword,
  hasGeminiApiKey,
  geminiApiKeySource,
  onRefreshLogs,
  onSaveSettings
}) => {
  const [actionFilter, setActionFilter] = useState<'ALL' | UnsendAction>('ALL');
  const [resendTemplate, setResendTemplate] = useState('[{{sender}}] vừa thu hồi: {{content}}');
  const [cacheTtlHours, setCacheTtlHours] = useState(24);
  const [maxCacheSizeMb, setMaxCacheSizeMb] = useState(2048);
  const [runOnStartup, setRunOnStartup] = useState(false);
  const [eventCommandsEnabled, setEventCommandsEnabled] = useState(true);
  const [eventTemplate, setEventTemplate] = useState(DEFAULT_EVENT_TEMPLATE);
  const [eventInterGroupDelayMs, setEventInterGroupDelayMs] = useState(2500);
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [showGeminiKey, setShowGeminiKey] = useState(false);
  const [translateModel, setTranslateModel] = useState(DEFAULT_TRANSLATE_MODEL);
  const [translateContextCount, setTranslateContextCount] = useState(10);
  const [translateTemplate, setTranslateTemplate] = useState(DEFAULT_TRANSLATE_TEMPLATE);
  const [adminPassword, setAdminPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const effectiveGeminiKeySource: GeminiApiKeySource =
    geminiApiKeySource ?? (hasGeminiApiKey ? 'db' : 'none');

  useEffect(() => {
    if (settings) {
      setResendTemplate(settings.resendTemplate);
      setCacheTtlHours(settings.cacheTtlHours);
      setMaxCacheSizeMb(settings.maxCacheSizeMb);
      setRunOnStartup(settings.runOnStartup);
      setEventCommandsEnabled(settings.eventCommandsEnabled ?? true);
      setEventTemplate(settings.eventTemplate || DEFAULT_EVENT_TEMPLATE);
      setEventInterGroupDelayMs(settings.eventInterGroupDelayMs ?? 2500);
      setTranslateModel(settings.translateModel || DEFAULT_TRANSLATE_MODEL);
      setTranslateContextCount(
        typeof settings.translateContextCount === 'number'
          ? settings.translateContextCount
          : 10
      );
      setTranslateTemplate(settings.translateTemplate || DEFAULT_TRANSLATE_TEMPLATE);
      setGeminiApiKey('');
      setAdminPassword('');
    }
  }, [settings]);

  const filteredLogs = logs.filter((entry) =>
    actionFilter === 'ALL' ? true : entry.actionTaken === actionFilter
  );

  const previewText = resendTemplate
    .replace(/\{\{\s*sender\s*\}\}/g, 'Nguyễn Văn A')
    .replace(/\{\{\s*content\s*\}\}/g, 'Nội dung tin nhắn vừa thu hồi');

  const effectiveEventTemplate = eventTemplate.trim() ? eventTemplate : DEFAULT_EVENT_TEMPLATE;
  const hasCreatorVar = /\{\{\s*creator\s*\}\}/.test(effectiveEventTemplate);
  const hasTitleVar = /\{\{\s*title\s*\}\}/.test(effectiveEventTemplate);
  const sampleEventTitle = 'Họp tổng kết tuần';
  const sampleEventContent = 'Tổng kết tiến độ dự án cùng toàn đội';
  const renderedEventBody = hasTitleVar
    ? sampleEventContent
    : `${sampleEventTitle}\n${sampleEventContent}`;
  let eventPreviewText = effectiveEventTemplate
    .replace(/\{\{\s*creator\s*\}\}/g, () => 'Nguyễn Hoàng Hiệp')
    .replace(/\{\{\s*time\s*\}\}/g, () => '20:00 10/12/2027')
    .replace(/\{\{\s*title\s*\}\}/g, () => sampleEventTitle)
    .replace(/\{\{\s*content\s*\}\}/g, () => renderedEventBody);
  if (!hasCreatorVar) {
    eventPreviewText += '\n👤 Người tạo: Nguyễn Hoàng Hiệp';
  }

  const effectiveTranslateTemplate = translateTemplate.trim()
    ? translateTemplate
    : DEFAULT_TRANSLATE_TEMPLATE;
  const translatePreviewText = effectiveTranslateTemplate
    .replace(/\{\{\s*translation\s*\}\}/g, () => 'Xin chào, hôm nay cuộc họp bắt đầu lúc 8 giờ.')
    .replace(/\{\{\s*sender\s*\}\}/g, () => 'Trần Minh');

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveFeedback(null);
    try {
      const trimmedNewPass = adminPassword.trim();
      const trimmedGeminiKey = geminiApiKey.trim();
      const clampedDelay = Number.isFinite(eventInterGroupDelayMs)
        ? Math.min(15000, Math.max(1000, Math.round(eventInterGroupDelayMs)))
        : 2500;
      const clampedContextCount = Number.isFinite(translateContextCount)
        ? Math.min(20, Math.max(0, Math.round(translateContextCount)))
        : 10;
      const effectiveModel = translateModel.trim() || DEFAULT_TRANSLATE_MODEL;
      const updated = await onSaveSettings({
        resendTemplate,
        cacheTtlHours,
        maxCacheSizeMb,
        runOnStartup,
        eventCommandsEnabled,
        eventTemplate,
        eventInterGroupDelayMs: clampedDelay,
        translateModel: effectiveModel,
        translateContextCount: clampedContextCount,
        translateTemplate: effectiveTranslateTemplate,
        ...(trimmedGeminiKey ? { geminiApiKey: trimmedGeminiKey } : {}),
        ...(trimmedNewPass ? { adminPassword: trimmedNewPass } : {})
      });
      if (trimmedGeminiKey) {
        setGeminiApiKey('');
      }
      if (trimmedNewPass) {
        setSavedAdminToken(trimmedNewPass);
        setAdminPassword('');
      }
      setSaveFeedback({
        type: 'success',
        text: updated.requiresRestartForRemoteBind
          ? 'Đã lưu cài đặt và bật mật khẩu quản trị từ xa. Hãy khởi động lại ứng dụng để mở cổng truy cập qua IP VPS.'
          : 'Đã lưu cấu hình hệ thống thành công.'
      });
    } catch (err) {
      setSaveFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Lưu cài đặt thất bại'
      });
    } finally {
      setSaving(false);
    }
  };

  const handleClearGeminiKey = async () => {
    setSaving(true);
    setSaveFeedback(null);
    try {
      await onSaveSettings({ clearGeminiApiKey: true });
      setGeminiApiKey('');
      setSaveFeedback({
        type: 'success',
        text: 'Đã xóa Gemini API Key khỏi cơ sở dữ liệu.'
      });
    } catch (err) {
      setSaveFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể xóa Gemini API Key'
      });
    } finally {
      setSaving(false);
    }
  };

  const handleClearPassword = async () => {
    setSaving(true);
    setSaveFeedback(null);
    try {
      await onSaveSettings({ clearAdminPassword: true });
      setSavedAdminToken('');
      setAdminPassword('');
      setSaveFeedback({
        type: 'success',
        text: 'Đã tắt mật khẩu quản trị từ xa (chỉ truy cập nội bộ 127.0.0.1).'
      });
    } catch (err) {
      setSaveFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể tắt mật khẩu quản trị'
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
      {/* Left 7 cols: Live Unsend Logs */}
      <section className="xl:col-span-7 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs flex flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Nhật ký Phát hiện Thu hồi ({filteredLogs.length})
            </h2>
            <p className="text-xs text-slate-500">
              Tự động cập nhật thời gian thực qua WebSocket khi có thành viên thu hồi tin nhắn.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <select
              aria-label="Lọc trạng thái nhật ký"
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value as 'ALL' | UnsendAction)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700"
            >
              <option value="ALL">Tất cả hành động</option>
              <option value="RESENT">Đã gửi lại</option>
              <option value="IGNORED">Đã bỏ qua</option>
              <option value="FAILED">Thất bại</option>
            </select>
            <button
              type="button"
              onClick={() => void onRefreshLogs()}
              className="cursor-pointer rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Làm mới
            </button>
          </div>
        </div>

        {filteredLogs.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">
            Chưa ghi nhận sự kiện thu hồi tin nhắn nào.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                <tr>
                  <th className="px-4 py-3">Thời gian</th>
                  <th className="px-4 py-3">Nhóm &amp; Người thu hồi</th>
                  <th className="px-4 py-3">Nội dung khôi phục</th>
                  <th className="px-4 py-3">Kết quả</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredLogs.map((entry) => (
                  <tr key={entry.id} className="hover:bg-slate-50/70 align-top">
                    <td className="px-4 py-3 text-xs whitespace-nowrap text-slate-500 tabular-nums">
                      {new Date(entry.detectedAt).toLocaleString('vi-VN')}
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-900">{entry.senderName}</div>
                      <div className="text-xs text-slate-500">{entry.groupName}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="whitespace-pre-wrap break-words text-xs text-slate-800 max-w-sm">
                        {entry.textContent || <span className="italic text-slate-400">(Không có văn bản)</span>}
                      </div>
                      {entry.mediaCount > 0 && (
                        <span className="mt-1 inline-block rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700">
                          Đính kèm {entry.mediaCount} tệp media
                        </span>
                      )}
                      {entry.errorMessage && (
                        <div className="mt-1 text-xs text-rose-600">{entry.errorMessage}</div>
                      )}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      {renderActionPill(entry.actionTaken)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Right 5 cols: System Settings */}
      <section className="xl:col-span-5 rounded-xl border border-slate-200 bg-white p-5 shadow-xs h-fit">
        <h2 className="text-base font-semibold text-slate-900">Cài đặt Hệ thống &amp; VPS</h2>
        <p className="mt-1 text-xs text-slate-500">
          Tùy chỉnh mẫu tin gửi lại, giới hạn dọn Cache tự động và bảo mật truy cập từ xa.
        </p>

        {saveFeedback && (
          <div
            className={`mt-4 rounded-lg border px-3.5 py-2.5 text-xs ${
              saveFeedback.type === 'success'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-rose-200 bg-rose-50 text-rose-800'
            }`}
          >
            {saveFeedback.text}
          </div>
        )}

        <form onSubmit={handleSave} className="mt-4 space-y-4">
          <div>
            <label
              htmlFor="setting-template"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              Mẫu câu gửi lại vào nhóm
            </label>
            <input
              id="setting-template"
              type="text"
              required
              value={resendTemplate}
              onChange={(e) => setResendTemplate(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              Biến hỗ trợ: <code>{'{{sender}}'}</code> (tên người thu hồi),{' '}
              <code>{'{{content}}'}</code> (nội dung gốc).
            </p>
            <div className="mt-1.5 rounded-md bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700 border border-slate-200">
              Xem trước: <span className="font-medium">{previewText}</span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="setting-ttl"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Thời gian giữ Cache (giờ)
              </label>
              <input
                id="setting-ttl"
                type="number"
                min={1}
                max={720}
                value={cacheTtlHours}
                onChange={(e) => setCacheTtlHours(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 tabular-nums focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </div>

            <div>
              <label
                htmlFor="setting-max-cache"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Giới hạn Cache tối đa (MB)
              </label>
              <input
                id="setting-max-cache"
                type="number"
                min={64}
                max={102400}
                value={maxCacheSizeMb}
                onChange={(e) => setMaxCacheSizeMb(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 tabular-nums focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="setting-admin-pass"
              className="block text-xs font-medium text-slate-700 mb-1"
            >
              Mật khẩu quản trị Web UI từ xa (Windows VPS)
            </label>
            <div className="flex gap-2">
              <input
                id="setting-admin-pass"
                type={showPassword ? 'text' : 'password'}
                value={adminPassword}
                onChange={(e) => setAdminPassword(e.target.value)}
                placeholder={
                  hasAdminPassword
                    ? 'Đang bật — nhập mật khẩu mới nếu muốn thay đổi'
                    : 'Để trống nếu chỉ dùng trực tiếp trên máy này'
                }
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                className="shrink-0 cursor-pointer rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100"
              >
                {showPassword ? 'Ẩn' : 'Hiện'}
              </button>
            </div>
            {hasAdminPassword && (
              <div className="mt-1.5 flex items-center justify-between text-[11px] text-emerald-700">
                <span>Mật khẩu quản trị từ xa đang được bảo vệ (ẩn vì lý do bảo mật).</span>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleClearPassword()}
                  className="cursor-pointer font-medium text-rose-600 hover:underline disabled:opacity-50"
                >
                  Tắt mật khẩu
                </button>
              </div>
            )}
            <p className="mt-1 text-[11px] text-slate-500">
              Khi đặt mật khẩu, truy cập qua IP VPS từ máy khác sẽ yêu cầu xác thực; truy cập nội bộ
              127.0.0.1 vẫn mở thẳng không cần nhập.
            </p>
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
            <input
              type="checkbox"
              checked={runOnStartup}
              onChange={(e) => setRunOnStartup(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            <span className="text-xs text-slate-700">
              <strong className="block font-semibold text-slate-900">
                Tự khởi động cùng Windows
              </strong>
              Đăng ký khóa khởi động trong HKCU Run để công cụ tự chạy lại khi Windows hoặc VPS khởi
              động lại.
            </span>
          </label>

          {/* Event Bot Settings */}
          <div className="space-y-4 border-t border-slate-200 pt-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Cài đặt Bot Sự kiện &amp; Thông báo
              </h3>
              <p className="text-[11px] text-slate-500">
                Điều chỉnh lệnh chat tạo lịch, mẫu tin thông báo sự kiện và độ trễ phát hàng loạt.
              </p>
            </div>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
              <input
                id="setting-event-commands"
                type="checkbox"
                checked={eventCommandsEnabled}
                onChange={(e) => setEventCommandsEnabled(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span className="text-xs text-slate-700">
                <strong className="block font-semibold text-slate-900">
                  Cho phép thành viên tạo sự kiện qua lệnh @TênBot /event trong nhóm
                </strong>
                Khi tắt, bot chỉ nhận sự kiện tạo từ giao diện Dashboard này.
              </span>
            </label>

            <div>
              <label
                htmlFor="setting-event-template"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Mẫu tin nhắn thông báo sự kiện
              </label>
              <textarea
                id="setting-event-template"
                rows={4}
                required
                value={eventTemplate}
                onChange={(e) => setEventTemplate(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Biến hỗ trợ: <code>{'{{creator}}'}</code> (tên người tạo),{' '}
                <code>{'{{time}}'}</code> (thời gian UTC+7), <code>{'{{title}}'}</code> (tiêu đề),{' '}
                <code>{'{{content}}'}</code> (nội dung).
              </p>
              <div className="mt-1.5 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-700 border border-slate-200">
                <div className="mb-1 text-[11px] font-medium text-slate-500">
                  Xem trước thông báo mẫu:
                </div>
                <div className="whitespace-pre-wrap break-words font-medium text-slate-800">
                  {eventPreviewText}
                </div>
              </div>
            </div>

            <div>
              <label
                htmlFor="setting-event-delay"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Độ trễ giữa các nhóm khi phát thông báo (ms)
              </label>
              <input
                id="setting-event-delay"
                type="number"
                min={1000}
                max={15000}
                step={100}
                value={eventInterGroupDelayMs}
                onChange={(e) => setEventInterGroupDelayMs(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 tabular-nums focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Giới hạn hợp lệ: 1000 – 15000 ms (khuyến nghị 2500 ms để tránh spam Messenger).
              </p>
            </div>
          </div>

          {/* Gemini Chinese→Vietnamese Auto-Translate Settings */}
          <div className="space-y-4 border-t border-slate-200 pt-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Tự động dịch tiếng Trung (Gemini API)
                </h3>
                <p className="text-[11px] text-slate-500">
                  Cấu hình API key, model và mẫu tin trả lời khi bật dịch tự động trên từng nhóm.
                </p>
              </div>
              {effectiveGeminiKeySource === 'db' && (
                <span className="inline-flex rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-600/20">
                  Đã lưu trong DB
                </span>
              )}
              {effectiveGeminiKeySource === 'env' && (
                <span className="inline-flex rounded-full bg-blue-50 px-2.5 py-0.5 text-[11px] font-medium text-blue-700 ring-1 ring-blue-600/20">
                  Từ biến môi trường
                </span>
              )}
              {effectiveGeminiKeySource === 'none' && (
                <span className="inline-flex rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-600/20">
                  Chưa cấu hình
                </span>
              )}
            </div>

            <div>
              <label
                htmlFor="setting-gemini-key"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Gemini API Key
              </label>
              <div className="flex gap-2">
                <input
                  id="setting-gemini-key"
                  type={showGeminiKey ? 'text' : 'password'}
                  value={geminiApiKey}
                  onChange={(e) => setGeminiApiKey(e.target.value)}
                  placeholder={
                    effectiveGeminiKeySource === 'db'
                      ? 'Đã lưu key trong DB — nhập key mới để thay thế'
                      : effectiveGeminiKeySource === 'env'
                        ? 'Đang dùng GEMINI_API_KEY từ môi trường — nhập để ghi đè vào DB'
                        : 'Nhập Gemini API Key (AIza...)'
                  }
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
                <button
                  type="button"
                  onClick={() => setShowGeminiKey((prev) => !prev)}
                  className="shrink-0 cursor-pointer rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  {showGeminiKey ? 'Ẩn' : 'Hiện'}
                </button>
              </div>
              {effectiveGeminiKeySource === 'db' && (
                <div className="mt-1.5 flex items-center justify-between text-[11px] text-emerald-700">
                  <span>API Key đang được lưu bảo mật trong cơ sở dữ liệu.</span>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleClearGeminiKey()}
                    className="cursor-pointer font-medium text-rose-600 hover:underline disabled:opacity-50"
                  >
                    Xóa key trong DB
                  </button>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="setting-translate-model"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  Model Gemini
                </label>
                <input
                  id="setting-translate-model"
                  type="text"
                  value={translateModel}
                  onChange={(e) => setTranslateModel(e.target.value)}
                  placeholder="gemini-3.5-flash-lite hoặc gemini-3.6-flash"
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              <div>
                <label
                  htmlFor="setting-translate-context"
                  className="block text-xs font-medium text-slate-700 mb-1"
                >
                  Số tin ngữ cảnh
                </label>
                <input
                  id="setting-translate-context"
                  type="number"
                  min={0}
                  max={20}
                  value={translateContextCount}
                  onChange={(e) => setTranslateContextCount(Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 tabular-nums focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="setting-translate-template"
                className="block text-xs font-medium text-slate-700 mb-1"
              >
                Mẫu tin trả lời dịch
              </label>
              <textarea
                id="setting-translate-template"
                rows={2}
                required
                value={translateTemplate}
                onChange={(e) => setTranslateTemplate(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Biến hỗ trợ: <code>{'{{translation}}'}</code> (bản dịch tiếng Việt),{' '}
                <code>{'{{sender}}'}</code> (tên người gửi).
              </p>
              <div className="mt-1.5 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-700 border border-slate-200">
                <div className="mb-1 text-[11px] font-medium text-slate-500">
                  Xem trước bản dịch mẫu:
                </div>
                <div className="whitespace-pre-wrap break-words font-medium text-slate-800">
                  {translatePreviewText}
                </div>
              </div>
            </div>
          </div>

          <button
            type="submit"
            disabled={saving}
            className="w-full cursor-pointer rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white shadow-xs transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? 'Đang lưu cài đặt...' : 'Lưu cài đặt'}
          </button>
        </form>
      </section>
    </div>
  );
};
