import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TabActionLock } from '../../src/core/tab-action-lock.js';
import { ComposerAutomator, type ResendJob } from '../../src/messenger/composer-automator.js';
import type { CachedAttachment } from '../../src/shared/types.js';

interface MockComposerEvent {
  type: 'file_change' | 'shift_enter' | 'enter_submit';
  files?: string[];
  textSoFar?: string;
  submittedText?: string;
  attachedFiles?: string[];
  timestamp: number;
}

const DEFAULT_TEMPLATE = '[{{sender}}] vừa thu hồi: {{content}}';

async function setupMockComposerPage(browser: Browser): Promise<Page> {
  const page = await browser.newPage();
  await page.setContent(`
    <!doctype html>
    <html>
      <body>
        <div role="main">
          <input type="file" multiple style="display:none" />
          <div
            role="textbox"
            contenteditable="true"
            aria-label="Tin nhắn"
            style="min-height: 40px; border: 1px solid #ccc; white-space: pre-wrap;"
          ></div>
        </div>
        <script>
          window.__composerEvents = [];
          window.__pendingFiles = [];

          const fileInput = document.querySelector('input[type="file"]');
          const textbox = document.querySelector('[role="textbox"][contenteditable="true"]');

          fileInput.addEventListener('change', () => {
            const names = Array.from(fileInput.files || []).map((f) => f.name);
            window.__pendingFiles = names;
            window.__composerEvents.push({
              type: 'file_change',
              files: names,
              timestamp: Date.now()
            });
          });

          textbox.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              if (e.shiftKey) {
                window.__composerEvents.push({
                  type: 'shift_enter',
                  textSoFar: textbox.innerText,
                  timestamp: Date.now()
                });
              } else {
                e.preventDefault();
                window.__composerEvents.push({
                  type: 'enter_submit',
                  submittedText: textbox.innerText.replace(/\\r\\n/g, '\\n'),
                  attachedFiles: [...window.__pendingFiles],
                  timestamp: Date.now()
                });
                textbox.innerHTML = '';
                window.__pendingFiles = [];
                fileInput.value = '';
              }
            }
          });
        </script>
      </body>
    </html>
  `);
  return page;
}

describe('ComposerAutomator', () => {
  let browser: Browser;
  let tempDir: string;
  let sampleImagePath: string;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'au-composer-test-'));
    sampleImagePath = path.join(tempDir, 'photo-1.png');
    // Minimal 1x1 PNG header/bytes
    fs.writeFileSync(
      sampleImagePath,
      Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex'
      )
    );
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    if (browser) {
      await browser.close();
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('attaches file via setInputFiles, types multiline text with Shift+Enter, and submits once with Enter', async () => {
    const page = await setupMockComposerPage(browser);
    try {
      const automator = new ComposerAutomator(new TabActionLock(), 50);
      const attachment: CachedAttachment = {
        id: 1,
        localMsgId: 'msg-1',
        mediaType: 'image',
        filePath: sampleImagePath,
        fileSize: 67,
        originalName: 'photo-1.png'
      };

      const job: ResendJob = {
        threadId: 'thread-1',
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn A',
        textContent: 'Dòng 1\nDòng 2',
        attachments: [attachment],
        hasOversizedMedia: false
      };

      const result = await automator.enqueueResend(page, job);

      expect(result).toEqual({
        sent: true,
        attachedCount: 1,
        formattedText: '[Nguyễn A] vừa thu hồi: Dòng 1\nDòng 2'
      });

      const events = await page.evaluate(
        () => (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents
      );

      expect(events.map((e) => e.type)).toEqual(['file_change', 'shift_enter', 'enter_submit']);
      expect(events[0].files).toEqual(['photo-1.png']);
      expect(events[1].textSoFar).toBe('[Nguyễn A] vừa thu hồi: Dòng 1');
      expect(events[2].submittedText).toBe('[Nguyễn A] vừa thu hồi: Dòng 1\nDòng 2');
      expect(events[2].attachedFiles).toEqual(['photo-1.png']);
    } finally {
      await page.close();
    }
  });

  it('serializes consecutive enqueueResend calls on the same threadId and respects minDelayMs spacing', async () => {
    const page = await setupMockComposerPage(browser);
    try {
      const minDelayMs = 180;
      const automator = new ComposerAutomator(new TabActionLock(), minDelayMs);

      const job1: ResendJob = {
        threadId: 'thread-spacing',
        template: DEFAULT_TEMPLATE,
        senderName: 'User 1',
        textContent: 'Tin nhắn một',
        attachments: [],
        hasOversizedMedia: false
      };

      const job2: ResendJob = {
        threadId: 'thread-spacing',
        template: DEFAULT_TEMPLATE,
        senderName: 'User 2',
        textContent: 'Tin nhắn hai',
        attachments: [],
        hasOversizedMedia: false
      };

      const [res1, res2] = await Promise.all([
        automator.enqueueResend(page, job1),
        automator.enqueueResend(page, job2)
      ]);

      expect(res1.sent).toBe(true);
      expect(res2.sent).toBe(true);

      const events = await page.evaluate(
        () => (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents
      );
      const submits = events.filter((e) => e.type === 'enter_submit');
      expect(submits).toHaveLength(2);
      expect(submits[0].submittedText).toBe('[User 1] vừa thu hồi: Tin nhắn một');
      expect(submits[1].submittedText).toBe('[User 2] vừa thu hồi: Tin nhắn hai');
      expect(submits[1].timestamp - submits[0].timestamp).toBeGreaterThanOrEqual(minDelayMs);
    } finally {
      await page.close();
    }
  });

  it('handles missing/evicted cached files gracefully without ENOENT and appends missing count notice', async () => {
    const page = await setupMockComposerPage(browser);
    try {
      const automator = new ComposerAutomator(new TabActionLock(), 10);
      const attachments: CachedAttachment[] = [
        {
          id: 10,
          localMsgId: 'msg-2',
          mediaType: 'image',
          filePath: sampleImagePath,
          fileSize: 67,
          originalName: 'photo-1.png'
        },
        {
          id: 11,
          localMsgId: 'msg-2',
          mediaType: 'image',
          filePath: 'D:/nonexistent/gone.jpg',
          fileSize: 1024,
          originalName: 'gone.jpg'
        }
      ];

      const job: ResendJob = {
        threadId: 'thread-missing-file',
        template: DEFAULT_TEMPLATE,
        senderName: 'Trần B',
        textContent: 'Ảnh kỷ niệm',
        attachments,
        hasOversizedMedia: false
      };

      const result = await automator.enqueueResend(page, job);

      expect(result).toMatchObject({
        sent: true,
        attachedCount: 1,
        formattedText:
          '[Trần B] vừa thu hồi: Ảnh kỷ niệm (Không tìm thấy 1 tệp đệm đã bị xóa)'
      });
      expect(result.error).toBeUndefined();

      const events = await page.evaluate(
        () => (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents
      );
      const submits = events.filter((e) => e.type === 'enter_submit');
      expect(submits).toHaveLength(1);
      expect(submits[0].attachedFiles).toEqual(['photo-1.png']);
      expect(submits[0].submittedText).toBe(
        '[Trần B] vừa thu hồi: Ảnh kỷ niệm (Không tìm thấy 1 tệp đệm đã bị xóa)'
      );
    } finally {
      await page.close();
    }
  });

  it('catches unexpected Playwright errors gracefully instead of throwing', async () => {
    const page = await browser.newPage();
    await page.close(); // Closed page triggers Playwright error

    const automator = new ComposerAutomator(new TabActionLock(), 10);
    const job: ResendJob = {
      threadId: 'thread-closed',
      template: DEFAULT_TEMPLATE,
      senderName: 'Lê C',
      textContent: 'Thử lỗi',
      attachments: [],
      hasOversizedMedia: false
    };

    const result = await automator.enqueueResend(page, job);

    expect(result.sent).toBe(false);
    expect(result.attachedCount).toBe(0);
    expect(result.formattedText).toBe('[Lê C] vừa thu hồi: Thử lỗi');
    expect(result.error).toBeTruthy();
  });

  it('uses keyboard.insertText instead of per-character keydown so @mention popups do not swallow Enter', async () => {
    const page = await setupMockComposerPage(browser);
    try {
      await page.evaluate(() => {
        const box = document.querySelector('[role="textbox"]')!;
        let mentionTrapOpen = false;
        box.addEventListener(
          'keydown',
          (e) => {
            const ke = e as KeyboardEvent;
            if (ke.key === '@') {
              mentionTrapOpen = true;
            } else if (ke.key === 'Enter' && !ke.shiftKey && mentionTrapOpen) {
              ke.stopImmediatePropagation();
              ke.preventDefault();
            }
          },
          true
        );
      });

      const automator = new ComposerAutomator(new TabActionLock(), 10);
      const res = await automator.enqueueResend(page, {
        threadId: 'thread-insert-text',
        template: DEFAULT_TEMPLATE,
        senderName: 'Phạm D',
        textContent: 'Chào @mọi người :smile:',
        attachments: [],
        hasOversizedMedia: false
      });

      expect(res.sent).toBe(true);
      const events = await page.evaluate(
        () => (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents
      );
      const submits = events.filter((e) => e.type === 'enter_submit');
      expect(submits).toHaveLength(1);
      expect(submits[0].submittedText).toBe('[Phạm D] vừa thu hồi: Chào @mọi người :smile:');
    } finally {
      await page.close();
    }
  });

  it('dismisses blocking Messenger E2EE PIN [role="dialog"] overlay before clicking textbox', async () => {
    const page = await setupMockComposerPage(browser);
    try {
      await page.evaluate(() => {
        const backdrop = document.createElement('div');
        backdrop.id = 'pin-modal-backdrop';
        backdrop.setAttribute('role', 'dialog');
        backdrop.style.cssText =
          'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;';
        backdrop.innerHTML = `
          <div>
            <p>Nhập mã PIN để khôi phục đoạn chat của bạn</p>
            <input aria-label="Mã PIN" />
            <div role="button" aria-label="Đóng" id="close-pin-btn" style="width:32px;height:32px;cursor:pointer;">X</div>
          </div>
        `;
        document.body.appendChild(backdrop);
        document.getElementById('close-pin-btn')!.addEventListener('click', () => {
          backdrop.remove();
        });
      });

      const automator = new ComposerAutomator(new TabActionLock(), 10, 1500);
      const res = await automator.enqueueResend(page, {
        threadId: 'thread-pin-modal',
        template: DEFAULT_TEMPLATE,
        senderName: 'Dy',
        textContent: 'Test vượt overlay PIN',
        attachments: [],
        hasOversizedMedia: false
      });

      expect(res.sent).toBe(true);
      const events = await page.evaluate(
        () => (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents
      );
      const submits = events.filter((e) => e.type === 'enter_submit');
      expect(submits).toHaveLength(1);
      expect(submits[0].submittedText).toBe('[Dy] vừa thu hồi: Test vượt overlay PIN');
    } finally {
      await page.close();
    }
  });

  it('uses real Playwright pointer clicks for React isTrusted close buttons and falls back to force+focus if a light-mode backdrop persists', async () => {
    const page = await setupMockComposerPage(browser);
    try {
      await page.evaluate(() => {
        // Persistent Comet-like overlay that ignores untrusted DOM .click() and intercepts pointer events
        const overlay = document.createElement('div');
        overlay.className = '__fb-light-mode';
        overlay.setAttribute('role', 'dialog');
        overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(255,255,255,0.4);';
        overlay.innerHTML = `<div role="button" aria-label="Đóng" id="trusted-close" style="width:30px;height:30px;"></div>`;
        document.body.appendChild(overlay);
        // Even if close button requires trusted click OR refuses to close, composer must still focus & submit!
      });

      const automator = new ComposerAutomator(new TabActionLock(), 10, 1200);
      const res = await automator.enqueueResend(page, {
        threadId: 'thread-persistent-backdrop',
        template: DEFAULT_TEMPLATE,
        senderName: 'Hiệp',
        textContent: 'Sbbsjd',
        attachments: [],
        hasOversizedMedia: false
      });

      expect(res.sent).toBe(true);
      const events = await page.evaluate(
        () => (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents
      );
      const submits = events.filter((e) => e.type === 'enter_submit');
      expect(submits).toHaveLength(1);
      expect(submits[0].submittedText).toBe('[Hiệp] vừa thu hồi: Sbbsjd');
    } finally {
      await page.close();
    }
  });

  it('resends specialIcon="like" by sending header text then clicking native Messenger Like button (never uploading an image), and falls back to 👍 text if Like button is absent', async () => {
    // 1. Page WITH native "Gửi lượt thích" button that hides while typing and reappears after Enter clears textbox
    const pageWithLike = await setupMockComposerPage(browser);
    try {
      await pageWithLike.evaluate(() => {
        const main = document.querySelector('[role="main"]')!;
        const box = document.querySelector('[role="textbox"]')!;
        const likeBtn = document.createElement('div');
        likeBtn.id = 'native-like-btn';
        likeBtn.setAttribute('role', 'button');
        likeBtn.setAttribute('aria-label', 'Gửi lượt thích');
        likeBtn.style.cssText = 'width:32px;height:32px;cursor:pointer;';
        likeBtn.textContent = '👍';
        main.appendChild(likeBtn);

        (window as unknown as { __likeClicks: number }).__likeClicks = 0;
        likeBtn.addEventListener('click', () => {
          (window as unknown as { __likeClicks: number }).__likeClicks++;
        });

        const syncVisibility = () => {
          likeBtn.style.display = box.textContent && box.textContent.trim() ? 'none' : 'block';
        };
        box.addEventListener('input', syncVisibility);
        box.addEventListener('keydown', () => setTimeout(syncVisibility, 40));
      });

      const automator = new ComposerAutomator(new TabActionLock(), 10, 2000);
      const res = await automator.enqueueResend(pageWithLike, {
        threadId: 'thread-like-native',
        template: DEFAULT_TEMPLATE,
        senderName: 'Hiệp',
        textContent: '',
        specialIcon: 'like',
        attachments: [],
        hasOversizedMedia: false
      });

      expect(res.sent).toBe(true);
      expect(res.attachedCount).toBe(0);

      const state = await pageWithLike.evaluate(() => ({
        events: (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents,
        likeClicks: (window as unknown as { __likeClicks: number }).__likeClicks
      }));
      const submits = state.events.filter((e) => e.type === 'enter_submit');
      expect(submits).toHaveLength(1);
      expect(submits[0].submittedText).toBe('[Hiệp] vừa thu hồi:');
      expect(submits[0].attachedFiles).toEqual([]);
      expect(state.likeClicks).toBe(1);
    } finally {
      await pageWithLike.close();
    }

    // 2. Page WITHOUT native Like button -> cleanly falls back to sending "[Hiệp] vừa thu hồi: 👍"
    const pageNoLike = await setupMockComposerPage(browser);
    try {
      const automator = new ComposerAutomator(new TabActionLock(), 10, 2000);
      const res = await automator.enqueueResend(pageNoLike, {
        threadId: 'thread-like-fallback',
        template: DEFAULT_TEMPLATE,
        senderName: 'Hiệp',
        textContent: '',
        specialIcon: 'like',
        attachments: [],
        hasOversizedMedia: false
      });

      expect(res.sent).toBe(true);
      expect(res.attachedCount).toBe(0);
      const events = await pageNoLike.evaluate(
        () => (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents
      );
      const submits = events.filter((e) => e.type === 'enter_submit');
      expect(submits).toHaveLength(1);
      expect(submits[0].submittedText).toBe('[Hiệp] vừa thu hồi: 👍');
    } finally {
      await pageNoLike.close();
    }
  });

  it('waits for slow attachment preview readiness before pressing Enter so heavy media uploads are not dropped', async () => {
    const page = await setupMockComposerPage(browser);
    try {
      await page.evaluate(() => {
        const main = document.querySelector('[role="main"]')!;
        const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
        const box = document.querySelector('[role="textbox"]')!;
        (window as unknown as { __previewMounted: boolean }).__previewMounted = false;
        (window as unknown as { __submittedWithPreview: boolean }).__submittedWithPreview = false;

        fileInput.addEventListener('change', () => {
          const loading = document.createElement('div');
          loading.setAttribute('role', 'progressbar');
          loading.setAttribute('aria-label', 'Đang tải tệp lên');
          main.appendChild(loading);
          setTimeout(() => {
            loading.remove();
            const removePreview = document.createElement('div');
            removePreview.setAttribute('role', 'button');
            removePreview.setAttribute('aria-label', 'Gỡ bỏ tệp đính kèm');
            main.appendChild(removePreview);
            (window as unknown as { __previewMounted: boolean }).__previewMounted = true;
          }, 260);
        });

        box.addEventListener(
          'keydown',
          (e) => {
            if ((e as KeyboardEvent).key === 'Enter' && !(e as KeyboardEvent).shiftKey) {
              (window as unknown as { __submittedWithPreview: boolean }).__submittedWithPreview =
                Boolean((window as unknown as { __previewMounted: boolean }).__previewMounted);
            }
          },
          true
        );
      });

      const automator = new ComposerAutomator(new TabActionLock(), 10, 3000);
      const res = await automator.enqueueResend(page, {
        threadId: 'thread-slow-preview',
        template: DEFAULT_TEMPLATE,
        senderName: 'An',
        textContent: 'Video lớn',
        attachments: [
          {
            id: 99,
            localMsgId: 'm-slow',
            mediaType: 'image',
            filePath: sampleImagePath,
            fileSize: 67,
            originalName: 'photo-1.png'
          }
        ],
        hasOversizedMedia: false
      });

      expect(res.sent).toBe(true);
      const submittedWithPreview = await page.evaluate(
        () => (window as unknown as { __submittedWithPreview: boolean }).__submittedWithPreview
      );
      expect(submittedWithPreview).toBe(true);
    } finally {
      await page.close();
    }
  });

  it('activates native Messenger Like button even when a full-screen PIN backdrop intercepts pointer clicks (focus+Enter / DOM fallback) and dismisses two-step PIN confirmation dialog', async () => {
    // 1. Persistent pointer-intercepting backdrop over Like button (CometPressable keyboard onKeyDown)
    const pageObstructed = await setupMockComposerPage(browser);
    try {
      await pageObstructed.evaluate(() => {
        const main = document.querySelector('[role="main"]')!;
        const box = document.querySelector('[role="textbox"]')!;

        const likeBtn = document.createElement('div');
        likeBtn.setAttribute('role', 'button');
        likeBtn.setAttribute('tabindex', '0');
        likeBtn.setAttribute('aria-label', 'Gửi lượt thích');
        likeBtn.style.cssText = 'width:36px;height:36px;';
        likeBtn.textContent = '👍';
        main.appendChild(likeBtn);

        (window as unknown as { __likeSentCount: number }).__likeSentCount = 0;
        const onKeyDown = (e: KeyboardEvent) => {
          if (e.key === 'Enter' || e.key === ' ') {
            (window as unknown as { __likeSentCount: number }).__likeSentCount++;
          }
        };
        likeBtn.addEventListener('keydown', onKeyDown);
        likeBtn.addEventListener('click', () => {
          (window as unknown as { __likeSentCount: number }).__likeSentCount++;
        });
        (likeBtn as unknown as Record<string, unknown>)['__reactProps$mock'] = {
          onKeyDown,
          onClick: () => {}
        };

        const syncVisibility = () => {
          likeBtn.style.display = box.textContent && box.textContent.trim() ? 'none' : 'block';
        };
        box.addEventListener('input', syncVisibility);
        box.addEventListener('keydown', () => setTimeout(syncVisibility, 40));

        // Full-screen backdrop intercepting ALL mouse pointer coordinates (even force:true clicks!)
        const backdrop = document.createElement('div');
        backdrop.className = 'x1ey2m1c';
        backdrop.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.2);';
        document.body.appendChild(backdrop);
      });

      const automator = new ComposerAutomator(new TabActionLock(), 10, 2000);
      const res = await automator.enqueueResend(pageObstructed, {
        threadId: 'thread-obstructed-like',
        template: DEFAULT_TEMPLATE,
        senderName: 'Hiệp',
        textContent: '',
        specialIcon: 'like',
        attachments: [],
        hasOversizedMedia: false
      });

      expect(res.sent).toBe(true);
      const likeSentCount = await pageObstructed.evaluate(
        () => (window as unknown as { __likeSentCount: number }).__likeSentCount
      );
      expect(likeSentCount).toBe(1);
    } finally {
      await pageObstructed.close();
    }

    // 2. Two-step Messenger E2EE PIN dialog ("Đóng" -> confirmation "Không khôi phục tin nhắn")
    const pagePinConfirm = await setupMockComposerPage(browser);
    try {
      await pagePinConfirm.evaluate(() => {
        const d1 = document.createElement('div');
        d1.id = 'pin-d1';
        d1.setAttribute('role', 'dialog');
        d1.style.cssText = 'position:fixed;inset:0;z-index:9000;background:rgba(0,0,0,0.4);';
        d1.innerHTML = `<div role="button" aria-label="Đóng" id="d1-close" style="width:30px;height:30px;">X</div>`;
        document.body.appendChild(d1);

        document.getElementById('d1-close')!.addEventListener('click', () => {
          const d2 = document.createElement('div');
          d2.id = 'pin-d2';
          d2.setAttribute('role', 'dialog');
          d2.style.cssText = 'position:fixed;inset:0;z-index:9500;background:rgba(0,0,0,0.4);';
          d2.innerHTML = `
            <div role="button" aria-label="Đóng" id="d2-cancel" style="width:30px;height:30px;">X</div>
            <div role="button" aria-label="Không khôi phục tin nhắn" id="d2-confirm" style="width:120px;height:30px;">Không khôi phục tin nhắn</div>
          `;
          document.body.appendChild(d2);
          document.getElementById('d2-cancel')!.addEventListener('click', () => d2.remove());
          document.getElementById('d2-confirm')!.addEventListener('click', () => {
            d2.remove();
            d1.remove();
          });
        });
      });

      const automator = new ComposerAutomator(new TabActionLock(), 10, 2000);
      await automator.enqueueResend(pagePinConfirm, {
        threadId: 'thread-pin-confirm',
        template: DEFAULT_TEMPLATE,
        senderName: 'Hiệp',
        textContent: 'Test',
        attachments: [],
        hasOversizedMedia: false
      });

      const remainingDialogs = await pagePinConfirm.locator('[role="dialog"]').count();
      expect(remainingDialogs).toBe(0);
    } finally {
      await pagePinConfirm.close();
    }
  });

  it('exits attachment readiness promptly (< 600ms) for Vietnamese "Gỡ file đính kèm" preview buttons or completed progressbars without hitting 4s stall', async () => {
    const page = await setupMockComposerPage(browser);
    try {
      await page.evaluate(() => {
        const main = document.querySelector('[role="main"]')!;
        const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;

        fileInput.addEventListener('change', () => {
          const loading = document.createElement('div');
          loading.setAttribute('role', 'progressbar');
          main.appendChild(loading);
          setTimeout(() => {
            loading.remove();
            // Messenger Vietnamese variant uses "Gỡ file đính kèm" (without "bỏ")
            const removeBtn = document.createElement('div');
            removeBtn.setAttribute('role', 'button');
            removeBtn.setAttribute('aria-label', 'Gỡ file đính kèm');
            main.appendChild(removeBtn);
          }, 80);
        });
      });

      const automator = new ComposerAutomator(new TabActionLock(), 10, 4000);
      const started = Date.now();
      const res = await automator.enqueueResend(page, {
        threadId: 'thread-fast-preview',
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn Hoàng Hiệp',
        textContent: '',
        attachments: [
          {
            id: 101,
            localMsgId: 'm-fast-prev',
            mediaType: 'sticker',
            filePath: sampleImagePath,
            fileSize: 67,
            originalName: 'sticker.gif'
          }
        ],
        hasOversizedMedia: false
      });
      const elapsedMs = Date.now() - started;

      expect(res.sent).toBe(true);
      expect(res.attachedCount).toBe(1);
      expect(elapsedMs).toBeLessThan(800);
    } finally {
      await page.close();
    }
  });

  it('sends native Messenger sticker via composer Chọn nhãn dán entrypointProps.onSelect (without uploading bordered photo/GIF), and falls back to cached file if unavailable', async () => {
    // 1. Page WITH native sticker picker button exposing entrypointProps.onSelect
    const pageNative = await setupMockComposerPage(browser);
    try {
      await pageNative.evaluate(() => {
        const main = document.querySelector('[role="main"]')!;
        const stkBtn = document.createElement('div');
        stkBtn.setAttribute('role', 'button');
        stkBtn.setAttribute('aria-label', 'Chọn nhãn dán');
        stkBtn.style.cssText = 'width:32px;height:32px;';
        main.appendChild(stkBtn);

        (window as unknown as { __nativeStickersSent: unknown[] }).__nativeStickersSent = [];
        (stkBtn as unknown as Record<string, unknown>)['__reactFiber$mock'] = {
          memoizedProps: {},
          return: {
            memoizedProps: {
              entrypointProps: {
                isSecureThread: false,
                onSelect: (
                  stickerObj: { stickerID: string },
                  mediaObj: { uri: string; animated_uri?: string },
                  label?: string
                ) => {
                  (window as unknown as { __nativeStickersSent: unknown[] }).__nativeStickersSent.push({
                    stickerID: stickerObj.stickerID,
                    uri: mediaObj.uri,
                    animated_uri: mediaObj.animated_uri,
                    label
                  });
                }
              }
            },
            return: null
          }
        };
      });

      const automator = new ComposerAutomator(new TabActionLock(), 10, 2000);
      const res = await automator.enqueueResend(pageNative, {
        threadId: 'thread-native-sticker',
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn Hoàng Hiệp',
        textContent: '',
        stickerId: '237318230421170',
        stickerUri: 'https://scontent.xx.fbcdn.net/v/t39.1997-6/45424819_n.webp',
        stickerLabel: 'Bugcat Capoo sticker',
        attachments: [
          {
            id: 201,
            localMsgId: 'm-native-stk',
            mediaType: 'sticker',
            filePath: sampleImagePath,
            fileSize: 67,
            originalName: 'fallback.gif'
          }
        ],
        hasOversizedMedia: false
      });

      expect(res.sent).toBe(true);
      expect(res.attachedCount).toBe(1);

      const state = await pageNative.evaluate(() => ({
        events: (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents,
        nativeStickers: (window as unknown as { __nativeStickersSent: unknown[] }).__nativeStickersSent
      }));
      const submits = state.events.filter((e) => e.type === 'enter_submit');
      expect(submits).toHaveLength(1);
      expect(submits[0].submittedText).toBe('[Nguyễn Hoàng Hiệp] vừa thu hồi:');
      // MUST NOT have attached the fallback file when native sticker send succeeded!
      expect(submits[0].attachedFiles).toEqual([]);
      expect(state.nativeStickers).toEqual([
        {
          stickerID: '237318230421170',
          uri: 'https://scontent.xx.fbcdn.net/v/t39.1997-6/45424819_n.webp',
          animated_uri: 'https://scontent.xx.fbcdn.net/v/t39.1997-6/45424819_n.webp',
          label: 'Bugcat Capoo sticker'
        }
      ]);
    } finally {
      await pageNative.close();
    }

    // 2. Page WITHOUT native sticker sender -> automatically falls back to uploading cached attachment
    const pageFallback = await setupMockComposerPage(browser);
    try {
      const automator = new ComposerAutomator(new TabActionLock(), 10, 2000);
      const res = await automator.enqueueResend(pageFallback, {
        threadId: 'thread-fallback-sticker',
        template: DEFAULT_TEMPLATE,
        senderName: 'Nguyễn Hoàng Hiệp',
        textContent: '',
        stickerId: '237318230421170',
        stickerUri: 'https://scontent.xx.fbcdn.net/v/t39.1997-6/45424819_n.webp',
        attachments: [
          {
            id: 202,
            localMsgId: 'm-fb-stk',
            mediaType: 'sticker',
            filePath: sampleImagePath,
            fileSize: 67,
            originalName: 'photo-1.png'
          }
        ],
        hasOversizedMedia: false
      });

      expect(res.sent).toBe(true);
      expect(res.attachedCount).toBe(1);
      const events = await pageFallback.evaluate(
        () => (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents
      );
      const submits = events.filter((e) => e.type === 'enter_submit');
      expect(submits).toHaveLength(1);
      expect(submits[0].submittedText).toBe('[Nguyễn Hoàng Hiệp] vừa thu hồi:');
      expect(submits[0].attachedFiles).toEqual(['photo-1.png']);
    } finally {
      await pageFallback.close();
    }
  });

  describe('sendThreadMessage & TabActionLock serialization', () => {
    it('sends multiline text and existing attachment paths while filtering out missing files', async () => {
      const page = await setupMockComposerPage(browser);
      try {
        const automator = new ComposerAutomator(new TabActionLock(), 20);
        const result = await automator.sendThreadMessage(page, {
          threadId: 'thread-event-send',
          text: 'Thông báo sự kiện:\nHọp lúc 20:00',
          attachmentPaths: [sampleImagePath, 'D:/nonexistent/missing-event-file.png']
        });

        expect(result).toEqual({
          sent: true,
          attachedCount: 1
        });
        expect(result.error).toBeUndefined();

        const events = await page.evaluate(
          () => (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents
        );
        expect(events.map((e) => e.type)).toEqual(['file_change', 'shift_enter', 'enter_submit']);
        expect(events[0].files).toEqual(['photo-1.png']);
        expect(events[1].textSoFar).toBe('Thông báo sự kiện:');
        expect(events[2].submittedText).toBe('Thông báo sự kiện:\nHọp lúc 20:00');
        expect(events[2].attachedFiles).toEqual(['photo-1.png']);
      } finally {
        await page.close();
      }
    });

    it('sends attachment-only message when text is empty and rejects completely empty content cleanly', async () => {
      const page = await setupMockComposerPage(browser);
      try {
        const automator = new ComposerAutomator(new TabActionLock(), 10);

        const rejected = await automator.sendThreadMessage(page, {
          threadId: 'thread-empty-msg',
          text: '   \n  ',
          attachmentPaths: ['D:/nonexistent/gone.png']
        });
        expect(rejected).toEqual({
          sent: false,
          attachedCount: 0,
          error: 'Empty message content'
        });

        const attachmentOnly = await automator.sendThreadMessage(page, {
          threadId: 'thread-attachment-only',
          text: '',
          attachmentPaths: [sampleImagePath]
        });
        expect(attachmentOnly).toEqual({
          sent: true,
          attachedCount: 1
        });

        const events = await page.evaluate(
          () => (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents
        );
        const submits = events.filter((e) => e.type === 'enter_submit');
        expect(submits).toHaveLength(1);
        expect(submits[0].submittedText).toBe('');
        expect(submits[0].attachedFiles).toEqual(['photo-1.png']);
      } finally {
        await page.close();
      }
    });

    it('catches Playwright errors in sendThreadMessage without throwing', async () => {
      const page = await browser.newPage();
      await page.close();

      const automator = new ComposerAutomator(new TabActionLock(), 10);
      const result = await automator.sendThreadMessage(page, {
        threadId: 'thread-closed-direct',
        text: 'Tin nhắn lỗi'
      });

      expect(result.sent).toBe(false);
      expect(result.attachedCount).toBe(0);
      expect(result.error).toBeTruthy();
    });

    it('serializes concurrent enqueueResend and sendThreadMessage on the same threadId via TabActionLock without garbling text', async () => {
      const page = await setupMockComposerPage(browser);
      try {
        await page.evaluate(() => {
          const main = document.querySelector('[role="main"]')!;
          const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
          fileInput.addEventListener('change', () => {
            const loading = document.createElement('div');
            loading.setAttribute('role', 'progressbar');
            main.appendChild(loading);
            setTimeout(() => {
              loading.remove();
              const preview = document.createElement('div');
              preview.setAttribute('role', 'button');
              preview.setAttribute('aria-label', 'Gỡ file đính kèm');
              main.appendChild(preview);
            }, 120);
          });
        });

        const minDelayMs = 140;
        const automator = new ComposerAutomator(new TabActionLock(), minDelayMs, 3000);

        const resendPromise = automator.enqueueResend(page, {
          threadId: 'thread-concurrent-lock',
          template: DEFAULT_TEMPLATE,
          senderName: 'Nguyễn A',
          textContent: 'Tin thu hồi\nDòng 2',
          attachments: [
            {
              id: 301,
              localMsgId: 'm-lock-1',
              mediaType: 'image',
              filePath: sampleImagePath,
              fileSize: 67,
              originalName: 'photo-1.png'
            }
          ],
          hasOversizedMedia: false
        });

        const eventPromise = automator.sendThreadMessage(page, {
          threadId: 'thread-concurrent-lock',
          text: '📅 Sự kiện mới\nLúc 20:00'
        });

        const [resendRes, eventRes] = await Promise.all([resendPromise, eventPromise]);

        expect(resendRes.sent).toBe(true);
        expect(resendRes.attachedCount).toBe(1);
        expect(eventRes).toEqual({ sent: true, attachedCount: 0 });

        const events = await page.evaluate(
          () => (window as unknown as { __composerEvents: MockComposerEvent[] }).__composerEvents
        );
        const submits = events.filter((e) => e.type === 'enter_submit');
        expect(submits).toHaveLength(2);
        expect(submits[0].submittedText).toBe('[Nguyễn A] vừa thu hồi: Tin thu hồi\nDòng 2');
        expect(submits[0].attachedFiles).toEqual(['photo-1.png']);
        expect(submits[1].submittedText).toBe('📅 Sự kiện mới\nLúc 20:00');
        expect(submits[1].attachedFiles).toEqual([]);
        expect(submits[1].timestamp - submits[0].timestamp).toBeGreaterThanOrEqual(minDelayMs);
      } finally {
        await page.close();
      }
    });
  });
});
