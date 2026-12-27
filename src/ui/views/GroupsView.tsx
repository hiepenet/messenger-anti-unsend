import React, { useMemo, useState } from 'react';
import type { GroupRecord } from '../../shared/types';
import type { TabStatus } from '../api';

interface GroupsViewProps {
  groups: GroupRecord[];
  tabStatuses: Record<string, TabStatus>;
  onScanGroups: () => Promise<{ discoveredCount?: number; groupCount?: number } | void>;
  onClearUnmonitored?: () => Promise<{ removedCount: number }>;
  onAddManualGroup: (url: string, name?: string) => Promise<void>;
  onToggleGroup: (threadId: string, isMonitored: boolean) => Promise<void>;
  onUpdateGroupFeatures?: (
    threadId: string,
    patch: {
      antiUnsendEnabled?: boolean;
      botCommandsEnabled?: boolean;
      autoTranslateEnabled?: boolean;
    }
  ) => Promise<void>;
}

function renderTabStatusBadge(status: TabStatus | undefined, isMonitored: boolean) {
  const effective: TabStatus = isMonitored ? (status ?? 'off') : 'off';
  switch (effective) {
    case 'listening':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700 ring-1 ring-emerald-600/20">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
          Đang lắng nghe MQTT
        </span>
      );
    case 'loading':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700 ring-1 ring-blue-600/20">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-500" />
          Đang kết nối MQTT...
        </span>
      );
    case 'error':
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-50 px-2.5 py-0.5 text-xs font-medium text-rose-700 ring-1 ring-rose-600/20">
          <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
          Lỗi MQTT
        </span>
      );
    case 'off':
    default:
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-600">
          Tắt
        </span>
      );
  }
}

export const GroupsView: React.FC<GroupsViewProps> = ({
  groups,
  tabStatuses,
  onScanGroups,
  onClearUnmonitored,
  onAddManualGroup,
  onToggleGroup,
  onUpdateGroupFeatures
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'groups_only' | 'monitored' | 'unmonitored'>('all');
  const [manualUrl, setManualUrl] = useState('');
  const [manualName, setManualName] = useState('');
  const [scanning, setScanning] = useState(false);
  const [clearingUnmonitored, setClearingUnmonitored] = useState(false);
  const [addingManual, setAddingManual] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const monitoredCount = useMemo(
    () => groups.filter((g) => g.isMonitored).length,
    [groups]
  );

  const groupsOnlyCount = useMemo(
    () => groups.filter((g) => g.isGroup !== false).length,
    [groups]
  );

  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return groups.filter((g) => {
      if (filterMode === 'groups_only' && g.isGroup === false) return false;
      if (filterMode === 'monitored' && !g.isMonitored) return false;
      if (filterMode === 'unmonitored' && g.isMonitored) return false;
      if (!q) return true;
      return (
        g.name.toLowerCase().includes(q) ||
        g.threadId.toLowerCase().includes(q) ||
        g.threadUrl.toLowerCase().includes(q)
      );
    });
  }, [groups, searchQuery, filterMode]);

  const handleScan = async () => {
    setScanning(true);
    setNotice(null);
    try {
      const summary = await onScanGroups();
      if (summary && typeof summary.discoveredCount === 'number') {
        if (summary.discoveredCount === 0) {
          setNotice({
            type: 'error',
            text: 'Không tìm thấy đoạn chat nào trên Messenger. Hãy kiểm tra Cookie (AppState) còn hiệu lực rồi bấm quét lại.'
          });
        } else {
          const groupNote =
            typeof summary.groupCount === 'number'
              ? ` (trong đó ${summary.groupCount} nhóm chat)`
              : '';
          setNotice({
            type: 'success',
            text: `Đã quét được ${summary.discoveredCount} hội thoại từ Messenger${groupNote}.`
          });
        }
      } else {
        setNotice({ type: 'success', text: 'Đã quét và cập nhật danh sách nhóm từ Messenger.' });
      }
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể quét danh sách nhóm'
      });
    } finally {
      setScanning(false);
    }
  };

  const handleClearUnmonitored = async () => {
    if (!onClearUnmonitored) return;
    setClearingUnmonitored(true);
    setNotice(null);
    try {
      const res = await onClearUnmonitored();
      setNotice({
        type: 'success',
        text: `Đã dọn ${res.removedCount} mục chưa bật theo dõi khỏi danh sách.`
      });
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể dọn danh sách nhóm cũ'
      });
    } finally {
      setClearingUnmonitored(false);
    }
  };

  const handleManualSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualUrl.trim()) return;
    setAddingManual(true);
    setNotice(null);
    try {
      await onAddManualGroup(manualUrl.trim(), manualName.trim() || undefined);
      setManualUrl('');
      setManualName('');
      setNotice({ type: 'success', text: 'Đã thêm nhóm thủ công vào danh sách.' });
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'URL nhóm không hợp lệ'
      });
    } finally {
      setAddingManual(false);
    }
  };

  const handleToggle = async (group: GroupRecord) => {
    setTogglingId(group.threadId);
    setNotice(null);
    try {
      await onToggleGroup(group.threadId, !group.isMonitored);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể cập nhật trạng thái theo dõi nhóm'
      });
    } finally {
      setTogglingId(null);
    }
  };

  const handleToggleFeature = async (
    group: GroupRecord,
    feature: 'antiUnsendEnabled' | 'botCommandsEnabled' | 'autoTranslateEnabled'
  ) => {
    if (!onUpdateGroupFeatures) return;
    setTogglingId(group.threadId);
    setNotice(null);
    try {
      const current =
        feature === 'autoTranslateEnabled'
          ? group.autoTranslateEnabled === true
          : group[feature] !== false;
      await onUpdateGroupFeatures(group.threadId, { [feature]: !current });
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể cập nhật cấu hình tính năng của nhóm'
      });
    } finally {
      setTogglingId(null);
    }
  };

  return (
    <div className="space-y-5">
      {notice && (
        <div
          className={`rounded-lg border px-4 py-3 text-sm ${
            notice.type === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* Search & Scan Toolbar + Manual URL Form */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-1 flex-wrap items-center gap-2.5">
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm tên nhóm hoặc Thread ID..."
              aria-label="Tìm tên nhóm hoặc Thread ID"
              className="w-full sm:w-72 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs">
              {(
                [
                  ['all', `Tất cả (${groups.length})`],
                  ['groups_only', `Chỉ Nhóm chat (${groupsOnlyCount})`],
                  ['monitored', `Đang theo dõi (${monitoredCount})`],
                  ['unmonitored', `Đang tắt (${groups.length - monitoredCount})`]
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setFilterMode(key)}
                  className={`cursor-pointer rounded-md px-2.5 py-1.5 font-medium transition ${
                    filterMode === key
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {onClearUnmonitored && groups.length > monitoredCount && (
              <button
                type="button"
                disabled={clearingUnmonitored || scanning}
                onClick={handleClearUnmonitored}
                className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 shadow-xs transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {clearingUnmonitored ? 'Đang dọn...' : 'Dọn mục chưa bật'}
              </button>
            )}
            <button
              type="button"
              disabled={scanning}
              onClick={handleScan}
              className="cursor-pointer rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white shadow-xs transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {scanning ? 'Đang quét danh sách nhóm...' : 'Quét lại danh sách nhóm'}
            </button>
          </div>
        </div>

        <form
          onSubmit={handleManualSubmit}
          className="flex flex-col gap-2.5 border-t border-slate-100 pt-4 sm:flex-row sm:items-end"
        >
          <div className="flex-1">
            <label
              htmlFor="manual-group-url"
              className="block text-xs font-medium text-slate-600 mb-1"
            >
              Thêm nhóm thủ công bằng URL Messenger (hỗ trợ cả /t/ và /e2ee/t/)
            </label>
            <input
              id="manual-group-url"
              type="url"
              required
              value={manualUrl}
              onChange={(e) => setManualUrl(e.target.value)}
              placeholder="https://www.messenger.com/t/1234567890"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div className="sm:w-56">
            <label
              htmlFor="manual-group-name"
              className="block text-xs font-medium text-slate-600 mb-1"
            >
              Tên gợi nhớ (tùy chọn)
            </label>
            <input
              id="manual-group-name"
              type="text"
              value={manualName}
              onChange={(e) => setManualName(e.target.value)}
              placeholder="Ví dụ: Nhóm Vận Hành"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <button
            type="submit"
            disabled={addingManual || !manualUrl.trim()}
            className="cursor-pointer rounded-lg border border-slate-300 bg-slate-50 px-4 py-2 text-sm font-medium text-slate-800 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {addingManual ? 'Đang thêm...' : 'Thêm nhóm'}
          </button>
        </form>
      </section>

      {/* Groups Table */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        {filteredGroups.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-medium text-slate-700">
              Chưa có nhóm chat nào khớp bộ lọc hiện tại
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Hãy bấm &ldquo;Quét lại danh sách nhóm&rdquo; sau khi đăng nhập hoặc dán URL nhóm ở ô
              trên để thêm thủ công.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                <tr>
                  <th className="w-24 px-4 py-3">Theo dõi</th>
                  <th className="px-4 py-3">Tên nhóm chat</th>
                  <th className="px-4 py-3">Tính năng Bot</th>
                  <th className="px-4 py-3">Thread ID</th>
                  <th className="px-4 py-3">Trạng thái MQTT</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {filteredGroups.map((group) => {
                  const isE2ee = group.threadUrl.includes('/e2ee/');
                  const isBusy = togglingId === group.threadId;
                  return (
                    <tr key={group.threadId} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <input
                          type="checkbox"
                          checked={group.isMonitored}
                          disabled={isBusy}
                          onChange={() => handleToggle(group)}
                          aria-label={`Theo dõi ${group.name}`}
                          className="h-4 w-4 cursor-pointer rounded border-slate-300 text-blue-600 focus:ring-blue-500 disabled:opacity-50"
                        />
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2.5">
                          {group.avatarUrl ? (
                            <img
                              src={group.avatarUrl}
                              alt=""
                              className="h-8 w-8 rounded-full object-cover bg-slate-100"
                            />
                          ) : (
                            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-blue-100 text-xs font-semibold text-blue-700">
                              {group.name.slice(0, 2).toUpperCase()}
                            </div>
                          )}
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-slate-900">{group.name}</span>
                              {group.isGroup === false && (
                                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                                  Chat 1-1
                                </span>
                              )}
                              {isE2ee && (
                                <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
                                  E2EE
                                </span>
                              )}
                            </div>
                            <a
                              href={group.threadUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="text-xs text-slate-500 hover:text-blue-600 hover:underline"
                            >
                              {group.threadUrl}
                            </a>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy || !onUpdateGroupFeatures}
                            onClick={() => handleToggleFeature(group, 'antiUnsendEnabled')}
                            title="Bật/tắt chống thu hồi tin nhắn cho nhóm này"
                            className={`cursor-pointer rounded-full px-2.5 py-0.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
                              group.antiUnsendEnabled !== false
                                ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/20 hover:bg-emerald-100'
                                : 'bg-slate-100 text-slate-500 ring-1 ring-slate-300 hover:bg-slate-200'
                            }`}
                          >
                            {group.antiUnsendEnabled !== false ? '✓ Chống thu hồi' : '✕ Chống thu hồi'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy || !onUpdateGroupFeatures}
                            onClick={() => handleToggleFeature(group, 'botCommandsEnabled')}
                            title="Bật/tắt nhận lệnh @bot trong nhóm này"
                            className={`cursor-pointer rounded-full px-2.5 py-0.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
                              group.botCommandsEnabled !== false
                                ? 'bg-blue-50 text-blue-700 ring-1 ring-blue-600/20 hover:bg-blue-100'
                                : 'bg-slate-100 text-slate-500 ring-1 ring-slate-300 hover:bg-slate-200'
                            }`}
                          >
                            {group.botCommandsEnabled !== false ? '✓ Lệnh Bot' : '✕ Lệnh Bot'}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy || !onUpdateGroupFeatures}
                            onClick={() => handleToggleFeature(group, 'autoTranslateEnabled')}
                            title="Bật/tắt tự động dịch tin nhắn tiếng Trung sang tiếng Việt bằng Gemini API và trả lời trực tiếp"
                            className={`cursor-pointer rounded-full px-2.5 py-0.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${
                              group.autoTranslateEnabled === true
                                ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-600/20 hover:bg-emerald-100'
                                : 'bg-slate-100 text-slate-500 ring-1 ring-slate-300 hover:bg-slate-200'
                            }`}
                          >
                            {group.autoTranslateEnabled === true ? '✓ Dịch Trung→Việt' : '✕ Dịch Trung→Việt'}
                          </button>
                        </div>
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-600 tabular-nums">
                        {group.threadId}
                      </td>
                      <td className="px-4 py-3">
                        {renderTabStatusBadge(tabStatuses[group.threadId], group.isMonitored)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
