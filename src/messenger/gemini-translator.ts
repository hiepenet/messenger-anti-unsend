import type { AppLogger } from '../shared/types.js';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const GEMINI_INTERACTIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';
export const GEMINI_API_REVISION = '2026-05-20';
export const SKIP_TRANSLATION_TOKEN = '__SKIP__';

const MAX_CONTEXT_CHARS = 400;
const MAX_TARGET_CHARS = 2000;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_TOKENS = 500;

const SYSTEM_INSTRUCTION = [
  'You are a Chinese-to-Vietnamese translator for a friends group chat.',
  'Use the recent chat context to choose natural Vietnamese pronouns and tone.',
  'Return ONLY the Vietnamese translation of the target message, with no explanation and no surrounding quotes.',
  'If the target message mixes Chinese and Vietnamese, keep already-clear Vietnamese parts natural.',
  `If the target message is not Chinese or is only a proper name or symbol, return the exact token ${SKIP_TRANSLATION_TOKEN}.`,
].join(' ');

export interface TranslationContextMessage {
  senderName: string;
  textContent: string;
}

export interface TranslateRequest {
  apiKey: string;
  model?: string;
  senderName: string;
  text: string;
  context: TranslationContextMessage[];
}

export interface GeminiTranslatorOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  logger?: AppLogger;
}

function redactSecret(message: string, secret: string): string {
  if (!secret) {
    return message;
  }
  return message.split(secret).join('[REDACTED]');
}

function formatInput(req: TranslateRequest): string {
  const contextLines = req.context
    .map((entry) => {
      const text = entry.textContent.trim().slice(0, MAX_CONTEXT_CHARS);
      return text ? `[${entry.senderName}]: ${text}` : '';
    })
    .filter(Boolean);

  const targetLine = `[${req.senderName}]: ${req.text.trim().slice(0, MAX_TARGET_CHARS)}`;
  if (contextLines.length === 0) {
    return `Target message:\n${targetLine}`;
  }

  return `Recent context:\n${contextLines.join('\n')}\n\nTarget message:\n${targetLine}`;
}

function extractModelText(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  const steps = (payload as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) {
    return null;
  }

  let output = '';
  for (const step of steps) {
    if (!step || typeof step !== 'object' || (step as { type?: unknown }).type !== 'model_output') {
      continue;
    }
    const content = (step as { content?: unknown }).content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const part of content) {
      if (
        part &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string'
      ) {
        output += (part as { text: string }).text;
      }
    }
  }

  let cleaned = output.trim();
  if (
    cleaned.length >= 2 &&
    cleaned.startsWith('"') &&
    cleaned.endsWith('"') &&
    !cleaned.slice(1, -1).includes('"')
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  if (!cleaned || cleaned === SKIP_TRANSLATION_TOKEN) {
    return null;
  }

  return cleaned;
}

export class GeminiTranslator {
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly logger?: AppLogger;

  constructor(options: GeminiTranslatorOptions = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.logger = options.logger;
  }

  async translateChineseToVietnamese(req: TranslateRequest): Promise<string | null> {
    const apiKey = req.apiKey.trim();
    const text = req.text.trim();
    if (!apiKey || !text) {
      return null;
    }

    const model = req.model?.trim() || DEFAULT_GEMINI_MODEL;
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchFn(GEMINI_INTERACTIONS_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
          'Api-Revision': GEMINI_API_REVISION,
        },
        body: JSON.stringify({
          model,
          store: false,
          system_instruction: SYSTEM_INSTRUCTION,
          input: formatInput(req),
          generation_config: {
            max_output_tokens: MAX_OUTPUT_TOKENS,
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        this.logger?.warn('Gemini translation request failed', {
          status: response.status,
          model,
        });
        return null;
      }

      const payload: unknown = await response.json();
      return extractModelText(payload);
    } catch (error) {
      const isAbort = error instanceof Error && error.name === 'AbortError';
      const rawMessage = error instanceof Error ? error.message : String(error);
      this.logger?.warn(
        isAbort ? 'Gemini translation request timed out' : 'Gemini translation request error',
        {
          model,
          timeoutMs: isAbort ? this.timeoutMs : undefined,
          error: redactSecret(redactSecret(rawMessage, req.apiKey), apiKey),
        },
      );
      return null;
    } finally {
      clearTimeout(timeoutHandle);
    }
  }
}
