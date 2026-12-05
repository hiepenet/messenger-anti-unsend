import fs from 'node:fs';
import type { Locator, Page } from 'playwright';
import { formatResendText } from '../core/message-formatter.js';
import { TabActionLock } from '../core/tab-action-lock.js';
import type { CachedAttachment, SpecialIconType } from '../shared/types.js';

export interface ResendJob {
  threadId: string;
  template: string;
  senderName: string;
  textContent: string;
  specialIcon?: SpecialIconType | null;
  stickerId?: string | null;
  stickerUri?: string | null;
  stickerLabel?: string | null;
  attachments: CachedAttachment[];
  hasOversizedMedia: boolean;
}

const NATIVE_LIKE_BTN_SELECTOR = [
  '[role="main"] [role="button"][aria-label="Gửi lượt thích"]',
  '[role="main"] [role="button"][aria-label="Send a like"]',
  '[role="main"] button[aria-label="Gửi lượt thích"]',
  '[role="main"] button[aria-label="Send a like"]',
  'main [role="button"][aria-label="Gửi lượt thích"]',
  'main [role="button"][aria-label="Send a like"]'
].join(', ');

const NATIVE_STICKER_BTN_SELECTOR = [
  '[role="main"] [role="button"][aria-label="Chọn nhãn dán"]',
  '[role="main"] [role="button"][aria-label="Choose a sticker"]',
  '[role="main"] button[aria-label="Chọn nhãn dán"]',
  '[role="main"] button[aria-label="Choose a sticker"]',
  'main [role="button"][aria-label="Chọn nhãn dán"]',
  'main [role="button"][aria-label="Choose a sticker"]'
].join(', ');

async function sleepUntil(targetTimestampMs: number): Promise<void> {
  while (true) {
    const remaining = targetTimestampMs - Date.now();
    if (remaining <= 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

export class ComposerAutomator {
  private readonly lastCompletedAt = new Map<string, number>();

  constructor(
    private readonly actionLock: TabActionLock,
    private readonly minDelayMs: number = 1000,
    private readonly actionTimeoutMs: number = 5000
  ) {}

  async enqueueResend(
    page: Page,
    job: ResendJob
  ): Promise<{ sent: boolean; attachedCount: number; formattedText: string; error?: string }> {
    return this.actionLock.runExclusive(job.threadId, () =>
      this.runWithSpacing(job.threadId, async () => {
        const existingAttachments = job.attachments.filter((att) => this.fileExists(att.filePath));
        const missingAttachmentsCount = job.attachments.length - existingAttachments.length;
        const isLikeIconOnly = job.specialIcon === 'like' && existingAttachments.length === 0;
        const hasNativeStickerCandidate = Boolean(job.stickerId && job.stickerUri);

        let formattedText = formatResendText({
          template: job.template,
          senderName: job.senderName,
          textContent: job.textContent,
          hasAttachments: existingAttachments.length > 0 || hasNativeStickerCandidate,
          hasOversizedMedia: job.hasOversizedMedia,
          missingAttachmentsCount: hasNativeStickerCandidate ? 0 : missingAttachmentsCount
        });

        try {
          const textbox = await this.resolveComposerTextbox(page);
          await this.dismissBlockingOverlays(page);

          const canSendNativeSticker =
            hasNativeStickerCandidate && (await this.hasNativeStickerSender(page));

          const likeButtonLocator = page.locator(NATIVE_LIKE_BTN_SELECTOR).last();
          const shouldClickNativeLike =
            !canSendNativeSticker &&
            isLikeIconOnly &&
            (await likeButtonLocator.count().catch(() => 0)) > 0;

          if (isLikeIconOnly && !shouldClickNativeLike && job.textContent.trim().length === 0) {
            formattedText = formatResendText({
              template: job.template,
              senderName: job.senderName,
              textContent: '👍',
              hasAttachments: false,
              hasOversizedMedia: job.hasOversizedMedia,
              missingAttachmentsCount
            });
          }

          if (
            !canSendNativeSticker &&
            existingAttachments.length === 0 &&
            formattedText.trim().length === 0
          ) {
            return {
              sent: false,
              attachedCount: 0,
              formattedText,
              error: 'Empty resend content'
            };
          }

          if (!canSendNativeSticker && existingAttachments.length > 0) {
            await this.attachFiles(
              page,
              existingAttachments.map((att) => att.filePath)
            );
          }

          await this.focusAndSubmitText(page, textbox, formattedText);

          if (canSendNativeSticker && job.stickerId && job.stickerUri) {
            const nativeOk = await this.triggerNativeSticker(
              page,
              textbox,
              job.stickerId,
              job.stickerUri,
              job.stickerLabel ?? 'sticker'
            );
            if (nativeOk) {
              return {
                sent: true,
                attachedCount: 1,
                formattedText
              };
            }
            // Fallback: if native sticker dispatch failed, upload cached file right away
            if (existingAttachments.length > 0) {
              await this.attachFiles(
                page,
                existingAttachments.map((att) => att.filePath)
              );
              await textbox.focus({ timeout: this.actionTimeoutMs }).catch(() => {});
              await page.keyboard.press('Enter');
              return {
                sent: true,
                attachedCount: existingAttachments.length,
                formattedText
              };
            }
            return {
              sent: true,
              attachedCount: 0,
              formattedText
            };
          }

          if (shouldClickNativeLike) {
            await this.triggerNativeLikeButton(page, textbox, likeButtonLocator);
          }

          return {
            sent: true,
            attachedCount: existingAttachments.length,
            formattedText
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            sent: false,
            attachedCount: 0,
            formattedText,
            error: message
          };
        }
      })
    );
  }

  async sendThreadMessage(
    page: Page,
    payload: { threadId: string; text: string; attachmentPaths?: string[] }
  ): Promise<{ sent: boolean; attachedCount: number; error?: string }> {
    return this.actionLock.runExclusive(payload.threadId, async () => {
      const existingPaths = (payload.attachmentPaths ?? []).filter((p) => this.fileExists(p));
      const hasText = payload.text.trim().length > 0;
      if (existingPaths.length === 0 && !hasText) {
        return {
          sent: false,
          attachedCount: 0,
          error: 'Empty message content'
        };
      }

      return this.runWithSpacing(payload.threadId, async () => {
        try {
          const textbox = await this.resolveComposerTextbox(page);
          await this.dismissBlockingOverlays(page);

          if (existingPaths.length > 0) {
            await this.attachFiles(page, existingPaths);
          }

          await this.focusAndSubmitText(page, textbox, hasText ? payload.text : '');

          return {
            sent: true,
            attachedCount: existingPaths.length
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            sent: false,
            attachedCount: 0,
            error: message
          };
        }
      });
    });
  }

  private fileExists(filePath: string): boolean {
    try {
      return Boolean(filePath) && fs.existsSync(filePath);
    } catch {
      return false;
    }
  }

  private async runWithSpacing<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const prevAt = this.lastCompletedAt.get(threadId);
    if (prevAt !== undefined && this.minDelayMs > 0) {
      await sleepUntil(prevAt + this.minDelayMs);
    }
    try {
      return await fn();
    } finally {
      this.lastCompletedAt.set(threadId, Date.now());
    }
  }

  private async attachFiles(page: Page, filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) {
      return;
    }
    const fileInput = await this.resolveFileInput(page);
    const isMultiple = await fileInput.evaluate((el) => (el as HTMLInputElement).multiple);
    if (isMultiple || filePaths.length === 1) {
      await fileInput.setInputFiles(filePaths, { timeout: this.actionTimeoutMs });
    } else {
      for (const filePath of filePaths) {
        await fileInput.setInputFiles(filePath, { timeout: this.actionTimeoutMs });
      }
    }
    await this.waitForAttachmentsReady(page);
  }

  private async focusAndSubmitText(page: Page, textbox: Locator, text: string): Promise<void> {
    try {
      await textbox.click({ timeout: Math.min(1200, this.actionTimeoutMs) });
    } catch {
      await textbox.click({ force: true, timeout: this.actionTimeoutMs });
    }
    await textbox.focus({ timeout: this.actionTimeoutMs }).catch(() => {});
    await textbox
      .evaluate((el) => {
        (el as HTMLElement).focus();
      })
      .catch(() => {});

    const existingDraft = await textbox.innerText({ timeout: this.actionTimeoutMs });
    if (existingDraft.trim().length > 0) {
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Backspace');
    }

    if (text.length > 0) {
      const lines = text.replace(/\r\n?/g, '\n').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].length > 0) {
          await page.keyboard.insertText(lines[i]);
        }
        if (i < lines.length - 1) {
          await page.keyboard.press('Shift+Enter');
        }
      }
    }

    await page.keyboard.press('Enter');
  }

  private async waitForAttachmentsReady(page: Page): Promise<void> {
    const deadline = Date.now() + Math.min(4000, this.actionTimeoutMs);
    const graceDeadline = Date.now() + 120;
    let sawUploadIndicator = false;
    let uploadFinishedAt: number | null = null;

    while (Date.now() < deadline) {
      const status = await page
        .evaluate(() => {
          const scope = document.querySelector('[role="main"]') ?? document.querySelector('main') ?? document.body;
          const progressCount = scope.querySelectorAll('[role="progressbar"]').length;
          const previewCount = scope.querySelectorAll(
            '[aria-label*="Gỡ" i], [aria-label*="Remove" i], [aria-label*="Xóa tệp" i], [aria-label*="Xóa ảnh" i], [aria-label*="Xóa video" i]'
          ).length;
          return { progressCount, previewCount };
        })
        .catch(() => ({ progressCount: 0, previewCount: 0 }));

      if (status.progressCount > 0) {
        sawUploadIndicator = true;
        uploadFinishedAt = null;
      }
      if (status.progressCount === 0 && status.previewCount > 0) {
        return;
      }
      if (sawUploadIndicator && status.progressCount === 0) {
        if (uploadFinishedAt === null) {
          uploadFinishedAt = Date.now();
        } else if (Date.now() - uploadFinishedAt >= 100) {
          return;
        }
      }
      if (!sawUploadIndicator && Date.now() >= graceDeadline) {
        return;
      }
      await page.waitForTimeout(30);
    }
  }

  private async triggerNativeLikeButton(
    page: Page,
    textbox: Locator,
    likeButtonLocator: Locator
  ): Promise<void> {
    // 1. Wait briefly for Enter to clear the textbox so Messenger remounts the Like button
    const clearDeadline = Date.now() + 1500;
    while (Date.now() < clearDeadline) {
      const remainingText = await textbox.innerText({ timeout: 300 }).catch(() => '');
      if (remainingText.trim().length === 0) {
        break;
      }
      await page.waitForTimeout(20);
    }

    await likeButtonLocator
      .waitFor({ state: 'visible', timeout: Math.min(2500, this.actionTimeoutMs) })
      .catch(() => {});

    const btnInfo = await likeButtonLocator
      .evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const topEl =
          rect.width > 0 && rect.height > 0 ? document.elementFromPoint(cx, cy) : null;
        const hitTestOk = Boolean(topEl && (el === topEl || el.contains(topEl)));
        const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
        const props = propsKey
          ? ((el as unknown as Record<string, unknown>)[propsKey] as
              | Record<string, unknown>
              | undefined)
          : undefined;
        const hasReactKeyDown = Boolean(props && typeof props.onKeyDown === 'function');
        return { hitTestOk, hasReactKeyDown };
      })
      .catch(() => ({ hitTestOk: false, hasReactKeyDown: false }));

    if (btnInfo.hitTestOk) {
      try {
        await likeButtonLocator.click({ timeout: Math.min(1500, this.actionTimeoutMs) });
        return;
      } catch {
        // Fall through to focus+Enter / DOM click if overlay appeared mid-click
      }
    }

    if (btnInfo.hasReactKeyDown) {
      await likeButtonLocator
        .evaluate((el) => {
          (el as HTMLElement).focus();
        })
        .catch(() => {});
      await page.keyboard.press('Enter');
      return;
    }

    await likeButtonLocator
      .evaluate((el) => {
        (el as HTMLElement).click();
      })
      .catch(() => {});
  }

  private async hasNativeStickerSender(page: Page): Promise<boolean> {
    return page
      .evaluate((selector) => {
        const btns = Array.from(document.querySelectorAll(selector));
        const btn = btns.at(-1);
        if (!btn) return false;
        const fk = Object.keys(btn).find(
          (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
        );
        if (!fk) return false;
        let cur = (btn as unknown as Record<string, unknown>)[fk] as
          | { memoizedProps?: Record<string, unknown>; return?: unknown }
          | null
          | undefined;
        for (let d = 0; cur && typeof cur === 'object' && d < 35; d++) {
          const p = cur.memoizedProps;
          if (p && typeof p === 'object') {
            const ep = p.entrypointProps as Record<string, unknown> | undefined;
            if (ep && typeof ep.onSelect === 'function') return true;
            const pp = p.popoverProps as Record<string, unknown> | undefined;
            const op = pp?.otherProps as Record<string, unknown> | undefined;
            if (op && typeof op.onSelect === 'function') return true;
          }
          cur = cur.return as typeof cur;
        }
        return false;
      }, NATIVE_STICKER_BTN_SELECTOR)
      .catch(() => false);
  }

  private async triggerNativeSticker(
    page: Page,
    textbox: Locator,
    stickerId: string,
    stickerUri: string,
    stickerLabel: string
  ): Promise<boolean> {
    // Wait briefly for Enter to clear the textbox so header message commits before the sticker
    const clearDeadline = Date.now() + 1500;
    while (Date.now() < clearDeadline) {
      const remainingText = await textbox.innerText({ timeout: 300 }).catch(() => '');
      if (remainingText.trim().length === 0) {
        break;
      }
      await page.waitForTimeout(20);
    }

    return page
      .evaluate(
        (args) => {
          const btns = Array.from(document.querySelectorAll(args.selector));
          const btn = btns.at(-1);
          if (!btn) return false;
          const fk = Object.keys(btn).find(
            (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
          );
          if (!fk) return false;

          type StickerOnSelectFn = (
            sticker: { stickerID: string },
            media: { uri: string; animated_uri: string },
            label: string
          ) => unknown;

          let cur = (btn as unknown as Record<string, unknown>)[fk] as
            | { memoizedProps?: Record<string, unknown>; return?: unknown }
            | null
            | undefined;
          let onSelectFn: StickerOnSelectFn | null = null;

          for (let d = 0; cur && typeof cur === 'object' && d < 35; d++) {
            const p = cur.memoizedProps;
            if (p && typeof p === 'object') {
              const ep = p.entrypointProps as Record<string, unknown> | undefined;
              if (ep && typeof ep.onSelect === 'function') {
                onSelectFn = ep.onSelect as StickerOnSelectFn;
                break;
              }
              const pp = p.popoverProps as Record<string, unknown> | undefined;
              const op = pp?.otherProps as Record<string, unknown> | undefined;
              if (op && typeof op.onSelect === 'function') {
                onSelectFn = op.onSelect as StickerOnSelectFn;
                break;
              }
            }
            cur = cur.return as typeof cur;
          }

          if (!onSelectFn) return false;
          try {
            onSelectFn(
              { stickerID: args.stickerId },
              { uri: args.stickerUri, animated_uri: args.stickerUri },
              args.stickerLabel
            );
            return true;
          } catch {
            return false;
          }
        },
        {
          selector: NATIVE_STICKER_BTN_SELECTOR,
          stickerId,
          stickerUri,
          stickerLabel
        }
      )
      .catch(() => false);
  }

  private async dismissBlockingOverlays(page: Page): Promise<void> {
    const confirmSkipSelector = [
      '[role="dialog"] [aria-label="Không khôi phục tin nhắn"]',
      '[role="dialog"] [aria-label="Don\'t restore messages"]',
      '[role="dialog"] [aria-label="Continue without restoring"]',
      '[role="dialog"] [aria-label="Tiếp tục mà không khôi phục"]'
    ].join(', ');
    const closeSelector =
      '[role="dialog"] [aria-label="Đóng"], [role="dialog"] [aria-label="Close"]';

    try {
      for (let round = 0; round < 3; round++) {
        const dialogCount = await page.locator('[role="dialog"]').count().catch(() => 0);
        if (dialogCount === 0) {
          return;
        }

        const confirmBtns = page.locator(confirmSkipSelector);
        const confirmCount = await confirmBtns.count().catch(() => 0);
        let clicked = false;
        if (confirmCount > 0) {
          for (let i = confirmCount - 1; i >= 0; i--) {
            const btn = confirmBtns.nth(i);
            if (await btn.isVisible().catch(() => false)) {
              await btn.click({ timeout: 800 }).catch(() => {});
              clicked = true;
              break;
            }
          }
        }

        if (!clicked) {
          const closeBtns = page.locator(closeSelector);
          const closeCount = await closeBtns.count().catch(() => 0);
          for (let i = closeCount - 1; i >= 0; i--) {
            const btn = closeBtns.nth(i);
            if (await btn.isVisible().catch(() => false)) {
              await btn.click({ timeout: 800 }).catch(() => {});
              clicked = true;
              break;
            }
          }
        }

        if (!clicked) {
          await page.keyboard.press('Escape').catch(() => {});
        }
        await page.waitForTimeout(180);
      }
    } catch {
      // Ignore overlay dismissal errors and fall back to focus+Enter
    }
  }

  private async resolveComposerTextbox(page: Page): Promise<Locator> {
    const anyTextbox = page.locator('[role="textbox"][contenteditable="true"]');
    await anyTextbox.first().waitFor({ state: 'visible', timeout: this.actionTimeoutMs });

    const mainTextbox = page.locator(
      '[role="main"] [role="textbox"][contenteditable="true"], main [role="textbox"][contenteditable="true"]'
    );
    const chosen = (await mainTextbox.count()) > 0 ? mainTextbox.last() : anyTextbox.last();
    await chosen.waitFor({ state: 'visible', timeout: this.actionTimeoutMs });
    return chosen;
  }

  private async resolveFileInput(page: Page): Promise<Locator> {
    const anyFileInput = page.locator('input[type="file"]');
    await anyFileInput.first().waitFor({ state: 'attached', timeout: this.actionTimeoutMs });

    const candidates = [
      '[role="main"] input[type="file"][multiple], main input[type="file"][multiple]',
      'input[type="file"][multiple]',
      '[role="main"] input[type="file"], main input[type="file"]'
    ];

    for (const selector of candidates) {
      const loc = page.locator(selector);
      if ((await loc.count()) > 0) {
        return loc.first();
      }
    }

    return anyFileInput.first();
  }
}
