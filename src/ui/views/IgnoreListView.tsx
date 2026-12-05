import React, { useMemo, useState } from 'react';
import type {
  GroupRecord,
  IgnoredUserRule,
  IgnoreMatchType,
  RecentSender
} from '../../shared/types';

interface IgnoreListViewProps {
  rules: IgnoredUserRule[];
  recentSenders: RecentSender[];
  groups: GroupRecord[];
  onAddRule: (payload: {
    scopeThreadId: string | null;
    matchType: IgnoreMatchType;
    matchValue: string;
    note?: string;
  }) => Promise<void>;
  onDeleteRule: (id: number) => Promise<void>;
  onRefreshSenders: () => Promise<void>;
}

export const IgnoreListView: React.FC<IgnoreListViewProps> = ({
  rules,
  recentSenders,
  groups,
  onAddRule,
  onDeleteRule,
  onRefreshSenders
}) => {
  const [scopeThreadId, setScopeThreadId] = useState<string>('');
  const [matchType, setMatchType] = useState<IgnoreMatchType>('display_name');
  const [matchValue, setMatchValue] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [quickAddKey, setQuickAddKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  const groupNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of groups) {
      map.set(g.threadId, g.name);
    }
    return map;
  }, [groups]);

  const isSenderAlreadyIgnored = (sender: RecentSender): boolean => {
    const normalizedName = sender.senderName.normalize('NFC').trim().toLowerCase();
    const normalizedKey = sender.senderKey?.normalize('NFC').trim().toLowerCase() ?? null;

    return rules.some((r) => {
      const scopeMatches = r.scopeThreadId === null || r.scopeThreadId === sender.threadId;
      if (!scopeMatches) return false;
      const ruleVal = r.matchValue.normalize('NFC').trim().toLowerCase();
      const resolvedVal = r.resolvedSenderKey?.normalize('NFC').trim().toLowerCase() ?? null;
      if (r.matchType === 'display_name') {
        return ruleVal === normalizedName;
      }
      return (
        normalizedKey !== null &&
        (ruleVal === normalizedKey || (resolvedVal !== null && resolvedVal === normalizedKey))
      );
    });
  };

  const handleManualAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matchValue.trim()) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      await onAddRule({
        scopeThreadId: scopeThreadId || null,
        matchType,
        matchValue: matchValue.trim(),
        note: note.trim()
      });
      setMatchValue('');
      setNote('');
      setFeedback({ type: 'success', text: 'Đã thêm người dùng vào Danh sách bỏ qua.' });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể thêm quy tắc bỏ qua'
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickAdd = async (sender: RecentSender, globalScope: boolean) => {
    const key = `${sender.threadId}:${sender.senderName}:${globalScope ? 'all' : 'grp'}`;
    setQuickAddKey(key);
    setFeedback(null);
    try {
      const preferredType: IgnoreMatchType = sender.senderKey ? 'sender_key' : 'display_name';
      const preferredValue = sender.senderKey || sender.senderName;
      await onAddRule({
        scopeThreadId: globalScope ? null : sender.threadId,
        matchType: preferredType,
        matchValue: preferredValue,
        note: sender.senderKey ? `Tên hiển thị: ${sender.senderName}` : `Từ nhóm ${sender.groupName}`
      });
      setFeedback({
        type: 'success',
        text: `Đã thêm "${sender.senderName}" vào danh sách miễn trừ (${
          globalScope ? 'Tất cả nhóm' : sender.groupName
        }).`
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Thêm nhanh thất bại'
      });
    } finally {
      setQuickAddKey(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-blue-200 bg-blue-50/70 px-4 py-3 text-xs leading-relaxed text-blue-900">
        <strong>Cơ chế miễn trừ tự động:</strong> Tin nhắn do chính <em>nick phụ (bot)</em> thu hồi
        luôn được hệ thống tự động bỏ qua mặc định. Bạn có thể thêm các quản trị viên hoặc thành viên
        được ưu tiên vào danh sách dưới đây để không gửi lại khi họ thu hồi tin nhắn.
      </div>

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

      {/* Manual Add Form */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <h2 className="text-base font-semibold text-slate-900">
          Thêm quy tắc bỏ qua (Ignore Rule)
        </h2>
        <form
          onSubmit={handleManualAdd}
          className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
        >
          <div>
            <label
              htmlFor="ignore-scope"
              className="block text-xs font-medium text-slate-600 mb-1"
            >
              Phạm vi áp dụng
            </label>
            <select
              id="ignore-scope"
              value={scopeThreadId}
              onChange={(e) => setScopeThreadId(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            >
              <option value="">Tất cả các nhóm (Toàn cục)</option>
              {groups.map((g) => (
                <option key={g.threadId} value={g.threadId}>
                  Nhóm: {g.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="ignore-match-type"
              className="block text-xs font-medium text-slate-600 mb-1"
            >
              Kiểu đối chiếu
            </label>
            <select
              id="ignore-match-type"
              value={matchType}
              onChange={(e) => setMatchType(e.target.value as IgnoreMatchType)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            >
              <option value="display_name">Tên hiển thị Messenger (display_name)</option>
              <option value="sender_key">Link Facebook / UID (sender_key)</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="ignore-match-value"
              className="block text-xs font-medium text-slate-600 mb-1"
            >
              {matchType === 'display_name' ? 'Tên hiển thị người gửi' : 'Link cá nhân hoặc UID'}
            </label>
            <input
              id="ignore-match-value"
              type="text"
              required
              value={matchValue}
              onChange={(e) => {
                const nextVal = e.target.value;
                setMatchValue(nextVal);
                const trimmed = nextVal.trim();
                if (
                  matchType === 'display_name' &&
                  (/^[1-9]\d{5,24}$/.test(trimmed) ||
                    /^(?:https?:\/\/)?(?:www\.|m\.|mbasic\.|web\.)?(?:facebook|fb|messenger)\.com\/.+/i.test(
                      trimmed
                    ))
                ) {
                  setMatchType('sender_key');
                }
              }}
              placeholder={
                matchType === 'display_name'
                  ? 'Ví dụ: Nguyễn Văn A'
                  : 'https://www.facebook.com/nguyenhoang.hiep2804'
              }
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>

          <div>
            <label htmlFor="ignore-note" className="block text-xs font-medium text-slate-600 mb-1">
              Ghi chú (tùy chọn)
            </label>
            <div className="flex gap-2">
              <input
                id="ignore-note"
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Trưởng nhóm..."
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
              <button
                type="submit"
                disabled={submitting || !matchValue.trim()}
                className="shrink-0 cursor-pointer rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Thêm
              </button>
            </div>
          </div>
        </form>
      </section>

      {/* 1-Click Quick Add from Recent Senders */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Người vừa nhắn gần đây trong các nhóm theo dõi (Thêm 1 chạm)
            </h3>
            <p className="text-xs text-slate-500">
              Chọn trực tiếp từ người gửi thực tế để không lo gõ sai dấu tiếng Việt hoặc tìm UID thủ
              công.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void onRefreshSenders()}
            className="cursor-pointer rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            Làm mới
          </button>
        </div>

        {recentSenders.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500">
            Chưa có dữ liệu người nhắn gần đây. Khi có thành viên nhắn tin trong nhóm đang theo dõi,
            danh sách gợi ý sẽ xuất hiện tại đây.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                <tr>
                  <th className="px-4 py-2.5">Người gửi</th>
                  <th className="px-4 py-2.5">Nhóm</th>
                  <th className="px-4 py-2.5">Hoạt động gần nhất</th>
                  <th className="px-4 py-2.5 text-right">Thao tác 1 chạm</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {recentSenders.map((sender) => {
                  const alreadyIgnored = isSenderAlreadyIgnored(sender);
                  return (
                    <tr key={`${sender.threadId}:${sender.senderName}`} className="hover:bg-slate-50/70">
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-slate-900">{sender.senderName}</div>
                        {sender.senderKey && (
                          <div className="text-xs text-slate-500 truncate max-w-xs">
                            {sender.senderKey}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-slate-700">{sender.groupName}</td>
                      <td className="px-4 py-2.5 text-xs text-slate-500 tabular-nums">
                        {new Date(sender.lastSeenAt).toLocaleString('vi-VN')}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        {alreadyIgnored ? (
                          <span className="inline-flex rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600">
                            Đã nằm trong danh sách bỏ qua
                          </span>
                        ) : (
                          <div className="inline-flex flex-wrap justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={quickAddKey !== null}
                              onClick={() => handleQuickAdd(sender, false)}
                              className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                            >
                              + Bỏ qua ở nhóm này
                            </button>
                            <button
                              type="button"
                              disabled={quickAddKey !== null}
                              onClick={() => handleQuickAdd(sender, true)}
                              className="cursor-pointer rounded-md bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
                            >
                              + Bỏ qua mọi nhóm
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Active Ignore Rules Table */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="border-b border-slate-200 px-5 py-4">
          <h3 className="text-sm font-semibold text-slate-900">
            Danh sách đang miễn trừ ({rules.length} quy tắc)
          </h3>
        </div>
        {rules.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Chưa có người dùng nào trong danh sách bỏ qua (ngoài chính nick phụ).
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                <tr>
                  <th className="px-4 py-3">Phạm vi</th>
                  <th className="px-4 py-3">Loại khớp</th>
                  <th className="px-4 py-3">Giá trị đối chiếu</th>
                  <th className="px-4 py-3">Ghi chú</th>
                  <th className="px-4 py-3 text-right">Xóa</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rules.map((rule) => (
                  <tr key={rule.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 text-xs">
                      {rule.scopeThreadId === null ? (
                        <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 font-medium text-indigo-700">
                          Tất cả nhóm
                        </span>
                      ) : (
                        <span className="rounded-full bg-slate-100 px-2.5 py-0.5 font-medium text-slate-700">
                          {groupNameMap.get(rule.scopeThreadId) ?? `Nhóm ${rule.scopeThreadId}`}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">
                      {rule.matchType === 'sender_key' ? 'Link / UID' : 'Tên hiển thị'}
                    </td>
                    <td className="px-4 py-3 font-medium text-slate-900 break-all">
                      <div>{rule.matchValue}</div>
                      {rule.resolvedSenderKey && rule.resolvedSenderKey !== rule.matchValue && (
                        <div className="mt-0.5 text-xs font-normal text-emerald-700">
                          UID đã nhận diện: {rule.resolvedSenderKey}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-500">{rule.note || '—'}</td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => void onDeleteRule(rule.id)}
                        className="cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium text-rose-600 hover:bg-rose-50"
                      >
                        Xóa
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
