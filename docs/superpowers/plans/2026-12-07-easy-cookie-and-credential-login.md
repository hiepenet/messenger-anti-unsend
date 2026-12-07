# Easy Multi-Format Cookie & Facebook Credential Login Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable frictionless Facebook onboarding via 5 cookie formats (Quick `c_user` + `xs` fields, raw `Cookie:` header string, Netscape `cookies.txt`, `.json`/`.txt` file upload, plus existing JSON/Base64) and direct Facebook email/password login (`ws3-fca` -> AppState cookies only, zero password storage) inside a 3-tab Dashboard dialog.

**Architecture:** Extend `src/messenger/mqtt-types.ts` to normalize quick cookie fields, raw HTTP `Cookie:` headers, and Netscape `cookies.txt` alongside JSON/Base64, and add non-destructive `connectWithCredentials` across `Ws3FcaTransport` and `SessionManager` so credential login authenticates and validates `c_user`/`xs` cookies before touching any running client or database state. Expose `{ quickCookies }` on `POST /api/session/appstate` and add `POST /api/session/credentials`, wired to a 3-tab React modal in `src/ui/views/OverviewView.tsx`.

**Tech Stack:** TypeScript 5.7 (ESM / NodeNext), Node.js, `ws3-fca` 3.5.2, Fastify 5, `@libsql/client` (Turso / local SQLite), React 19, Tailwind CSS 4, Vite 6, Vitest 3 (`node` + `jsdom`).

**Spec:** `docs/superpowers/specs/2026-12-07-easy-cookie-and-credential-login-design.md`

## Global Constraints

- Never persist, log, or echo raw Facebook `password`, `email`, `fbAppStateJson`, or `adminPassword` in any DB column, server log, REST response, or WebSocket event.
- Never solve, click through, or bypass CAPTCHAs, 2FA, or Facebook checkpoints; surface an honest Vietnamese message guiding 2FA/checkpoint users to the Cookie tabs.
- Preserve `=` characters inside cookie values (e.g., Base64/URL-encoded `=` padding in `xs` or `fr`) by splitting raw `Cookie:` header segments at the first `=` only (`indexOf('=')`).
- Trim `email` on credential login, but never `.trim()` spaces inside `password` (validate `password.length > 0`).
- Failed credential logins (`SessionManager.connectWithCredentials` / `POST /api/session/credentials`) must return HTTP `400 { error }` and leave any existing active `client`, `status`, `lastError`, `lastErrorAt`, and `fbAppStateJson` completely untouched.
- Never touch `D:\messenger-anti-unsend\data\` in tests; use `:memory:` `AppDatabase` and temporary OS directories.

## Review Focus

1. **`=` padding and encoded tokens inside raw `Cookie:` header values (`Cookie: datr=ab==; c_user=100012345; xs=44%3Axyz=123==`):** `normalizeAppStateInput` strips the optional `Cookie:` prefix, splits each `;` segment on the first `=` only, and preserves `44%3Axyz=123==` and `ab==` verbatim. *(Pinned in Task 1)*
2. **Netscape `cookies.txt` `#HttpOnly_.facebook.com` lines mixed with `#` comment headers:** `normalizeAppStateInput` strips `#HttpOnly_` so `HttpOnly` cookies like `xs` are parsed with `domain: '.facebook.com'` while real `#` comment lines are ignored. *(Pinned in Task 1)*
3. **Failed credential login during an active `MONITORING` session, and recovery from prior `AUTH_REQUIRED` (`intentionallyStopped === true`):** `SessionManager.connectWithCredentials` leaves an active `MONITORING` session (`client`, `status`, `lastError`, `fbAppStateJson`) untouched when login fails, yet still allows a subsequent valid credential login to recover cleanly out of `AUTH_REQUIRED` into `MONITORING`. *(Pinned in Task 1)*
4. **Passwords with leading/trailing spaces (`"  my pass 123  "`) and zero secret leakage on failure:** `SessionManager.connectWithCredentials` and `POST /api/session/credentials` pass `password` untrimmed while trimming `email`, and never write or echo `password`/`email` in DB `settings`, logger calls, HTTP payloads, or WS broadcasts. *(Pinned in Task 1 & Task 2)*
5. **Client-side `> 256 KB` file upload rejection in Tab 2 and password state cleanup in Tab 3:** Selecting a `.json`/`.txt` file over `262,144` bytes in `OverviewView` shows a Vietnamese validation error without submitting, and closing or succeeding in the modal clears the password input from DOM state. *(Pinned in Task 3)*

---

## File Map

- `src/shared/types.ts` — Add browser-safe `QuickCookieInput` interface shared by server and Vite UI.
- `src/types/ws3-fca.d.ts` — Widen `Ws3FcaLoginFn` credentials parameter to `{ appState?: unknown; email?: string; password?: string }`.
- `src/messenger/mqtt-types.ts` — Re-export `QuickCookieInput`, implement `buildAppStateFromQuickFields()`, extend `normalizeAppStateInput()` for Netscape `cookies.txt` and raw `Cookie:` header strings, and add optional `connectWithCredentials?` to `MessengerTransport`.
- `src/messenger/ws3-transport.ts` — Implement `Ws3FcaTransport.connectWithCredentials({ email, password })` and translate `"Wrong password / email"` into actionable Vietnamese text.
- `src/messenger/session-manager.ts` — Implement non-destructive `SessionManager.connectWithCredentials(rawEmail, rawPassword)` with `stopEpoch` cancellation guard.
- `src/server/app-server.ts` — Extend `SessionController`, add `{ quickCookies }` branch to `POST /api/session/appstate`, and add `POST /api/session/credentials` (`bodyLimit: 16 KB`).
- `src/ui/api.ts` — Add `SaveAppStatePayload`, `SessionAuthResponse`, widened `saveSessionAppState()`, and `loginWithCredentials()`.
- `src/ui/App.tsx` — Pass widened `onSaveAppState` and `onLoginWithCredentials` to `OverviewView`, and update top banner CTA label.
- `src/ui/views/OverviewView.tsx` — Replace single-textarea cookie modal with the 3-tab `Kết nối tài khoản phụ Facebook` modal (`Nhập nhanh (c_user & xs)`, `Dán Cookie / Tải tệp`, `Tài khoản & Mật khẩu`).
- `tests/messenger/mqtt-session-and-discovery.test.ts` — Unit tests for multi-format cookies, `Ws3FcaTransport.connectWithCredentials`, and `SessionManager.connectWithCredentials`.
- `tests/server/app-server.test.ts` — Integration tests for `POST /api/session/appstate` (`quickCookies` + raw header) and `POST /api/session/credentials`.
- `tests/ui/overview-auth-modal.test.ts` — `jsdom` tests for `src/ui/api.ts` and the 3-tab `OverviewView` auth modal.

> **Parallel Execution Note:** Task 1 establishes shared types and session contracts. Once Task 1 is complete, **Task 2** (Fastify server) and **Task 3** (React UI) touch completely disjoint files and can be executed in parallel.

---

### Task 1: Multi-Format Cookie Parser & Credential Login Session Layer

**Files:**
- Modify: `src/shared/types.ts:140-160`
- Modify: `src/types/ws3-fca.d.ts:167-172`
- Modify: `src/messenger/mqtt-types.ts:68-75,142-225`
- Modify: `src/messenger/ws3-transport.ts:1385-1449`
- Modify: `src/messenger/session-manager.ts:48-120,161-199`
- Test: `tests/messenger/mqtt-session-and-discovery.test.ts`

**Interfaces:**
- Consumes: existing `AppDatabase`, `Ws3FcaApi`, `FcaCookieEntry`, `MessengerApiClient`, `formatErrorDetail`, `isFatalFacebookAuthError`.
- Produces:
  - `src/shared/types.ts` & re-exported from `src/messenger/mqtt-types.ts`:
    ```ts
    export interface QuickCookieInput {
      cUser: string;
      xs: string;
      datr?: string;
      sb?: string;
      fr?: string;
    }
    ```
  - `src/types/ws3-fca.d.ts`:
    ```ts
    export type Ws3FcaLoginCredentials = {
      appState?: unknown;
      email?: string;
      password?: string;
    };
    export type Ws3FcaLoginFn = (
      credentials: Ws3FcaLoginCredentials,
      options: Ws3FcaLoginOptions,
      callback: (err: unknown, api?: Ws3FcaApi) => void
    ) => unknown;
    ```
  - `src/messenger/mqtt-types.ts`:
    ```ts
    export function buildAppStateFromQuickFields(input: QuickCookieInput): {
      cookies: FcaCookieEntry[];
      cUserId: string;
    };

    export interface MessengerTransport {
      connect(appState: FcaCookieEntry[]): Promise<MessengerApiClient>;
      connectWithCredentials?(credentials: {
        email: string;
        password: string;
      }): Promise<MessengerApiClient>;
    }
    ```
  - `src/messenger/ws3-transport.ts`:
    `Ws3FcaTransport.connectWithCredentials(credentials: { email: string; password: string }): Promise<MessengerApiClient>`
  - `src/messenger/session-manager.ts`:
    `SessionManager.connectWithCredentials(rawEmail: string, rawPassword: string): Promise<boolean>`

- [ ] **Step 1: Write failing tests for multi-format cookies, `Ws3FcaTransport.connectWithCredentials`, and `SessionManager.connectWithCredentials` in `tests/messenger/mqtt-session-and-discovery.test.ts`**

Add imports `buildAppStateFromQuickFields` from `../../src/messenger/mqtt-types.js` and append tests covering Review Focus #1–#4:

```ts
describe('Multi-format cookie parsing & buildAppStateFromQuickFields', () => {
  it('parses raw HTTP Cookie header string and preserves = padding inside values (Review Focus #1)', () => {
    const raw =
      'Cookie: datr=ab==; c_user=1000555666777; xs=44%3Axyz=123==; sb=sb_tok; wd=1920x953';
    const res = normalizeAppStateInput(raw);
    expect(res.cUserId).toBe('1000555666777');
    expect(res.cookies).toEqual(
      expect.arrayContaining([
        { key: 'datr', value: 'ab==', domain: '.facebook.com', path: '/' },
        { key: 'c_user', value: '1000555666777', domain: '.facebook.com', path: '/' },
        { key: 'xs', value: '44%3Axyz=123==', domain: '.facebook.com', path: '/' },
        { key: 'sb', value: 'sb_tok', domain: '.facebook.com', path: '/' }
      ])
    );
  });

  it('parses Netscape cookies.txt including #HttpOnly_.facebook.com lines while ignoring comments (Review Focus #2)', () => {
    const netscape = [
      '# Netscape HTTP Cookie File',
      '# https://curl.se/docs/http-cookies.html',
      '',
      '.facebook.com\tTRUE\t/\tTRUE\t1799999999\tc_user\t1000888777666',
      '#HttpOnly_.facebook.com\tTRUE\t/\tTRUE\t1799999999\txs\t29%3AhttpOnlyXs%3D%3D',
      '#HttpOnly_.messenger.com\tTRUE\t/chat\tTRUE\t1799999999\tdatr\tdatr_netscape'
    ].join('\n');

    const res = normalizeAppStateInput(netscape);
    expect(res.cUserId).toBe('1000888777666');
    expect(res.cookies).toEqual([
      { key: 'c_user', value: '1000888777666', domain: '.facebook.com', path: '/' },
      { key: 'xs', value: '29%3AhttpOnlyXs%3D%3D', domain: '.facebook.com', path: '/' },
      { key: 'datr', value: 'datr_netscape', domain: '.messenger.com', path: '/chat' }
    ]);
  });

  it('builds normalized cookies via buildAppStateFromQuickFields and rejects invalid c_user or empty xs', () => {
    const built = buildAppStateFromQuickFields({
      cUser: ' 1000123987654 ',
      xs: ' xs_quick_val== ',
      datr: ' datr_q ',
      sb: '   '
    });
    expect(built.cUserId).toBe('1000123987654');
    expect(built.cookies).toEqual([
      { key: 'c_user', value: '1000123987654', domain: '.facebook.com', path: '/' },
      { key: 'xs', value: 'xs_quick_val==', domain: '.facebook.com', path: '/' },
      { key: 'datr', value: 'datr_q', domain: '.facebook.com', path: '/' }
    ]);

    expect(() => buildAppStateFromQuickFields({ cUser: '0', xs: 'ok' })).toThrow(/c_user/);
    expect(() => buildAppStateFromQuickFields({ cUser: 'abc', xs: 'ok' })).toThrow(/c_user/);
    expect(() => buildAppStateFromQuickFields({ cUser: '1000123', xs: '   ' })).toThrow(/xs/);
  });
});

describe('Ws3FcaTransport.connectWithCredentials & SessionManager.connectWithCredentials', () => {
  it('invokes ws3-fca login with { email, password } and translates Wrong password / email into Vietnamese', async () => {
    const capturedCreds: unknown[] = [];
    const okTransport = new Ws3FcaTransport({
      login: (creds, _opts, cb) => {
        capturedCreds.push(creds);
        cb(null, {
          getCurrentUserID: () => '1000333222111',
          getAppState: () => makeValidC3CCookies('1000333222111', 'xs_from_login'),
          getUserInfo: async () => ({ '1000333222111': { name: 'Clone Cred' } }),
          getThreadList: async () => [],
          sendMessage: async () => ({ messageID: 'm1' }),
          listenMqtt: () => () => {}
        });
      }
    });

    const client = await okTransport.connectWithCredentials({
      email: 'bot@example.com',
      password: '  spaced pass  '
    });
    expect(capturedCreds[0]).toEqual({
      email: 'bot@example.com',
      password: '  spaced pass  '
    });
    expect(client.getCurrentUserId()).toBe('1000333222111');

    const badTransport = new Ws3FcaTransport({
      login: (_creds, _opts, cb) => {
        cb(new Error('Wrong password / email'));
      }
    });
    let capturedErr: unknown;
    try {
      await badTransport.connectWithCredentials({ email: 'bot@example.com', password: 'bad' });
    } catch (err) {
      capturedErr = err;
    }
    expect(capturedErr).toBeInstanceOf(Error);
    expect((capturedErr as Error).message).toMatch(/sai email\/mật khẩu[\s\S]*2FA\/checkpoint/i);
    expect(isFatalFacebookAuthError(capturedErr)).toBe(true);
  });

  it('preserves active MONITORING session on failed credential login, recovers from AUTH_REQUIRED on valid login, clears stale groups on UID switch, and never logs or stores password (Review Focus #3 & #4)', async () => {
    const db = await AppDatabase.open(':memory:');
    const logger = createMemoryLogger();
    const activeClient = createMockClient({
      getCurrentUserId: vi.fn(() => '1000111111111'),
      getAppState: vi.fn(() => makeValidC3CCookies('1000111111111', 'xs_active_1'))
    });
    const newAccountClient = createMockClient({
      getCurrentUserId: vi.fn(() => '1000222222222'),
      getUserInfo: vi.fn(async () => ({ '1000222222222': { name: 'Tài Khoản Mới' } })),
      getAppState: vi.fn(() => makeValidC3CCookies('1000222222222', 'xs_new_2'))
    });

    const connectWithCredentialsMock = vi.fn<
      (creds: { email: string; password: string }) => Promise<MessengerApiClient>
    >();
    const transport: MessengerTransport = {
      connect: vi.fn(async () => activeClient),
      connectWithCredentials: connectWithCredentialsMock
    };

    const manager = new SessionManager({ db, transport, logger });

    try {
      await manager.connectWithAppState(JSON.stringify(makeValidC3CCookies('1000111111111', 'xs_active_1')));
      await db.upsertGroups([
        {
          threadId: 'g-old',
          threadUrl: 'https://www.messenger.com/t/g-old',
          name: 'Nhóm Cũ',
          avatarUrl: null
        }
      ]);
      expect(manager.getStatus()).toBe('MONITORING');

      // Empty email / empty password rejected before touching session
      await expect(manager.connectWithCredentials('   ', 'secret')).rejects.toThrow(/Email/i);
      await expect(manager.connectWithCredentials('user@example.com', '')).rejects.toThrow(/mật khẩu/i);

      // Failed credential login while MONITORING leaves activeClient, status, lastError, and cookies untouched
      const secretPw = '  my super secret pw  ';
      connectWithCredentialsMock.mockRejectedValueOnce(
        new Error(
          'Đăng nhập Facebook thất bại: sai email/mật khẩu, tài khoản bật 2FA/checkpoint, hoặc bị chặn từ IP server.'
        )
      );
      await expect(
        manager.connectWithCredentials('  user@example.com  ', secretPw)
      ).rejects.toThrow(/2FA\/checkpoint/);

      expect(connectWithCredentialsMock).toHaveBeenCalledWith({
        email: 'user@example.com',
        password: secretPw
      });
      expect(activeClient.disconnect).not.toHaveBeenCalled();
      expect(manager.getClient()).toBe(activeClient);
      expect(manager.getStatus()).toBe('MONITORING');
      expect(manager.getLastError()).toBeNull();
      expect(db.getFbAppStateJson()).toContain('1000111111111');
      expect(db.listGroups()).toHaveLength(1);

      // Simulate fatal stream error -> AUTH_REQUIRED (intentionallyStopped = true), then recover via valid credentials
      manager.handleStreamError(new Error('Session expired'));
      expect(manager.getStatus()).toBe('AUTH_REQUIRED');
      expect(manager.getLastError()).toContain('Session expired');

      connectWithCredentialsMock.mockResolvedValueOnce(newAccountClient);
      const ok = await manager.connectWithCredentials('newbot@example.com', secretPw);
      expect(ok).toBe(true);
      expect(manager.getStatus()).toBe('MONITORING');
      expect(manager.getClient()).toBe(newAccountClient);
      expect(manager.getLastError()).toBeNull();
      expect(db.getFbAppStateJson()).toContain('xs_new_2');
      expect(db.getSettings().botSenderKey).toBe('1000222222222');
      expect(db.getSettings().botName).toBe('Tài Khoản Mới');
      expect(db.listGroups()).toHaveLength(0); // Cleared on account switch

      const serializedLogs = JSON.stringify({
        info: (logger.info as ReturnType<typeof vi.fn>).mock.calls,
        warn: (logger.warn as ReturnType<typeof vi.fn>).mock.calls,
        error: (logger.error as ReturnType<typeof vi.fn>).mock.calls,
        dbAppState: db.getFbAppStateJson(),
        dbSettings: db.getSettings()
      });
      expect(serializedLogs).not.toContain(secretPw.trim());
      expect(serializedLogs).not.toContain('newbot@example.com');
    } finally {
      await manager.stop();
      db.close();
    }
  });
});
```

- [ ] **Step 2: Run test file to verify it fails**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/messenger/mqtt-session-and-discovery.test.ts`
Expected: FAIL with `buildAppStateFromQuickFields is not a function` / missing `connectWithCredentials`.

- [ ] **Step 3: Implement `QuickCookieInput`, multi-format cookie parsers, `Ws3FcaTransport.connectWithCredentials`, and `SessionManager.connectWithCredentials`**

1. In `src/shared/types.ts`, export `QuickCookieInput`: `{ cUser: string; xs: string; datr?: string; sb?: string; fr?: string }`.
2. In `src/types/ws3-fca.d.ts`, widen `Ws3FcaLoginFn` first argument to `Ws3FcaLoginCredentials` (`{ appState?: unknown; email?: string; password?: string }`).
3. In `src/messenger/mqtt-types.ts`:
   - Re-export `export type { QuickCookieInput } from '../shared/types.js';` and add `connectWithCredentials?` to `MessengerTransport`.
   - Implement `buildAppStateFromQuickFields(input: QuickCookieInput)` by trimming `cUser`, `xs`, and optional non-empty `datr`, `sb`, `fr`, building `.facebook.com` (`path: '/'`) cookie objects, and validating through the shared `validateNormalizedCookies(cookies)` helper (`c_user` matches `/^[1-9]\d*$/`, `xs` non-empty).
   - Extend `normalizeAppStateInput(rawInput: string)` to parse in deterministic order:
     1. JSON (`[` or `{` prefix) -> throw `'AppState cookie JSON không hợp lệ. Vui lòng kiểm tra lại dữ liệu đã dán.'` on malformed JSON.
     2. Base64 JSON -> when compact string matches `BASE64_FORMAT_RE` and decodes to valid JSON starting with `[` or `{`.
     3. Netscape `cookies.txt` -> split `/\r?\n/`, ignore blank lines and `#` lines *except* lines matching `/^#HttpOnly_/i` (strip `#HttpOnly_` from column 0); if at least one row has `>= 7` tab-delimited columns, extract `{ key: cols[5].trim(), value: cols.slice(6).join('\t').trim(), domain: cleanDomain || '.facebook.com', path: cols[2].trim() || '/' }`.
     4. Raw HTTP `Cookie:` header -> strip optional `/^cookie\s*:\s*/i`, split on `/[;\r\n]+/`, and for each segment with `eqIdx = seg.indexOf('=') > 0` and valid token key `/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/`, extract `{ key: seg.slice(0, eqIdx).trim(), value: seg.slice(eqIdx + 1).trim(), domain: '.facebook.com', path: '/' }`. If zero valid `key=value` segments are found, throw `'AppState cookie không đúng định dạng hỗ trợ (JSON, Base64, Cookie header hoặc cookies.txt).'`.
4. In `src/messenger/ws3-transport.ts`:
   - Add `connectWithCredentials({ email, password })` sharing a private `invokeLogin(credentials, transformError?)` helper with `connect(appState)`.
   - When `err` message matches `/wrong password \/ email/i`, reject with `new Error('Đăng nhập Facebook thất bại: sai email/mật khẩu, tài khoản bật 2FA/checkpoint, hoặc bị chặn từ IP server. Nên dùng tab Cookie nếu tài khoản có 2FA.')`.
5. In `src/messenger/session-manager.ts`:
   - Add `private stopEpoch = 0;` incremented at the top of `stop()` and `clearAppStateAndStop()`.
   - Implement `connectWithCredentials(rawEmail: string, rawPassword: string): Promise<boolean>`:
     - Validate `const email = typeof rawEmail === 'string' ? rawEmail.trim() : ''` (throw `'Vui lòng nhập Email hoặc SĐT Facebook.'` if empty) and `typeof rawPassword === 'string' && rawPassword.length > 0` (throw `'Vui lòng nhập mật khẩu Facebook.'` if empty; do NOT trim `rawPassword`).
     - Inside `runExclusiveTransition`: verify `typeof this.transport.connectWithCredentials === 'function'`, capture `const epochAtStart = this.stopEpoch`, call `const client = await this.transport.connectWithCredentials({ email, password: rawPassword })` (re-throwing `new Error(formatErrorDetail(err))` on failure without touching `this.client`, `this.status`, `this.lastError`, `this.lastErrorAt`, or `db.getFbAppStateJson()`).
     - Validate `const { cookies, cUserId } = normalizeAppStateInput(JSON.stringify(client.getAppState()))` (calling `await client.disconnect().catch(() => {})` before throwing if invalid, or if `this.stopEpoch !== epochAtStart`).
     - Only after validation succeeds: set `this.intentionallyStopped = false`, `this.cancelReconnectTimer()`, `await this.disconnectClientOnly()`, resolve `uid = client.getCurrentUserId().trim() || cUserId`, `await this.resolveAndPersistBotIdentity(client, uid)`, `await this.db.setFbAppStateJson(JSON.stringify(cookies))`, assign `this.client = client`, `this.reconnectAttempt = 0`, `this.clearLastError()`, `this.startCookiePersistTimer()`, update `this.status` (`'MONITORING'` or `'PAUSED'`), emit client/status listeners, log `{ status: nextStatus, uid }` (never `email`/`password`), and return `true`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/messenger/mqtt-session-and-discovery.test.ts`
Expected: PASS (all existing + new tests green).

- [ ] **Step 5: Commit Task 1**

```powershell
Set-Location D:\messenger-anti-unsend; git add src/shared/types.ts src/types/ws3-fca.d.ts src/messenger/mqtt-types.ts src/messenger/ws3-transport.ts src/messenger/session-manager.ts tests/messenger/mqtt-session-and-discovery.test.ts; git commit -m "feat(session): support multi-format cookies and credential login transport"
```

---

### Task 2: Fastify Session Routes for Quick Cookies & Credentials

**Files:**
- Modify: `src/server/app-server.ts:23-38,670-706`
- Test: `tests/server/app-server.test.ts`

**Interfaces:**
- Consumes (from Task 1):
  - `buildAppStateFromQuickFields(input: QuickCookieInput): { cookies: FcaCookieEntry[]; cUserId: string }` from `../messenger/mqtt-types.js`
  - `QuickCookieInput` from `../shared/types.js`
  - `SessionManager.connectWithCredentials(rawEmail: string, rawPassword: string): Promise<boolean>`
- Produces:
  - `SessionController.connectWithCredentials?(email: string, password: string): Promise<boolean>` in `src/server/app-server.ts`
  - `POST /api/session/appstate` (`bodyLimit: 256 * 1024`) accepting `{ appStateJson: string }` OR `{ quickCookies: QuickCookieInput }`
  - `POST /api/session/credentials` (`bodyLimit: 16 * 1024`) accepting `{ email: string; password: string }`, returning `200 { ok, status, botName, botSenderKey, hasAppState, lastError, lastErrorAt }` on success and `400 { error }` on validation/login failure

- [ ] **Step 1: Write failing server integration tests in `tests/server/app-server.test.ts`**

Append integration tests covering `quickCookies`, raw `Cookie:` header string, and `POST /api/session/credentials` (including Review Focus #4 secret redaction and non-broadcast on failure):

```ts
  it('accepts quickCookies and raw Cookie header string on POST /api/session/appstate', async () => {
    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager,
      groupDiscovery,
      watcherPool
    });

    const quickRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/appstate',
      payload: {
        quickCookies: {
          cUser: '1000777666555',
          xs: 'xs_quick_token==',
          datr: 'datr_quick'
        }
      }
    });
    expect(quickRes.statusCode).toBe(200);
    expect(quickRes.json()).toMatchObject({
      ok: true,
      status: 'MONITORING',
      botSenderKey: '1000777666555',
      hasAppState: true
    });
    expect(db.getFbAppStateJson()).toContain('xs_quick_token==');

    const badQuickRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/appstate',
      payload: {
        quickCookies: { cUser: 'invalid-uid', xs: 'xs_val' }
      }
    });
    expect(badQuickRes.statusCode).toBe(400);
    expect(String(badQuickRes.json().error)).toMatch(/c_user/);

    const headerRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/appstate',
      payload: {
        appStateJson: 'Cookie: c_user=1000444333222; xs=44%3Aheader_xs=='
      }
    });
    expect(headerRes.statusCode).toBe(200);
    expect(headerRes.json().botSenderKey).toBe('1000444333222');
  });

  it('handles POST /api/session/credentials with 200 + broadcasts on success, 400 without broadcasts on failure, and zero password leakage (Review Focus #4)', async () => {
    const rawPassword = '  MySecret#Pass!2026  ';
    const connectCredsMock = vi.fn<
      (creds: { email: string; password: string }) => Promise<MessengerApiClient>
    >();
    const realSessionManager = new SessionManager({
      db,
      transport: {
        connect: vi.fn(async () => createFakeMessengerClient('1000111000111', 'Old Bot')),
        connectWithCredentials: connectCredsMock
      }
    });

    server = await createAppServer({
      db,
      cacheCleaner,
      sessionManager: realSessionManager,
      groupDiscovery,
      watcherPool
    });

    // Validation errors -> 400, no syncTabs
    const missingRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/credentials',
      payload: { email: '  ', password: rawPassword }
    });
    expect(missingRes.statusCode).toBe(400);
    expect(watcherPool.syncTabs).not.toHaveBeenCalled();

    // Failed FB login -> 400, no syncTabs, password redacted even if upstream echoed it
    connectCredsMock.mockRejectedValueOnce(
      new Error(`Wrong password / email (${rawPassword})`)
    );
    const failRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/credentials',
      payload: { email: '  clone@example.com  ', password: rawPassword }
    });
    expect(failRes.statusCode).toBe(400);
    expect(connectCredsMock).toHaveBeenCalledWith({
      email: 'clone@example.com',
      password: rawPassword
    });
    expect(watcherPool.syncTabs).not.toHaveBeenCalled();
    expect(JSON.stringify(failRes.json())).not.toContain(rawPassword);
    expect(realSessionManager.getLastError()).toBeNull();

    // Successful FB login -> 200, syncTabs called, password never persisted
    connectCredsMock.mockResolvedValueOnce(
      createFakeMessengerClient('1000999111222', 'Bot Đăng Nhập Trực Tiếp')
    );
    const okRes = await server.fastify.inject({
      method: 'POST',
      url: '/api/session/credentials',
      payload: { email: '  clone@example.com  ', password: rawPassword }
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toMatchObject({
      ok: true,
      status: 'MONITORING',
      botName: 'Bot Đăng Nhập Trực Tiếp',
      botSenderKey: '1000999111222',
      hasAppState: true,
      lastError: null,
      lastErrorAt: null
    });
    expect(watcherPool.syncTabs).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(okRes.json())).not.toContain(rawPassword);
    expect(JSON.stringify(okRes.json())).not.toContain('refreshed_xs_secret');
    expect(db.getFbAppStateJson()).not.toContain(rawPassword);
  });
```

- [ ] **Step 2: Run server test file to verify it fails**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/server/app-server.test.ts`
Expected: FAIL (`quickRes.statusCode` is `400` and `/api/session/credentials` returns `404`).

- [ ] **Step 3: Implement `POST /api/session/appstate` (`quickCookies`) and `POST /api/session/credentials` in `src/server/app-server.ts`**

1. Import `buildAppStateFromQuickFields` from `'../messenger/mqtt-types.js'` and `QuickCookieInput` from `'../shared/types.js'`.
2. Add `connectWithCredentials?(email: string, password: string): Promise<boolean>;` to `SessionController`.
3. In `POST /api/session/appstate`:
   - Check if `body.quickCookies !== undefined`: validate it is a plain object, extract string fields `{ cUser, xs, datr, sb, fr }`, normalize via `buildAppStateFromQuickFields(...)` inside the `try` block, and pass `JSON.stringify(cookies)` into `deps.sessionManager.connectWithAppState(...)`.
   - Otherwise keep existing `body.appStateJson` handling unchanged.
4. Register `POST /api/session/credentials` with `{ bodyLimit: 16 * 1024 }`:
   - Validate `email = typeof body.email === 'string' ? body.email.trim() : ''` and `password = typeof body.password === 'string' ? body.password : ''`. If `!email || password.length === 0`, return `400 { error: 'Vui lòng nhập đầy đủ Email/SĐT và mật khẩu Facebook.' }`.
   - If `typeof deps.sessionManager.connectWithCredentials !== 'function'`, return `400 { error: 'Máy chủ chưa hỗ trợ đăng nhập bằng tài khoản/mật khẩu.' }`.
   - On `await deps.sessionManager.connectWithCredentials(email, password)`: call `await deps.watcherPool.syncTabs()`, `await broadcastState()`, `broadcast({ type: 'groups_updated', groups: deps.db.listGroups() })`, and return `{ ok, status, botName, botSenderKey, hasAppState, lastError, lastErrorAt }`.
   - On thrown error: skip `syncTabs()` and WS broadcasts, scrub any occurrence of `password` and `email` from the error string, and return `reply.code(400).send({ error: safeMessage })`.

- [ ] **Step 4: Run server tests to verify they pass**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/server/app-server.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 2**

```powershell
Set-Location D:\messenger-anti-unsend; git add src/server/app-server.ts tests/server/app-server.test.ts; git commit -m "feat(server): add quickCookies support and POST /api/session/credentials"
```

---

### Task 3: 3-Tab React Authentication Modal & Client API

**Files:**
- Modify: `src/ui/api.ts:1-17,165-185`
- Modify: `src/ui/App.tsx:28-44,325-368`
- Modify: `src/ui/views/OverviewView.tsx:1-30,90-190,287-300,575-673`
- Create: `tests/ui/overview-auth-modal.test.ts`

**Interfaces:**
- Consumes (from Task 1 & Task 2 REST contract):
  - `QuickCookieInput` from `../shared/types`
  - `POST /api/session/appstate` accepting `{ appStateJson }` or `{ quickCookies }`
  - `POST /api/session/credentials` accepting `{ email, password }`
- Produces:
  - `src/ui/api.ts`:
    ```ts
    export type { QuickCookieInput } from '../shared/types';

    export interface SessionAuthResponse {
      ok: boolean;
      status: RuntimeStatus;
      botName: string | null;
      botSenderKey: string | null;
      hasAppState: boolean;
      lastError?: string | null;
      lastErrorAt?: number | null;
    }

    export type SaveAppStatePayload =
      | string
      | { appStateJson?: string; quickCookies?: QuickCookieInput };

    export function saveSessionAppState(payload: SaveAppStatePayload): Promise<SessionAuthResponse>;
    export function loginWithCredentials(email: string, password: string): Promise<SessionAuthResponse>;
    ```
  - `OverviewViewProps` in `src/ui/views/OverviewView.tsx`:
    - `onSaveAppState: (payload: SaveAppStatePayload) => Promise<SessionAuthResponse>;`
    - `onLoginWithCredentials?: (email: string, password: string) => Promise<SessionAuthResponse>;`

- [ ] **Step 1: Write failing `jsdom` tests in `tests/ui/overview-auth-modal.test.ts`**

```ts
// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loginWithCredentials,
  saveSessionAppState,
  type OverviewData,
  type SessionAuthResponse
} from '../../src/ui/api.js';
import { OverviewView } from '../../src/ui/views/OverviewView.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const baseOverview: OverviewData = {
  status: 'STOPPED',
  botName: null,
  botSenderKey: null,
  listeningEnabled: true,
  hasAdminPassword: false,
  hasAppState: false,
  lastError: null,
  lastErrorAt: null,
  storageMode: 'local',
  dbCounts: { cachedMessages: 0, unsendLogs: 0, eventDeliveries: 0 },
  monitoredGroupsCount: 0,
  totalGroupsCount: 0,
  activeTabsCount: 0,
  tabStatuses: {},
  memoryRssBytes: 50 * 1024 * 1024,
  memoryRssMb: 50,
  cache: { totalBytes: 0, messageCount: 0, maxCacheSizeMb: 500, cacheTtlHours: 24 }
};

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Session auth API helpers & OverviewView 3-tab auth modal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('serializes string and quickCookies in saveSessionAppState and posts credentials in loginWithCredentials', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          status: 'MONITORING',
          botName: 'Bot',
          botSenderKey: '10001',
          hasAppState: true
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    await saveSessionAppState('Cookie: c_user=10001; xs=abc');
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown[])[1] && ((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)))).toEqual({
      appStateJson: 'Cookie: c_user=10001; xs=abc'
    });

    await saveSessionAppState({ quickCookies: { cUser: '10001', xs: 'abc==' } });
    expect(JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body))).toEqual({
      quickCookies: { cUser: '10001', xs: 'abc==' }
    });

    await loginWithCredentials('bot@example.com', '  pass 123  ');
    expect((fetchMock.mock.calls[2] as [string, RequestInit])[0]).toBe('/api/session/credentials');
    expect(JSON.parse(String((fetchMock.mock.calls[2] as [string, RequestInit])[1].body))).toEqual({
      email: 'bot@example.com',
      password: '  pass 123  '
    });
  });

  it('defaults to Quick c_user & xs tab, enforces 256 KB file cap on Paste/Upload tab, and handles credential errors + password clearing (Review Focus #5)', async () => {
    const onSaveAppState = vi.fn<
      (payload: Parameters<typeof saveSessionAppState>[0]) => Promise<SessionAuthResponse>
    >(async () => ({
      ok: true,
      status: 'MONITORING',
      botName: 'Quick Bot',
      botSenderKey: '1000999',
      hasAppState: true
    }));
    const onLoginWithCredentials = vi.fn<
      (email: string, password: string) => Promise<SessionAuthResponse>
    >();

    await act(async () => {
      root.render(
        React.createElement(OverviewView, {
          overview: baseOverview,
          appStateModalOpen: true,
          onSaveAppState,
          onLoginWithCredentials,
          onClearAppState: async () => {},
          onStartHeadless: async () => ({ ok: true, status: 'MONITORING' }),
          onTogglePause: async () => {},
          onClearCache: async () => ({ deletedMessages: 0, freedBytes: 0 }),
          onNavigateGroups: () => {}
        })
      );
    });

    expect(container.textContent).toContain('Kết nối tài khoản phụ Facebook');

    // Tab 1 (default): Quick c_user & xs submit
    const cUserInput = container.querySelector<HTMLInputElement>('#quick-c-user-input')!;
    const xsInput = container.querySelector<HTMLInputElement>('#quick-xs-input')!;
    await act(async () => {
      setNativeValue(cUserInput, ' 1000999 ');
      setNativeValue(xsInput, ' xs_tok== ');
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSaveAppState).toHaveBeenCalledWith({
      quickCookies: { cUser: '1000999', xs: 'xs_tok==' }
    });

    // Switch to Tab 2: Paste / Upload > 256 KB file rejected
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    await act(async () => {
      tabs[1]!.click();
    });
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const bigFile = new File([new Uint8Array(256 * 1024 + 1)], 'huge.txt', { type: 'text/plain' });
    await act(async () => {
      Object.defineProperty(fileInput, 'files', { value: [bigFile], configurable: true });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/256\s*KB/i);

    // Switch to Tab 3: Credentials — untrimmed password, 400 error stays open, success clears password
    await act(async () => {
      tabs[2]!.click();
    });
    expect(container.textContent).toMatch(/2FA/i);

    const emailInput = container.querySelector<HTMLInputElement>('#fb-cred-email-input')!;
    const pwInput = container.querySelector<HTMLInputElement>('#fb-cred-password-input')!;
    onLoginWithCredentials.mockRejectedValueOnce(new Error('Sai mật khẩu hoặc bật 2FA'));

    await act(async () => {
      setNativeValue(emailInput, '  clone@example.com  ');
      setNativeValue(pwInput, '  spaced secret  ');
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onLoginWithCredentials).toHaveBeenCalledWith('clone@example.com', '  spaced secret  ');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Sai mật khẩu hoặc bật 2FA');

    onLoginWithCredentials.mockResolvedValueOnce({
      ok: true,
      status: 'MONITORING',
      botName: 'Cred Bot',
      botSenderKey: '1000888',
      hasAppState: true
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(pwInput.value).toBe('');
  });
});
```

- [ ] **Step 2: Run UI test file to verify it fails**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/ui/overview-auth-modal.test.ts`
Expected: FAIL (`loginWithCredentials is not a function` / missing 3-tab modal elements).

- [ ] **Step 3: Implement client helpers and the 3-tab modal in `src/ui/api.ts`, `src/ui/App.tsx`, and `src/ui/views/OverviewView.tsx`**

1. In `src/ui/api.ts`:
   - Export `QuickCookieInput`, `SessionAuthResponse`, and `SaveAppStatePayload`.
   - Update `saveSessionAppState(payload: SaveAppStatePayload)` to serialize `{ appStateJson: payload }` when `typeof payload === 'string'` and `payload` otherwise.
   - Add `loginWithCredentials(email: string, password: string): Promise<SessionAuthResponse>` calling `apiRequest('/api/session/credentials', { method: 'POST', body: JSON.stringify({ email, password }) })`.
2. In `src/ui/App.tsx`:
   - Import `loginWithCredentials` from `./api`.
   - Pass `onSaveAppState={async (payload) => { const res = await saveSessionAppState(payload); await loadAllData(); return res; }}` and `onLoginWithCredentials={async (email, password) => { const res = await loginWithCredentials(email, password); await loadAllData(); return res; }}` into `OverviewView`.
3. In `src/ui/views/OverviewView.tsx`:
   - Add `MAX_COOKIE_FILE_BYTES = 256 * 1024` and `type AuthModalTab = 'quick' | 'paste' | 'credentials'`.
   - Reset all transient modal states (`quickCUser`, `quickXs`, `quickDatr`, `quickSb`, `appStateInput`, `credEmail`, `credPassword`, `uploadedFileName`, `appStateError`, and file `<input>` ref value) inside `resetAuthModalFields()` whenever the modal closes or completes login.
   - Render modal title `Kết nối tài khoản phụ Facebook` with `role="tablist"` containing 3 `role="tab"` buttons:
     - **Tab 1 (`quick`, default):** `Nhập nhanh (c_user & xs)` — required `#quick-c-user-input` (`c_user (UID số)`) & `#quick-xs-input` (`xs`), optional `#quick-datr-input` (`datr`) & `#quick-sb-input` (`sb`), concise 3-step `F12 -> Application -> Cookies -> https://www.facebook.com` guide, submits `onSaveAppState({ quickCookies: { cUser: quickCUser.trim(), xs: quickXs.trim(), ...(quickDatr.trim() ? { datr: quickDatr.trim() } : {}), ...(quickSb.trim() ? { sb: quickSb.trim() } : {}) } })`.
     - **Tab 2 (`paste`):** `Dán Cookie / Tải tệp` — `<input type="file" accept=".json,.txt" />` button checking `file.size > MAX_COOKIE_FILE_BYTES` (`'Tệp Cookie vượt quá giới hạn 256 KB. Vui lòng chọn đúng tệp .json hoặc .txt xuất từ trình duyệt.'`), reading text via `await file.text()` into `#appstate-json-input`, plus multi-format textarea (JSON Cookie-Editor / C3C FbState, Base64, raw `c_user=...; xs=...` header, Netscape `cookies.txt`).
     - **Tab 3 (`credentials`):** `Tài khoản & Mật khẩu` — amber warning box explaining that accounts with 2FA/checkpoint or logins from Render datacenter IPs may be rejected by Facebook (recommending Tab 1 or Tab 2 when 2FA is active), `#fb-cred-email-input` (`Email hoặc SĐT Facebook`) + `#fb-cred-password-input` (`Mật khẩu`, `type="password"`, `autoComplete="off"`, never trimmed), calling `onLoginWithCredentials(credEmail.trim(), credPassword)` and catching errors into `appStateError` without closing the modal.

- [ ] **Step 4: Run UI tests, full TypeScript check, production build, and full test suite**

Run: `Set-Location D:\messenger-anti-unsend; npx vitest run tests/ui/overview-auth-modal.test.ts; npx tsc -p tsconfig.json --noEmit; npm run build; npm test`
Expected: All test suites PASS (`16/16` test files), `tsc` exits `0`, and `npm run build` (`vite build` + `tsc -p tsconfig.server.json`) exits `0`.

- [ ] **Step 5: Commit Task 3**

```powershell
Set-Location D:\messenger-anti-unsend; git add src/ui/api.ts src/ui/App.tsx src/ui/views/OverviewView.tsx tests/ui/overview-auth-modal.test.ts; git commit -m "feat(ui): add 3-tab Facebook auth modal for quick cookies, file upload, and credentials"
```
