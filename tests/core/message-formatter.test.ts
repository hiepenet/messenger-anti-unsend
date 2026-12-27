import { describe, it, expect } from 'vitest';
import { formatResendText } from '../../src/core/message-formatter.js';

const DEFAULT_TEMPLATE = '[{{sender}}] vừa thu hồi: {{content}}';

describe('formatResendText', () => {
  it('formats standard text message using default template', () => {
    expect(
      formatResendText({
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn A',
        textContent: 'Xin chào',
        hasAttachments: false,
        hasOversizedMedia: false
      })
    ).toBe('[Nguyễn A] vừa thu hồi: Xin chào');
  });

  it('preserves multiline text and literal dollar signs without mangling', () => {
    expect(
      formatResendText({
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn A',
        textContent: 'Dòng 1\nGiá $100 $$ $&',
        hasAttachments: true,
        hasOversizedMedia: false
      })
    ).toBe('[Nguyễn A] vừa thu hồi: Dòng 1\nGiá $100 $$ $&');
  });

  it('formats media-only message without trailing space', () => {
    expect(
      formatResendText({
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn A',
        textContent: '',
        hasAttachments: true,
        hasOversizedMedia: false
      })
    ).toBe('[Nguyễn A] vừa thu hồi:');
  });

  it('appends oversized media warning for both empty and non-empty textContent', () => {
    expect(
      formatResendText({
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn A',
        textContent: '',
        hasAttachments: false,
        hasOversizedMedia: true
      })
    ).toBe('[Nguyễn A] vừa thu hồi: (Có tệp đính kèm vượt quá giới hạn gửi lại 10MB)');

    expect(
      formatResendText({
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn A',
        textContent: 'Video quay hôm qua',
        hasAttachments: false,
        hasOversizedMedia: true
      })
    ).toBe(
      '[Nguyễn A] vừa thu hồi: Video quay hôm qua (Có tệp đính kèm vượt quá giới hạn gửi lại 10MB)'
    );
  });

  it('appends missing evicted attachments warning when missingAttachmentsCount > 0', () => {
    expect(
      formatResendText({
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn A',
        textContent: '',
        hasAttachments: true,
        hasOversizedMedia: false,
        missingAttachmentsCount: 2
      })
    ).toBe('[Nguyễn A] vừa thu hồi: (Không tìm thấy 2 tệp đệm đã bị xóa)');

    expect(
      formatResendText({
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn A',
        textContent: 'Ảnh kỷ niệm',
        hasAttachments: true,
        hasOversizedMedia: false,
        missingAttachmentsCount: 2
      })
    ).toBe('[Nguyễn A] vừa thu hồi: Ảnh kỷ niệm (Không tìm thấy 2 tệp đệm đã bị xóa)');
  });

  it('appends failed media download warning when failedMediaCount > 0', () => {
    expect(
      formatResendText({
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn A',
        textContent: '',
        hasAttachments: false,
        hasOversizedMedia: false,
        failedMediaCount: 2
      })
    ).toBe('[Nguyễn A] vừa thu hồi: (Không thể tải 2 tệp đính kèm khi nhận tin)');

    expect(
      formatResendText({
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn A',
        textContent: 'Xem ảnh này',
        hasAttachments: false,
        hasOversizedMedia: false,
        failedMediaCount: 1
      })
    ).toBe('[Nguyễn A] vừa thu hồi: Xem ảnh này (Không thể tải 1 tệp đính kèm khi nhận tin)');
  });
});
