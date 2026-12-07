# Easy Multi-Format Cookie & Facebook Credential Login Design Specification

## 1. Intent & Why

Users currently struggle with connecting a Facebook account to Messenger MQTT because the Dashboard modal only accepts strict JSON arrays (`Cookie-Editor` / `C3C FbState`) or Base64 JSON. Entering credentials directly or pasting simple cookies (`c_user=...; xs=...`, two individual fields `c_user` + `xs`, Netscape `cookies.txt`, or `.json`/`.txt` file uploads) is requested to make onboarding fast and accessible.

Per user choice (**Approach 2**), this upgrade delivers **both**:
1. **Frictionless Multi-Format Cookie Onboarding:** Quick 2-field (`c_user` + `xs`, plus optional `datr`/`sb`), raw `Cookie:` header string (`c_user=...; xs=...`), Netscape `cookies.txt`, `.json`/`.txt` file upload, alongside existing Cookie-Editor JSON, C3C FbState, and Base64 formats.
2. **Direct Facebook Email/Password Login:** A dedicated Dashboard tab + `POST /api/session/credentials` flow backed by `ws3-fca` `{ email, password }`, which obtains session cookies (`api.getAppState()`), stores *only* the cookies in Turso/libSQL, and **never** persists passwords or emails.

---

## 2. Approaches Considered

1. **Approach 1: Multi-Format Cookie UI + Quick Fields + File Upload Only**
   - *Pros:* Lowest checkpoint/ban risk (auth happens on user's home IP & real browser).
   - *Cons:* Still requires copying cookies out of DevTools/extensions.
2. **Approach 2: Approach 1 + Direct Email/Password Login via `ws3-fca` *(Selected by User)***
   - *Pros:* Maximum convenience — supports effortless multi-format Cookie entry *and* direct ID/password login on the Dashboard without local scripts.
   - *Cons / Trade-offs:* `ws3-fca`'s built-in `auth.login` endpoint does not support interactive 2FA/CAPTCHA solving and carries higher checkpoint risk when executed from Render datacenter IPs; UI must surface an explicit honest risk/2FA notice and handle failures gracefully without storing credentials.
3. **Approach 3: Approach 1 + Local Windows 1-Click Browser Extractor CLI**
   - *Pros:* Interactive browser login on residential IP.
   - *Cons:* Requires running a local Windows script rather than web-only login. Rejected in favor of Approach 2.

---

## 3. Goals, Non-Goals & Anti-Goals

### Goals
1. Extend `normalizeAppStateInput()` in `src/messenger/mqtt-types.ts` to parse **5 cookie formats** cleanly:
   - Cookie-Editor / C3C FbState JSON arrays & `{ cookies }` / `{ appState }` objects
   - Base64-encoded JSON
   - Raw HTTP `Cookie` header strings (`c_user=...; xs=...; datr=...`, with optional `Cookie:` prefix)
   - Netscape / Mozilla `cookies.txt` multi-line format (including `#HttpOnly_.facebook.com` lines)
   - Quick-fields builder (`buildAppStateFromQuickFields({ cUser, xs, datr?, sb?, fr? })`)
2. Add credential login (`connectWithCredentials`) to `MessengerTransport`, `Ws3FcaTransport`, and `SessionManager`, converting resulting `client.getAppState()` cookies into persisted `fbAppStateJson` (never touching/corrupting an active working session until credential login succeeds).
3. Add `POST /api/session/credentials` (`bodyLimit: 16 KB`) and extend `POST /api/session/appstate` to accept either `{ appStateJson }` or `{ quickCookies }`.
4. Upgrade the Dashboard auth modal (`src/ui/views/OverviewView.tsx`) into a clean **3-tab dialog** (`Nhập nhanh c_user & xs` | `Dán Cookie / Tải tệp` | `Tài khoản & Mật khẩu`) with clear Vietnamese guidance, file upload (`.json`/`.txt`, client-side max `256 KB`), and an explicit risk/2FA notice on the password tab.

### Non-Goals
- Storing Facebook email/password in the database, settings, environment config, or logs.
- Automated CAPTCHA/2FA/checkpoint bypassing or launching headless Chromium.

### Anti-Goals (Failure Conditions)
- Persisting, logging, or echoing raw Facebook `password` or `fbAppStateJson` in any DB column, server log, REST payload, or WebSocket event.
- Corrupting `=` characters inside cookie values (e.g., base64/URL-encoded `=` padding in `xs`/`fr`) when parsing header strings.
- Disconnecting or wiping a healthy existing session/cookies when a user submits wrong `email`/`password`.

---

## 4. Detailed Component Design

### 4.1 Multi-Format Cookie Normalization (`src/messenger/mqtt-types.ts`)
- Export `QuickCookieInput`: `{ cUser: string; xs: string; datr?: string; sb?: string; fr?: string }`.
- Export `buildAppStateFromQuickFields(input: QuickCookieInput): { cookies: FcaCookieEntry[]; cUserId: string }`:
  - Trims `cUser`, `xs`, and optional `datr`, `sb`, `fr`; maps to `.facebook.com` `FcaCookieEntry[]` (`path: '/'`) and validates via the shared `c_user` numeric non-zero & non-empty `xs` rules.
- Upgrade `parseRawCookieInput(trimmed: string)` inside `normalizeAppStateInput`:
  1. JSON (`[...]` or `{...}`): existing parser.
  2. Base64 JSON: existing base64 decoder.
  3. **Netscape `cookies.txt`:** When multiline input contains tab-separated lines (with at least 7 tab-delimited columns per cookie row), ignore blank/`#` comment lines (except stripping a leading `#HttpOnly_` prefix on the domain column) and extract `{ key: cols[5], value: cols.slice(6).join('\t'), domain: cleanDomain, path: cols[2] || '/' }`.
  4. **Raw `Cookie` Header String:** Strip optional leading `Cookie:` (case-insensitive) prefix; split on `;`; for each segment split at the **first `=` only** (`const eqIdx = seg.indexOf('=')`) so `=` inside values is preserved verbatim; extract `{ key, value, domain: '.facebook.com', path: '/' }`. Require `c_user` and `xs` to be recognized cleanly.
- Extend `MessengerTransport` interface with optional `connectWithCredentials?(credentials: { email: string; password: string }): Promise<MessengerApiClient>`.

### 4.2 Credential Login Transport & Session Lifecycle (`src/messenger/ws3-transport.ts`, `src/messenger/session-manager.ts`)
- **`Ws3FcaTransport.connectWithCredentials({ email, password })`:**
  - Uses the same `resolveLoginFn()` (`require.cache` isolation + `patchWs3FcaRuntimeModules`) and calls `loginFn({ email, password }, DEFAULT_LOGIN_OPTIONS, onComplete)`.
  - If `loginFn` fails with ws3-fca's opaque `"Wrong password / email"`, surfaces a clear actionable error (`"Đăng nhập Facebook thất bại: sai email/mật khẩu, tài khoản bật 2FA/checkpoint, hoặc bị chặn từ IP server. Nên dùng tab Cookie nếu tài khoản có 2FA."`) while preserving fatal auth classification (`wrong password / email` matches `FATAL_AUTH_ERROR_RE`).
- **`SessionManager.connectWithCredentials(rawEmail: string, rawPassword: string): Promise<boolean>`:**
  - Validates `email.trim()` and `password` (`password.length > 0`, without trimming spaces inside the password) are non-empty *before* acquiring the transition lock or modifying state (throws a clear Vietnamese `Error` otherwise).
  - Runs inside `runExclusiveTransition`:
    1. Verifies `typeof this.transport.connectWithCredentials === 'function'` (throws clear `Error` otherwise).
    2. Calls `client = await this.transport.connectWithCredentials({ email: email.trim(), password: rawPassword })` **BEFORE disconnecting any existing active client, clearing/mutating `lastError` / `status`, or touching `db.setFbAppStateJson`**.
    3. **On failure:** Throws a clean `Error(formatErrorDetail(err))` (never embedding `email` or `password`) and leaves `client`, `db.getFbAppStateJson()`, `status`, `lastError`, and `lastErrorAt` **completely untouched** (so failed form logins surface solely in the modal via HTTP `400` without corrupting a running/paused session's MQTT state).
    4. **On success:** Extracts `cookies = client.getAppState()` and validates that `c_user` & `xs` are present (throwing without mutating state if invalid), disconnects any previous client (`await this.disconnectClientOnly()`), cancels any pending reconnect timer, sets `this.intentionallyStopped = false`, resolves `uid` & `resolveAndPersistBotIdentity(client, uid)` (clearing stale groups if UID switched), persists `await this.db.setFbAppStateJson(JSON.stringify(cookies))`, assigns `this.client = client`, resets `this.reconnectAttempt = 0`, calls `this.clearLastError()`, starts `startCookiePersistTimer()`, transitions to `'MONITORING'` or `'PAUSED'` based on `listeningEnabled`, emits client/status listeners, and returns `true`.

### 4.3 REST API (`src/server/app-server.ts`)
- **`POST /api/session/appstate`** (`bodyLimit: 256 * 1024`):
  - Body may provide `{ appStateJson: string }` OR `{ quickCookies: QuickCookieInput }`.
  - If `quickCookies` is provided, calls `buildAppStateFromQuickFields(quickCookies)` and serializes normalized cookies before calling `sessionManager.connectWithAppState(...)` (preserving existing `400` on syntax/validation failure and `200 { ok, status, botName, botSenderKey, hasAppState, lastError, lastErrorAt }` semantics).
- **`POST /api/session/credentials`** (`bodyLimit: 16 * 1024`):
  - Body: `{ email?: unknown; password?: unknown }`. Validates both are non-empty (`typeof email === 'string' && email.trim().length > 0` and `typeof password === 'string' && password.length > 0`), else returns `400`.
  - Calls `await deps.sessionManager.connectWithCredentials(email.trim(), password)`.
  - On success: syncs tabs, broadcasts `state_updated` & `groups_updated`, returns **`200`** `{ ok: true, status, botName, botSenderKey, hasAppState, lastError: null, lastErrorAt: null }`.
  - On validation or Facebook login failure: skips `syncTabs()`, `broadcastState()`, and `groups_updated`, and returns **`400`** `{ error: safeMessage }`. Never logs `password` or `email` to console, logger, DB, or response.
- **`SessionController`** adds optional `connectWithCredentials?(email: string, password: string): Promise<boolean>`.

### 4.4 React Dashboard 3-Tab Auth Modal (`src/ui/api.ts`, `src/ui/App.tsx`, `src/ui/views/OverviewView.tsx`)
- **`src/ui/api.ts`:**
  - Update `saveSessionAppState(payload: string | { appStateJson?: string; quickCookies?: QuickCookieInput })` (backwards-compatible with string argument!).
  - Add `loginWithCredentials(email: string, password: string)` calling `POST /api/session/credentials` (throws `Error` on HTTP `400`).
- **`src/ui/views/OverviewView.tsx` & `src/ui/App.tsx`:**
  - Modal title: **`Kết nối tài khoản phụ Facebook`** with 3 tabs:
    1. **`Nhập nhanh (c_user & xs)`** *(Default tab)*:
       - Inputs: `c_user (UID số)` (required), `xs` (required), plus optional `datr` & `sb`.
       - Concise `F12 → Application → Cookies` guide.
    2. **`Dán Cookie / Tải tệp`**:
       - File upload button (`<input type="file" accept=".json,.txt" />`, client-side cap `256 KB`) populating the textarea.
       - Multi-format textarea accepting Cookie-Editor JSON, C3C FbState JSON, Base64, raw `c_user=...; xs=...` header string, or Netscape `cookies.txt`.
    3. **`Tài khoản & Mật khẩu`**:
       - Inputs: `Email hoặc SĐT Facebook`, `Mật khẩu` (masked, never persisted; cleared on modal close/success).
       - Clear amber notice warning about 2FA/checkpoint & Render IP risk, recommending Tab 1 or Tab 2 when 2FA is enabled.
       - Submit catches `400` `Error` and displays it cleanly inside `appStateError` without closing the modal.
  - All tabs clear transient inputs/errors cleanly on modal close (`Hủy` / `×`).

---

## 5. Testing Scope (TDD)
- `tests/messenger/mqtt-session-and-discovery.test.ts`:
  - Parse raw HTTP `Cookie:` header string (including `=` padding inside `xs`/`fr` values), `cookies.txt` (including `#HttpOnly_`), `buildAppStateFromQuickFields`, and rejection of invalid `c_user` / missing `xs`.
  - `Ws3FcaTransport.connectWithCredentials` calls `login({ email, password }, DEFAULT_LOGIN_OPTIONS, cb)` and surfaces `"Wrong password / email"` clearly in Vietnamese.
  - `SessionManager.connectWithCredentials` persists returned `client.getAppState()` cookies on success, handles account switch `clearGroups()`, throws and preserves existing active session, `status`, `lastError`, `lastErrorAt`, and `fbAppStateJson` untouched on failure, and never writes `email`/`password` to DB `settings` or logger.
- `tests/server/app-server.test.ts`:
  - `POST /api/session/appstate` with `{ quickCookies }` and raw header string `appStateJson`.
  - `POST /api/session/credentials` returning `200` on success (triggering `syncTabs`/`state_updated`/`groups_updated`) and `400` on validation/login failure (skipping `syncTabs`/`state_updated`/`groups_updated` and leaking zero `password` in logs, DB, or responses).
- `npm run build` + `npm test` must pass cleanly.

---

## 6. Builder Calls Made During Design
- **Non-destructive `connectWithCredentials` error contract (`HTTP 400`, existing state untouched):** Failed credential logins reject/throw -> `HTTP 400 { error }` directly inside the modal and do NOT overwrite `SessionManager.status`, `lastError`, or `fbAppStateJson` (avoiding false MQTT error banners or breaking an already running session if someone mistypes credentials).
- **Preserve existing `POST /api/session/appstate` behavior:** Keeps existing `400` on syntax failure and `200 { ok }` on transport error so current UI & test contracts remain unbroken.
