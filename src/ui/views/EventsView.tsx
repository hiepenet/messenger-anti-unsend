import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  EventAttachment,
  EventDeliveryKind,
  EventDeliveryLog,
  EventDeliveryStatus,
  EventRecurrence,
  EventStatus,
  EventTargetScope,
  GroupRecord,
  ScheduledEvent
} from '../../shared/types';
import type {
  CreateEventRequest,
  EventSendResult,
  EventUploadPayload,
  UpdateEventRequest
} from '../api';

const UTC7_OFFSET_MS = 7 * 60 * 60 * 1000;
const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_EVENT_ATTACHMENTS = 3;

type SendMode = 'once' | 'recurring' | 'immediate';
type RecurringCadence = 'daily' | 'weekly' | 'monthly';

interface PendingUploadItem extends EventUploadPayload {
  id: string;
  fileSize: number;
}

interface EventsViewProps {
  events: ScheduledEvent[];
  deliveries: EventDeliveryLog[];
  groups: GroupRecord[];
  botName: string | null;
  onRefresh: () => Promise<void>;
  onCreateEvent: (payload: CreateEventRequest) => Promise<{
    event: ScheduledEvent;
    sendResult?: EventSendResult;
  }>;
  onUpdateEvent: (
    id: number,
    payload: UpdateEventRequest
  ) => Promise<{ event: ScheduledEvent }>;
  onToggleEvent: (id: number, enabled: boolean) => Promise<{ event: ScheduledEvent }>;
  onSendEventNow: (id: number) => Promise<{
    ok: boolean;
    result: EventSendResult;
    event: ScheduledEvent | null;
  }>;
  onDeleteEvent: (id: number) => Promise<void>;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function epochMsToDatetimeLocalUtc7(epochMs: number): string {
  const d = new Date(epochMs + UTC7_OFFSET_MS);
  const yyyy = d.getUTCFullYear();
  const mm = pad2(d.getUTCMonth() + 1);
  const dd = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  const mi = pad2(d.getUTCMinutes());
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}`;
}

export function datetimeLocalUtc7ToEpochMs(value: string): number | null {
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return probe.getTime() - UTC7_OFFSET_MS;
}

function formatDateTimeUtc7(epochMs: number): string {
  const d = new Date(epochMs + UTC7_OFFSET_MS);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} ${pad2(d.getUTCDate())}/${pad2(
    d.getUTCMonth() + 1
  )}/${d.getUTCFullYear()}`;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error(`Không thể đọc tệp "${file.name}"`));
      }
    };
    reader.onerror = () => {
      reject(new Error(`Không thể đọc tệp "${file.name}"`));
    };
    reader.readAsDataURL(file);
  });
}

function getDefaultEventAtLocal(): string {
  return epochMsToDatetimeLocalUtc7(Date.now() + 60 * 60 * 1000);
}

function renderEventStatusBadge(status: EventStatus) {
  switch (status) {
    case 'scheduled':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700 ring-1 ring-blue-600/20">
          <span className="h-1.5 w-1.5 rounded-full bg-blue-500" />
          Chờ gửi
        </span>
      );
    case 'running':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-800 ring-1 ring-amber-600/20">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
          Đang gửi
        </span>
      );
    case 'completed':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700 ring-1 ring-emerald-600/20">
          Đã gửi
        </span>
      );
    case 'paused':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-600">
          Tạm tắt
        </span>
      );
    case 'failed':
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2.5 py-0.5 text-xs font-medium text-rose-700 ring-1 ring-rose-600/20">
          Lỗi
        </span>
      );
  }
}

function renderDeliveryKindLabel(kind: EventDeliveryKind): string {
  switch (kind) {
    case 'main':
      return 'Thông báo chính';
    case 'reminder':
      return 'Nhắc trước';
    case 'manual':
      return 'Gửi ngay';
  }
}

function renderDeliveryStatusBadge(status: EventDeliveryStatus) {
  switch (status) {
    case 'SENT':
      return (
        <span className="inline-flex rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 ring-1 ring-emerald-600/20">
          SENT
        </span>
      );
    case 'FAILED':
      return (
        <span className="inline-flex rounded-full bg-rose-50 px-2.5 py-0.5 text-xs font-semibold text-rose-700 ring-1 ring-rose-600/20">
          FAILED
        </span>
      );
    case 'SKIPPED_MISSED':
      return (
        <span className="inline-flex rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-800 ring-1 ring-amber-600/20">
          SKIPPED_MISSED
        </span>
      );
  }
}

function getRecurrenceLabel(recurrence: EventRecurrence): string {
  switch (recurrence) {
    case 'once':
      return '1 lần';
    case 'daily':
      return 'Hàng ngày';
    case 'weekly':
      return 'Hàng tuần';
    case 'monthly':
      return 'Hàng tháng';
  }
}

export const EventsView: React.FC<EventsViewProps> = ({
  events,
  deliveries,
  groups,
  botName,
  onRefresh,
  onCreateEvent,
  onUpdateEvent,
  onToggleEvent,
  onSendEventNow,
  onDeleteEvent
}) => {
  const defaultCreatorName = botName?.trim() || 'Quản trị viên';
  const formSectionRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [editingEventId, setEditingEventId] = useState<number | null>(null);
  const [creatorName, setCreatorName] = useState(defaultCreatorName);
  const [creatorTouched, setCreatorTouched] = useState(false);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [sendMode, setSendMode] = useState<SendMode>('once');
  const [recurringCadence, setRecurringCadence] = useState<RecurringCadence>('daily');
  const [eventAtInput, setEventAtInput] = useState(getDefaultEventAtLocal);
  const [remindBeforeMinutes, setRemindBeforeMinutes] = useState<number | null>(null);
  const [targetScope, setTargetScope] = useState<EventTargetScope>('all_monitored');
  const [selectedThreadIds, setSelectedThreadIds] = useState<string[]>([]);
  const [editingEnabled, setEditingEnabled] = useState(true);
  const [keptAttachments, setKeptAttachments] = useState<EventAttachment[]>([]);
  const [pendingUploads, setPendingUploads] = useState<PendingUploadItem[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [busyEventId, setBusyEventId] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  useEffect(() => {
    if (!creatorTouched && editingEventId === null) {
      setCreatorName(botName?.trim() || 'Quản trị viên');
    }
  }, [botName, creatorTouched, editingEventId]);

  const monitoredCount = useMemo(
    () => groups.filter((g) => g.isMonitored).length,
    [groups]
  );

  const groupNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of groups) {
      map.set(group.threadId, group.name);
    }
    return map;
  }, [groups]);

  const totalAttachmentCount = keptAttachments.length + pendingUploads.length;
  const totalAttachmentBytes =
    keptAttachments.reduce((sum, att) => sum + att.fileSize, 0) +
    pendingUploads.reduce((sum, item) => sum + item.fileSize, 0);
  const mentionLabel = botName?.trim() ? `@${botName.trim()}` : '@TênBot';
  const isImmediateMode = editingEventId === null && sendMode === 'immediate';

  const resetForm = () => {
    setEditingEventId(null);
    setCreatorTouched(false);
    setCreatorName(botName?.trim() || 'Quản trị viên');
    setTitle('');
    setContent('');
    setSendMode('once');
    setRecurringCadence('daily');
    setEventAtInput(getDefaultEventAtLocal());
    setRemindBeforeMinutes(null);
    setTargetScope('all_monitored');
    setSelectedThreadIds([]);
    setEditingEnabled(true);
    setKeptAttachments([]);
    setPendingUploads([]);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleFileSelection = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;

    const files = Array.from(fileList);
    e.target.value = '';
    setFeedback(null);

    if (totalAttachmentCount + files.length > MAX_EVENT_ATTACHMENTS) {
      setFeedback({
        type: 'error',
        text: `Mỗi sự kiện chỉ hỗ trợ tối đa ${MAX_EVENT_ATTACHMENTS} tệp đính kèm.`
      });
      return;
    }

    for (const file of files) {
      if (file.size === 0) {
        setFeedback({
          type: 'error',
          text: `Tệp "${file.name}" đang rỗng (0 byte), không thể đính kèm.`
        });
        return;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        setFeedback({
          type: 'error',
          text: `Tệp "${file.name}" (${formatFileSize(file.size)}) vượt quá giới hạn tối đa 2 MB mỗi tệp.`
        });
        return;
      }
    }

    const incomingBytes = files.reduce((sum, file) => sum + file.size, 0);
    if (totalAttachmentBytes + incomingBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      setFeedback({
        type: 'error',
        text: `Tổng dung lượng tệp đính kèm (${formatFileSize(
          totalAttachmentBytes + incomingBytes
        )}) vượt quá giới hạn tối đa 4 MB mỗi sự kiện.`
      });
      return;
    }

    try {
      const encoded = await Promise.all(
        files.map(async (file, idx) => ({
          id: `${Date.now()}-${idx}-${file.name}`,
          fileName: file.name,
          fileSize: file.size,
          base64Data: await readFileAsDataUrl(file)
        }))
      );
      setPendingUploads((prev) => [...prev, ...encoded]);
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể đọc tệp đính kèm'
      });
    }
  };

  const toggleThreadSelection = (threadId: string) => {
    setSelectedThreadIds((prev) =>
      prev.includes(threadId) ? prev.filter((id) => id !== threadId) : [...prev, threadId]
    );
  };

  const handleStartEdit = (event: ScheduledEvent) => {
    setEditingEventId(event.id);
    setCreatorTouched(true);
    setCreatorName(event.creatorName);
    setTitle(event.title);
    setContent(event.content);
    if (event.recurrence === 'once') {
      setSendMode('once');
    } else {
      setSendMode('recurring');
      setRecurringCadence(event.recurrence);
    }
    setEventAtInput(epochMsToDatetimeLocalUtc7(event.nextRunAt ?? event.eventAt));
    setRemindBeforeMinutes(event.remindBeforeMinutes);
    setTargetScope(event.targetScope);
    setSelectedThreadIds([...event.targetThreadIds]);
    setEditingEnabled(event.status !== 'paused');
    setKeptAttachments([...event.attachments]);
    setPendingUploads([]);
    setFeedback(null);
    formSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    const trimmedCreator = creatorName.trim();
    const trimmedContent = content.trim();
    if (!trimmedCreator) {
      setFeedback({ type: 'error', text: 'Vui lòng nhập tên người tạo sự kiện.' });
      return;
    }
    if (!trimmedContent) {
      setFeedback({ type: 'error', text: 'Vui lòng nhập nội dung thông báo sự kiện.' });
      return;
    }
    if (targetScope === 'specific' && selectedThreadIds.length === 0) {
      setFeedback({ type: 'error', text: 'Vui lòng chọn ít nhất một nhóm nhận thông báo.' });
      return;
    }

    const recurrence: EventRecurrence = sendMode === 'recurring' ? recurringCadence : 'once';
    let parsedEventAt: number | undefined;
    if (!isImmediateMode) {
      const ts = datetimeLocalUtc7ToEpochMs(eventAtInput);
      if (ts === null) {
        setFeedback({ type: 'error', text: 'Thời gian diễn ra sự kiện không hợp lệ.' });
        return;
      }
      parsedEventAt = ts;
    }

    const uploadsPayload: EventUploadPayload[] = pendingUploads.map(
      ({ fileName, base64Data }) => ({
        fileName,
        base64Data
      })
    );

    setSubmitting(true);
    try {
      if (editingEventId !== null) {
        await onUpdateEvent(editingEventId, {
          title: title.trim(),
          content: trimmedContent,
          creatorName: trimmedCreator,
          targetScope,
          targetThreadIds: targetScope === 'specific' ? selectedThreadIds : [],
          recurrence,
          eventAt: parsedEventAt,
          remindBeforeMinutes,
          enabled: editingEnabled,
          keepAttachmentPaths: keptAttachments.map((att) => att.filePath),
          uploads: uploadsPayload
        });
        const updatedId = editingEventId;
        resetForm();
        setFeedback({
          type: 'success',
          text: `Đã cập nhật sự kiện #${updatedId} thành công.`
        });
      } else {
        const res = await onCreateEvent({
          title: title.trim(),
          content: trimmedContent,
          creatorName: trimmedCreator,
          targetScope,
          targetThreadIds: targetScope === 'specific' ? selectedThreadIds : [],
          recurrence,
          ...(parsedEventAt !== undefined ? { eventAt: parsedEventAt } : {}),
          remindBeforeMinutes: isImmediateMode ? null : remindBeforeMinutes,
          sendImmediately: isImmediateMode,
          ...(uploadsPayload.length > 0 ? { uploads: uploadsPayload } : {})
        });

        resetForm();
        if (isImmediateMode && res.sendResult) {
          if (res.sendResult.ok) {
            setFeedback({
              type: 'success',
              text: `Đã phát thông báo sự kiện #${res.event.id} tới ${res.sendResult.sentCount} nhóm thành công.${
                res.sendResult.failedCount > 0
                  ? ` (${res.sendResult.failedCount} nhóm thất bại)`
                  : ''
              }`
            });
          } else {
            setFeedback({
              type: 'error',
              text:
                res.sendResult.error ||
                `Đã tạo sự kiện #${res.event.id} nhưng gửi thông báo thất bại.`
            });
          }
        } else {
          setFeedback({
            type: 'success',
            text: `Đã tạo lịch sự kiện #${res.event.id} thành công.`
          });
        }
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể lưu sự kiện'
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSendNow = async (event: ScheduledEvent) => {
    setBusyEventId(event.id);
    setFeedback(null);
    try {
      const res = await onSendEventNow(event.id);
      if (res.ok) {
        setFeedback({
          type: 'success',
          text: `Đã gửi ngay sự kiện #${event.id} tới ${res.result.sentCount} nhóm.${
            res.result.failedCount > 0 ? ` (${res.result.failedCount} nhóm lỗi)` : ''
          }`
        });
      } else {
        setFeedback({
          type: 'error',
          text: res.result.error || `Gửi ngay sự kiện #${event.id} thất bại.`
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể gửi thông báo ngay'
      });
    } finally {
      setBusyEventId(null);
    }
  };

  const handleToggle = async (event: ScheduledEvent) => {
    setBusyEventId(event.id);
    setFeedback(null);
    try {
      const nextEnabled = !event.enabled;
      await onToggleEvent(event.id, nextEnabled);
      setFeedback({
        type: 'success',
        text: nextEnabled
          ? `Đã bật lại sự kiện #${event.id}.`
          : `Đã tạm tắt sự kiện #${event.id}.`
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể đổi trạng thái sự kiện'
      });
    } finally {
      setBusyEventId(null);
    }
  };

  const handleDelete = async (event: ScheduledEvent) => {
    setBusyEventId(event.id);
    setFeedback(null);
    try {
      await onDeleteEvent(event.id);
      if (editingEventId === event.id) {
        resetForm();
      }
      setFeedback({
        type: 'success',
        text: `Đã xóa sự kiện #${event.id} và tệp đính kèm liên quan.`
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể xóa sự kiện'
      });
    } finally {
      setBusyEventId(null);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không thể làm mới danh sách sự kiện'
      });
    } finally {
      setRefreshing(false);
    }
  };

  const describeTarget = (event: ScheduledEvent): string => {
    if (event.targetScope === 'all_monitored') {
      return `Tất cả nhóm đang theo dõi (${monitoredCount} nhóm)`;
    }
    if (event.targetThreadIds.length === 0) {
      return 'Chưa chọn nhóm đích';
    }
    return event.targetThreadIds.map((id) => groupNameMap.get(id) ?? `Nhóm ${id}`).join(', ');
  };

  return (
    <div className="space-y-6">
      {feedback && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-3 text-sm ${
            feedback.type === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* Section 1: Create / Edit Event Form + Chat Command Cheat Sheet */}
      <section
        ref={formSectionRef}
        className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              {editingEventId !== null
                ? `Chỉnh sửa Sự kiện #${editingEventId}`
                : 'Tạo Sự kiện & Thông báo nhóm'}
            </h2>
            <p className="text-xs text-slate-500">
              Hẹn giờ phát thông báo tự động hoặc gửi ngay kèm ảnh/tệp tới các nhóm Messenger. Mọi
              thông báo đều gắn rõ tên người tạo.
            </p>
          </div>
          {editingEventId !== null && (
            <button
              type="button"
              onClick={resetForm}
              className="cursor-pointer rounded-lg border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Hủy sửa &amp; Tạo mới
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
          <form onSubmit={handleSubmit} className="xl:col-span-8 space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="event-creator-name"
                  className="mb-1 block text-xs font-medium text-slate-700"
                >
                  Người tạo sự kiện <span className="text-rose-500">*</span>
                </label>
                <input
                  id="event-creator-name"
                  type="text"
                  required
                  value={creatorName}
                  onChange={(e) => {
                    setCreatorTouched(true);
                    setCreatorName(e.target.value);
                  }}
                  placeholder="Ví dụ: Nguyễn Hoàng Hiệp"
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              <div>
                <label
                  htmlFor="event-title"
                  className="mb-1 block text-xs font-medium text-slate-700"
                >
                  Tiêu đề sự kiện (tùy chọn)
                </label>
                <input
                  id="event-title"
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Ví dụ: Họp tổng kết tuần"
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="event-content"
                className="mb-1 block text-xs font-medium text-slate-700"
              >
                Nội dung thông báo <span className="text-rose-500">*</span>
              </label>
              <textarea
                id="event-content"
                rows={4}
                required
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder="Nhập nội dung chi tiết thông báo hoặc đường dẫn cuộc họp..."
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </div>

            {/* Attachments Picker */}
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label
                  htmlFor="event-attachments"
                  className="block text-xs font-medium text-slate-700"
                >
                  Ảnh / Tệp đính kèm — Tối đa 3 tệp, &le; 2 MB/tệp (tổng &le; 4 MB, lưu bền trên
                  SQLite Cloud)
                </label>
                <span className="text-[11px] text-slate-500 tabular-nums">
                  {totalAttachmentCount}/{MAX_EVENT_ATTACHMENTS} tệp (
                  {formatFileSize(totalAttachmentBytes)} / 4 MB)
                </span>
              </div>
              <input
                ref={fileInputRef}
                id="event-attachments"
                type="file"
                multiple
                disabled={totalAttachmentCount >= MAX_EVENT_ATTACHMENTS}
                onChange={handleFileSelection}
                className="block w-full cursor-pointer rounded-lg border border-dashed border-slate-300 bg-slate-50/70 px-3 py-2 text-xs text-slate-600 file:mr-3 file:cursor-pointer file:rounded-md file:border-0 file:bg-blue-50 file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-blue-700 hover:file:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-50"
              />

              {(keptAttachments.length > 0 || pendingUploads.length > 0) && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {keptAttachments.map((att) => (
                    <span
                      key={att.filePath}
                      className="inline-flex items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs text-blue-800"
                    >
                      <span className="max-w-[180px] truncate font-medium">{att.originalName}</span>
                      <span className="text-[11px] text-blue-600">
                        ({formatFileSize(att.fileSize)})
                      </span>
                      <button
                        type="button"
                        aria-label={`Gỡ tệp ${att.originalName}`}
                        onClick={() =>
                          setKeptAttachments((prev) =>
                            prev.filter((item) => item.filePath !== att.filePath)
                          )
                        }
                        className="ml-0.5 cursor-pointer rounded-full px-1 text-blue-700 hover:bg-blue-200/70"
                      >
                        &times;
                      </button>
                    </span>
                  ))}

                  {pendingUploads.map((item) => (
                    <span
                      key={item.id}
                      className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs text-emerald-800"
                    >
                      <span className="max-w-[180px] truncate font-medium">{item.fileName}</span>
                      <span className="text-[11px] text-emerald-700">
                        ({formatFileSize(item.fileSize)})
                      </span>
                      <button
                        type="button"
                        aria-label={`Gỡ tệp ${item.fileName}`}
                        onClick={() =>
                          setPendingUploads((prev) => prev.filter((u) => u.id !== item.id))
                        }
                        className="ml-0.5 cursor-pointer rounded-full px-1 text-emerald-700 hover:bg-emerald-200/70"
                      >
                        &times;
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Send Mode */}
            <div className="space-y-2.5">
              <span className="block text-xs font-medium text-slate-700">Chế độ gửi</span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <label
                  className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition ${
                    sendMode === 'once'
                      ? 'border-blue-500 bg-blue-50 text-blue-800'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <input
                    type="radio"
                    name="event-send-mode"
                    checked={sendMode === 'once'}
                    onChange={() => setSendMode('once')}
                    className="text-blue-600 focus:ring-blue-500"
                  />
                  <span>Hẹn giờ 1 lần</span>
                </label>

                <label
                  className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition ${
                    sendMode === 'recurring'
                      ? 'border-blue-500 bg-blue-50 text-blue-800'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <input
                    type="radio"
                    name="event-send-mode"
                    checked={sendMode === 'recurring'}
                    onChange={() => setSendMode('recurring')}
                    className="text-blue-600 focus:ring-blue-500"
                  />
                  <span>Lặp định kỳ</span>
                </label>

                {editingEventId === null && (
                  <label
                    className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition ${
                      sendMode === 'immediate'
                        ? 'border-emerald-500 bg-emerald-50 text-emerald-800'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <input
                      type="radio"
                      name="event-send-mode"
                      checked={sendMode === 'immediate'}
                      onChange={() => setSendMode('immediate')}
                      className="text-emerald-600 focus:ring-emerald-500"
                    />
                    <span>Gửi thông báo ngay lập tức</span>
                  </label>
                )}
              </div>

              {sendMode === 'recurring' && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                  <label
                    htmlFor="event-recurrence-cadence"
                    className="text-xs font-medium text-slate-700"
                  >
                    Chu kỳ lặp lại:
                  </label>
                  <select
                    id="event-recurrence-cadence"
                    value={recurringCadence}
                    onChange={(e) => setRecurringCadence(e.target.value as RecurringCadence)}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 focus:border-blue-500 focus:outline-none"
                  >
                    <option value="daily">Hàng ngày (daily)</option>
                    <option value="weekly">Hàng tuần (weekly)</option>
                    <option value="monthly">Hàng tháng (monthly)</option>
                  </select>
                </div>
              )}
            </div>

            {/* Schedule Time + Advance Reminder */}
            {!isImmediateMode && (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="event-datetime"
                    className="mb-1 block text-xs font-medium text-slate-700"
                  >
                    Thời gian diễn ra (UTC+7 Giờ Việt Nam) <span className="text-rose-500">*</span>
                  </label>
                  <input
                    id="event-datetime"
                    type="datetime-local"
                    required
                    value={eventAtInput}
                    onChange={(e) => setEventAtInput(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 tabular-nums focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                </div>

                <div>
                  <label
                    htmlFor="event-remind-before"
                    className="mb-1 block text-xs font-medium text-slate-700"
                  >
                    Nhắc trước
                  </label>
                  <select
                    id="event-remind-before"
                    value={remindBeforeMinutes === null ? '' : String(remindBeforeMinutes)}
                    onChange={(e) =>
                      setRemindBeforeMinutes(e.target.value ? Number(e.target.value) : null)
                    }
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  >
                    <option value="">Không nhắc</option>
                    <option value="15">15 phút</option>
                    <option value="30">30 phút</option>
                    <option value="60">1 giờ</option>
                    {remindBeforeMinutes !== null &&
                      ![15, 30, 60].includes(remindBeforeMinutes) && (
                        <option value={String(remindBeforeMinutes)}>
                          {remindBeforeMinutes} phút
                        </option>
                      )}
                  </select>
                </div>
              </div>
            )}

            {/* Target Group Scope */}
            <div className="space-y-2.5">
              <span className="block text-xs font-medium text-slate-700">Nhóm nhận thông báo</span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label
                  className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition ${
                    targetScope === 'all_monitored'
                      ? 'border-blue-500 bg-blue-50 text-blue-800'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <input
                    type="radio"
                    name="event-target-scope"
                    checked={targetScope === 'all_monitored'}
                    onChange={() => setTargetScope('all_monitored')}
                    className="text-blue-600 focus:ring-blue-500"
                  />
                  <span>Tất cả nhóm đang theo dõi ({monitoredCount} nhóm)</span>
                </label>

                <label
                  className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium transition ${
                    targetScope === 'specific'
                      ? 'border-blue-500 bg-blue-50 text-blue-800'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <input
                    type="radio"
                    name="event-target-scope"
                    checked={targetScope === 'specific'}
                    onChange={() => setTargetScope('specific')}
                    className="text-blue-600 focus:ring-blue-500"
                  />
                  <span>Chọn nhóm cụ thể ({selectedThreadIds.length} đã chọn)</span>
                </label>
              </div>

              {targetScope === 'specific' && (
                <div className="max-h-48 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50/70 divide-y divide-slate-200/70">
                  {groups.length === 0 ? (
                    <div className="p-4 text-center text-xs text-slate-500">
                      Chưa có nhóm nào trong danh sách. Hãy quét hoặc thêm nhóm thủ công ở tab Quản
                      lý Nhóm chat.
                    </div>
                  ) : (
                    groups.map((group) => {
                      const checked = selectedThreadIds.includes(group.threadId);
                      return (
                        <label
                          key={group.threadId}
                          className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-white"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleThreadSelection(group.threadId)}
                              className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                            />
                            <span className="truncate font-medium text-slate-800">
                              {group.name}
                            </span>
                            <span className="shrink-0 font-mono text-[11px] text-slate-400">
                              {group.threadId}
                            </span>
                          </div>
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                              group.isMonitored
                                ? 'bg-emerald-50 text-emerald-700'
                                : 'bg-slate-200/70 text-slate-600'
                            }`}
                          >
                            {group.isMonitored ? 'Đang theo dõi' : 'Chỉ gửi khi đến lịch'}
                          </span>
                        </label>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              {editingEventId !== null && (
                <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700">
                  <input
                    type="checkbox"
                    checked={editingEnabled}
                    onChange={(e) => setEditingEnabled(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                  <span>Kích hoạt lịch tự động sau khi lưu</span>
                </label>
              )}
              <button
                type="submit"
                disabled={submitting}
                className={`cursor-pointer rounded-lg px-4 py-2.5 text-sm font-medium text-white shadow-xs transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  isImmediateMode
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                {submitting
                  ? 'Đang xử lý...'
                  : editingEventId !== null
                    ? 'Lưu cập nhật sự kiện'
                    : isImmediateMode
                      ? 'Gửi thông báo ngay'
                      : 'Tạo lịch sự kiện'}
              </button>
              {editingEventId !== null && (
                <button
                  type="button"
                  onClick={resetForm}
                  className="cursor-pointer rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Hủy
                </button>
              )}
            </div>
          </form>

          {/* Compact Chat Command Cheat Sheet */}
          <aside className="xl:col-span-4 rounded-xl border border-blue-200 bg-blue-50/60 p-4 h-fit space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-blue-950">
                Lệnh tạo nhanh trong nhóm Messenger
              </h3>
              <p className="mt-0.5 text-xs text-blue-800/90">
                Thành viên trong nhóm đang theo dõi có thể nhắn trực tiếp cú pháp sau (múi giờ
                UTC+7):
              </p>
            </div>
            <ul className="space-y-2 text-xs text-blue-950">
              <li className="rounded-lg bg-white/80 p-2.5 border border-blue-100">
                <div className="font-semibold text-blue-900">Hẹn giờ tại nhóm hiện tại</div>
                <code className="mt-1 block break-all text-[11px] text-slate-700">
                  {mentionLabel} /event 20:00 10/12 | Nội dung
                </code>
              </li>
              <li className="rounded-lg bg-white/80 p-2.5 border border-blue-100">
                <div className="font-semibold text-blue-900">Gửi ngay tới tất cả nhóm theo dõi</div>
                <code className="mt-1 block break-all text-[11px] text-slate-700">
                  {mentionLabel} /event --all now | Nội dung
                </code>
              </li>
              <li className="rounded-lg bg-white/80 p-2.5 border border-blue-100">
                <div className="font-semibold text-blue-900">Lặp định kỳ &amp; nhắc trước</div>
                <code className="mt-1 block break-all text-[11px] text-slate-700">
                  {mentionLabel} /event --daily --remind=15m 08:30 | Họp sáng
                </code>
                <span className="mt-1 block text-[11px] text-slate-500">
                  Hỗ trợ: <code>--daily</code>, <code>--weekly</code>, <code>--monthly</code>,{' '}
                  <code>--all</code>
                </span>
              </li>
              <li className="rounded-lg bg-white/80 p-2.5 border border-blue-100 space-y-1">
                <div className="font-semibold text-blue-900">Quản lý lịch trong nhóm</div>
                <code className="block text-[11px] text-slate-700">{mentionLabel} /event list</code>
                <code className="block text-[11px] text-slate-700">
                  {mentionLabel} /event cancel &lt;ID&gt;
                </code>
                <code className="block text-[11px] text-slate-700">{mentionLabel} /event help</code>
              </li>
            </ul>
          </aside>
        </div>
      </section>

      {/* Section 2: Scheduled Events List */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Danh sách Sự kiện đã cài đặt ({events.length})
            </h2>
            <p className="text-xs text-slate-500">
              Theo dõi lịch sắp gửi, gửi thông báo thủ công tức thì, bật/tắt hoặc chỉnh sửa lịch.
            </p>
          </div>
          <button
            type="button"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
            className="cursor-pointer rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            {refreshing ? 'Đang tải...' : 'Làm mới'}
          </button>
        </div>

        {events.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">
            Chưa có sự kiện nào được cài đặt. Hãy tạo sự kiện mới ở biểu mẫu phía trên hoặc dùng
            lệnh <code>{mentionLabel} /event</code> trong nhóm Messenger.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {events.map((event) => {
              const isBusy = busyEventId === event.id;
              const displayTime = event.nextRunAt ?? event.eventAt;
              return (
                <article
                  key={event.id}
                  className="flex flex-col gap-4 px-5 py-4 hover:bg-slate-50/70 lg:flex-row lg:items-start lg:justify-between"
                >
                  <div className="space-y-1.5 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-bold text-slate-500">
                        #{event.id}
                      </span>
                      {event.title && (
                        <h3 className="text-sm font-semibold text-slate-900">{event.title}</h3>
                      )}
                      {renderEventStatusBadge(event.status)}
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          event.createdSource === 'chat'
                            ? 'bg-sky-50 text-sky-700 ring-1 ring-sky-600/20'
                            : 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-600/20'
                        }`}
                      >
                        {event.createdSource === 'chat' ? 'Chat' : 'Dashboard'}
                      </span>
                      {event.attachments.length > 0 && (
                        <span
                          title={event.attachments.map((a) => a.originalName).join(', ')}
                          className="inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                        >
                          Đính kèm {event.attachments.length} tệp
                        </span>
                      )}
                    </div>

                    <p className="whitespace-pre-wrap break-words text-sm text-slate-700">
                      {event.content}
                    </p>

                    <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-slate-500">
                      <span>
                        Người tạo:{' '}
                        <strong className="font-medium text-slate-800">{event.creatorName}</strong>
                      </span>
                      <span>
                        Chu kỳ:{' '}
                        <strong className="font-medium text-slate-700">
                          {getRecurrenceLabel(event.recurrence)}
                        </strong>
                      </span>
                      <span className="tabular-nums">
                        {event.nextRunAt !== null ? 'Lần gửi kế tiếp: ' : 'Thời gian sự kiện: '}
                        <strong className="font-medium text-slate-700">
                          {formatDateTimeUtc7(displayTime)} (UTC+7)
                        </strong>
                      </span>
                      {event.remindBeforeMinutes !== null && event.remindBeforeMinutes > 0 && (
                        <span>Nhắc trước: {event.remindBeforeMinutes} phút</span>
                      )}
                    </div>

                    <div className="text-xs text-slate-500">
                      Nhóm nhận: <span className="text-slate-700">{describeTarget(event)}</span>
                    </div>

                    {event.lastError && (
                      <div className="rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs text-rose-700">
                        Lỗi gần nhất: {event.lastError}
                      </div>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleSendNow(event)}
                      className="cursor-pointer rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-emerald-700 disabled:opacity-50"
                    >
                      Gửi ngay
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleStartEdit(event)}
                      className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
                    >
                      Sửa
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleToggle(event)}
                      className={`cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${
                        event.enabled
                          ? 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                          : 'border-blue-300 bg-blue-50 text-blue-800 hover:bg-blue-100'
                      }`}
                    >
                      {event.enabled ? 'Tạm tắt' : 'Bật lại'}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDelete(event)}
                      className="cursor-pointer rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 transition hover:bg-rose-100 disabled:opacity-50"
                    >
                      Xóa
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 3: Recent Event Delivery Logs */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Nhật ký Gửi thông báo gần đây ({deliveries.length})
            </h2>
            <p className="text-xs text-slate-500">
              Cập nhật thời gian thực qua WebSocket cho từng nhóm nhận khi phát thông báo chính,
              nhắc trước hoặc gửi ngay.
            </p>
          </div>
        </div>

        {deliveries.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Chưa ghi nhận lượt phát thông báo sự kiện nào.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                <tr>
                  <th className="px-4 py-3">Thời gian</th>
                  <th className="px-4 py-3">Sự kiện</th>
                  <th className="px-4 py-3">Loại phát</th>
                  <th className="px-4 py-3">Nhóm nhận</th>
                  <th className="px-4 py-3">Trạng thái</th>
                  <th className="px-4 py-3">Chi tiết lỗi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {deliveries.map((entry) => (
                  <tr key={entry.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 text-xs whitespace-nowrap text-slate-500 tabular-nums">
                      {new Date(entry.deliveredAt).toLocaleString('vi-VN')}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs font-semibold text-slate-700">
                      #{entry.eventId}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-700 whitespace-nowrap">
                      {renderDeliveryKindLabel(entry.kind)}
                    </td>
                    <td className="px-4 py-3 text-xs font-medium text-slate-900">
                      {entry.groupName}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      {renderDeliveryStatusBadge(entry.status)}
                    </td>
                    <td className="px-4 py-3 text-xs text-rose-600">
                      {entry.errorMessage || <span className="text-slate-400">—</span>}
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
