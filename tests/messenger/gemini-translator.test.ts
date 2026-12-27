import { describe, expect, it, vi } from 'vitest';
import type { AppLogger } from '../../src/shared/types.js';
import {
  DEFAULT_GEMINI_MODEL,
  GEMINI_API_REVISION,
  GEMINI_INTERACTIONS_ENDPOINT,
  GeminiTranslator,
  SKIP_TRANSLATION_TOKEN,
} from '../../src/messenger/gemini-translator.js';

function createLogger(): AppLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function serializedLogArgs(logger: AppLogger): string {
  const warnMock = vi.mocked(logger.warn);
  const infoMock = vi.mocked(logger.info);
  const errorMock = vi.mocked(logger.error);
  return JSON.stringify([warnMock.mock.calls, infoMock.mock.calls, errorMock.mock.calls]);
}

describe('GeminiTranslator', () => {
  it('sends expected endpoint, method, headers, and body without sampling params', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      createJsonResponse({
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: 'Tối nay đi ăn không?' }],
          },
        ],
      }),
    );

    const translator = new GeminiTranslator({ fetchFn });
    const result = await translator.translateChineseToVietnamese({
      apiKey: '  secret-api-key-123  ',
      senderName: 'Linh',
      text: '今晚去吃饭吗？',
      context: [],
    });

    expect(result).toBe('Tối nay đi ăn không?');
    expect(fetchFn).toHaveBeenCalledTimes(1);

    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(GEMINI_INTERACTIONS_ENDPOINT);
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(init?.method).toBe('POST');

    const headers = new Headers(init?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('x-goog-api-key')).toBe('secret-api-key-123');
    expect(headers.get('api-revision')).toBe(GEMINI_API_REVISION);
    expect(GEMINI_API_REVISION).toBe('2026-05-20');

    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(body.model).toBe(DEFAULT_GEMINI_MODEL);
    expect(DEFAULT_GEMINI_MODEL).toBe('gemini-3.5-flash-lite');
    expect(body.store).toBe(false);
    expect(body.generation_config).toEqual({ max_output_tokens: 500 });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
    expect(typeof body.system_instruction).toBe('string');
    expect(String(body.system_instruction)).toContain(SKIP_TRANSLATION_TOKEN);
  });

  it('uses custom trimmed model when provided', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      createJsonResponse({
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Chào' }] }],
      }),
    );

    const translator = new GeminiTranslator({ fetchFn });
    await translator.translateChineseToVietnamese({
      apiKey: 'key-1',
      model: '  gemini-3.5-flash  ',
      senderName: 'A',
      text: '你好',
      context: [],
    });

    const body = JSON.parse(String(fetchFn.mock.calls[0][1]?.body)) as Record<string, unknown>;
    expect(body.model).toBe('gemini-3.5-flash');
  });

  it('formats context oldest to newest followed by target message', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      createJsonResponse({
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Ok đi luôn' }] }],
      }),
    );

    const translator = new GeminiTranslator({ fetchFn });
    await translator.translateChineseToVietnamese({
      apiKey: 'key-1',
      senderName: 'Charlie',
      text: '好啊走吧',
      context: [
        { senderName: 'Alice', textContent: 'Tối nay rảnh không?' },
        { senderName: 'Bob', textContent: 'Đi lẩu đi' },
      ],
    });

    const body = JSON.parse(String(fetchFn.mock.calls[0][1]?.body)) as { input: string };
    const idxAlice = body.input.indexOf('[Alice]: Tối nay rảnh không?');
    const idxBob = body.input.indexOf('[Bob]: Đi lẩu đi');
    const idxCharlie = body.input.indexOf('[Charlie]: 好啊走吧');

    expect(idxAlice).toBeGreaterThanOrEqual(0);
    expect(idxBob).toBeGreaterThan(idxAlice);
    expect(idxCharlie).toBeGreaterThan(idxBob);
  });

  it('truncates context messages at 400 chars and target text at 2000 chars', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      createJsonResponse({
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'OK' }] }],
      }),
    );

    const longContext = 'c'.repeat(550);
    const longTarget = '中'.repeat(2400);

    const translator = new GeminiTranslator({ fetchFn });
    await translator.translateChineseToVietnamese({
      apiKey: 'key-1',
      senderName: 'Target',
      text: longTarget,
      context: [{ senderName: 'Ctx', textContent: longContext }],
    });

    const body = JSON.parse(String(fetchFn.mock.calls[0][1]?.body)) as { input: string };
    expect(body.input).toContain(`[Ctx]: ${'c'.repeat(400)}`);
    expect(body.input).not.toContain('c'.repeat(401));
    expect(body.input).toContain(`[Target]: ${'中'.repeat(2000)}`);
    expect(body.input).not.toContain('中'.repeat(2001));
  });

  it('parses only model_output text parts, concatenates them, and strips clean outer quotes', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      createJsonResponse({
        steps: [
          { type: 'thought', content: [{ type: 'text', text: 'internal reasoning' }] },
          {
            type: 'model_output',
            content: [
              { type: 'text', text: '  "Hôm nay ' },
              { type: 'image', data: 'ignored' },
              { type: 'text', text: 'trời đẹp quá"  ' },
            ],
          },
          { type: 'model_output', content: [{ type: 'text', text: '' }] },
        ],
      }),
    );

    const translator = new GeminiTranslator({ fetchFn });
    const result = await translator.translateChineseToVietnamese({
      apiKey: 'key-1',
      senderName: 'An',
      text: '今天天气真好',
      context: [],
    });

    expect(result).toBe('Hôm nay trời đẹp quá');
  });

  it('keeps interior quotes when response is not cleanly wrapped in a single pair', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      createJsonResponse({
        steps: [
          {
            type: 'model_output',
            content: [{ type: 'text', text: '"Đi" hay "ở"?' }],
          },
        ],
      }),
    );

    const translator = new GeminiTranslator({ fetchFn });
    const result = await translator.translateChineseToVietnamese({
      apiKey: 'key-1',
      senderName: 'An',
      text: '“走”还是“留”？',
      context: [],
    });

    expect(result).toBe('"Đi" hay "ở"?');
  });

  it('returns null on __SKIP__, quoted __SKIP__, or empty output', async () => {
    const responses = [
      { steps: [{ type: 'model_output', content: [{ type: 'text', text: SKIP_TRANSLATION_TOKEN }] }] },
      { steps: [{ type: 'model_output', content: [{ type: 'text', text: `"${SKIP_TRANSLATION_TOKEN}"` }] }] },
      { steps: [{ type: 'model_output', content: [{ type: 'text', text: '   ' }] }] },
      { steps: [{ type: 'model_output', content: [{ type: 'text', text: '""' }] }] },
      { steps: [] },
    ];

    for (const payload of responses) {
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(createJsonResponse(payload));
      const translator = new GeminiTranslator({ fetchFn });
      const result = await translator.translateChineseToVietnamese({
        apiKey: 'key-1',
        senderName: 'An',
        text: 'hello',
        context: [],
      });
      expect(result).toBeNull();
    }
  });

  it('returns null immediately without calling fetch when apiKey or text is blank', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const translator = new GeminiTranslator({ fetchFn });

    expect(
      await translator.translateChineseToVietnamese({
        apiKey: '   ',
        senderName: 'An',
        text: '你好',
        context: [],
      }),
    ).toBeNull();

    expect(
      await translator.translateChineseToVietnamese({
        apiKey: 'key-1',
        senderName: 'An',
        text: '   ',
        context: [],
      }),
    ).toBeNull();

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('returns null and warns without leaking apiKey on HTTP 429', async () => {
    const secret = 'AIzaSuperSecretKeyValue999';
    const logger = createLogger();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(`Rate limited for key ${secret}`, { status: 429 }),
    );

    const translator = new GeminiTranslator({ fetchFn, logger });
    const result = await translator.translateChineseToVietnamese({
      apiKey: secret,
      senderName: 'An',
      text: '你好',
      context: [],
    });

    expect(result).toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(serializedLogArgs(logger)).not.toContain(secret);
  });

  it('aborts on timeout, returns null, and warns without leaking apiKey', async () => {
    const secret = 'AIzaTimeoutSecretKey888';
    const logger = createLogger();
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            return;
          }
          if (signal.aborted) {
            reject(Object.assign(new Error(`aborted ${secret}`), { name: 'AbortError' }));
            return;
          }
          signal.addEventListener('abort', () => {
            reject(Object.assign(new Error(`aborted ${secret}`), { name: 'AbortError' }));
          });
        }),
    );

    const translator = new GeminiTranslator({ fetchFn, timeoutMs: 25, logger });
    const result = await translator.translateChineseToVietnamese({
      apiKey: secret,
      senderName: 'An',
      text: '你好',
      context: [],
    });

    expect(result).toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(serializedLogArgs(logger)).not.toContain(secret);
  });

  it('returns null and warns without leaking apiKey on invalid JSON or network error', async () => {
    const secret = 'AIzaErrorSecretKey777';
    const logger = createLogger();
    const invalidJsonFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('{not-json', { status: 200 }),
    );

    const translator1 = new GeminiTranslator({ fetchFn: invalidJsonFetch, logger });
    expect(
      await translator1.translateChineseToVietnamese({
        apiKey: secret,
        senderName: 'An',
        text: '你好',
        context: [],
      }),
    ).toBeNull();

    const networkFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error(`network failure with ${secret}`));
    const translator2 = new GeminiTranslator({ fetchFn: networkFetch, logger });
    expect(
      await translator2.translateChineseToVietnamese({
        apiKey: secret,
        senderName: 'An',
        text: '你好',
        context: [],
      }),
    ).toBeNull();

    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(serializedLogArgs(logger)).not.toContain(secret);
  });
});
