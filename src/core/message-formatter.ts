const DEFAULT_RESEND_TEMPLATE = '[{{sender}}] vừa thu hồi: {{content}}';
const OVERSIZED_MEDIA_NOTICE =
  ' (Có tệp đính kèm vượt quá giới hạn gửi lại 10MB)';

export function formatResendText(input: {
  template: string;
  senderName: string;
  textContent: string;
  hasAttachments: boolean;
  hasOversizedMedia: boolean;
  missingAttachmentsCount?: number;
  failedMediaCount?: number;
}): string {
  const hasText = input.textContent.trim().length > 0;
  const content = hasText ? input.textContent : '';
  const template = input.template || DEFAULT_RESEND_TEMPLATE;

  let result = template
    .replace(/\{\{sender\}\}/g, () => input.senderName)
    .replace(/\{\{content\}\}/g, () => content);

  if (!hasText) {
    result = result.replace(/[ \t]+$/, '');
  }

  if (input.hasOversizedMedia) {
    result += OVERSIZED_MEDIA_NOTICE;
  }

  if (input.missingAttachmentsCount && input.missingAttachmentsCount > 0) {
    result += ` (Không tìm thấy ${input.missingAttachmentsCount} tệp đệm đã bị xóa)`;
  }

  if (input.failedMediaCount && input.failedMediaCount > 0) {
    result += ` (Không thể tải ${input.failedMediaCount} tệp đính kèm khi nhận tin)`;
  }

  return result;
}
