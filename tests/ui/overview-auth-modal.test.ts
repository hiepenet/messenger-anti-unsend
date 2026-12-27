// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelBrowserLogin,
  connectRealtimeSocket,
  fetchOverview,
  getSavedAdminToken,
  loginWithCredentials,
  logoutAdminSession,
  saveSessionAppState,
  startBrowserLogin,
  verifyAdminPassword,
  type OverviewData,
  type SaveAppStatePayload,
  type SessionAuthResponse
} from '../../src/ui/api';
import { OverviewView } from '../../src/ui/views/OverviewView';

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
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function selectFile(input: HTMLInputElement, file: File): Promise<void> {
  await act(async () => {
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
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
    window.localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('verifyAdminPassword uses credentials same-origin and does not store password in localStorage', async () => {
    window.localStorage.setItem('au_admin_token', 'legacy-secret');
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await verifyAdminPassword('my-admin-pw');
    expect(res).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/verify',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin',
        body: JSON.stringify({ password: 'my-admin-pw' })
      })
    );
    expect(window.localStorage.getItem('au_admin_token')).toBeNull();
    expect(getSavedAdminToken()).toBe('');
  });

  it('logoutAdminSession calls /api/auth/logout with credentials same-origin and apiRequest omits Authorization Bearer', async () => {
    window.localStorage.setItem('au_admin_token', 'legacy-token');
    const fetchMock = vi.fn(async (url: string) =>
      new Response(
        JSON.stringify(url === '/api/auth/logout' ? { ok: true } : baseOverview),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchOverview();
    const overviewCall = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(overviewCall[0]).toBe('/api/overview');
    expect(overviewCall[1].credentials).toBe('same-origin');
    const headers = overviewCall[1].headers as Headers;
    expect(headers.get('Authorization')).toBeNull();

    const logoutRes = await logoutAdminSession();
    expect(logoutRes).toEqual({ ok: true });
    const logoutCall = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(logoutCall[0]).toBe('/api/auth/logout');
    expect(logoutCall[1].method).toBe('POST');
    expect(logoutCall[1].credentials).toBe('same-origin');
    expect(window.localStorage.getItem('au_admin_token')).toBeNull();
  });

  it('connectRealtimeSocket connects to /ws without ?token= query string even when legacy token exists', () => {
    window.localStorage.setItem('au_admin_token', 'legacy-pw-should-not-leak');
    const createdUrls: string[] = [];

    class FakeWebSocket {
      url: string;
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        createdUrls.push(url);
      }
      close() {}
    }

    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);
    const disconnect = connectRealtimeSocket({
      onEvent: () => {},
      onConnectionChange: () => {}
    });
    disconnect();

    expect(createdUrls).toHaveLength(1);
    expect(createdUrls[0]).toMatch(/^wss?:\/\/.+\/ws$/);
    expect(createdUrls[0]).not.toContain('?token=');
    expect(createdUrls[0]).not.toContain('legacy-pw-should-not-leak');
  });

  it('startBrowserLogin and cancelBrowserLogin call their respective session endpoints', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      new Response(
        JSON.stringify(
          url === '/api/session/browser-login'
            ? {
                ok: true,
                status: 'MONITORING',
                botName: 'Local Bot',
                botSenderKey: '1000555',
                hasAppState: true
              }
            : { ok: true, status: 'STOPPED' }
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const startRes = await startBrowserLogin();
    expect(startRes.ok).toBe(true);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/session/browser-login',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin'
      })
    );

    const cancelRes = await cancelBrowserLogin();
    expect(cancelRes).toEqual({ ok: true, status: 'STOPPED' });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/session/browser-login/cancel',
      expect.objectContaining({
        method: 'POST',
        credentials: 'same-origin'
      })
    );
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
    const call0 = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(call0[0]).toBe('/api/session/appstate');
    expect(JSON.parse(String(call0[1].body))).toEqual({
      appStateJson: 'Cookie: c_user=10001; xs=abc'
    });

    await saveSessionAppState({ quickCookies: { cUser: '10001', xs: 'abc==' } });
    const call1 = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(call1[0]).toBe('/api/session/appstate');
    expect(JSON.parse(String(call1[1].body))).toEqual({
      quickCookies: { cUser: '10001', xs: 'abc==' }
    });

    await loginWithCredentials('bot@example.com', '  pass 123  ');
    const call2 = fetchMock.mock.calls[2] as unknown as [string, RequestInit];
    expect(call2[0]).toBe('/api/session/credentials');
    expect(JSON.parse(String(call2[1].body))).toEqual({
      email: 'bot@example.com',
      password: '  pass 123  '
    });
  });

  it('opens with 3 tabs defaulting to Quick c_user & xs and submits only non-empty optional fields', async () => {
    const onSaveAppState = vi.fn<(payload: SaveAppStatePayload) => Promise<SessionAuthResponse>>(
      async () => ({
        ok: true,
        status: 'MONITORING',
        botName: 'Quick Bot',
        botSenderKey: '1000999',
        hasAppState: true
      })
    );

    await act(async () => {
      root.render(
        React.createElement(OverviewView, {
          overview: { ...baseOverview, allowCredentialLogin: true },
          appStateModalOpen: true,
          onSaveAppState,
          onLoginWithCredentials: vi.fn(),
          onClearAppState: async () => {},
          onStartHeadless: async () => ({ ok: true, status: 'MONITORING' as const }),
          onTogglePause: async () => {},
          onClearCache: async () => ({ deletedMessages: 0, freedBytes: 0 }),
          onNavigateGroups: () => {}
        })
      );
    });

    expect(container.textContent).toContain('Kết nối tài khoản phụ Facebook');

    const tablist = container.querySelector('[role="tablist"]');
    expect(tablist).not.toBeNull();
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(3);
    expect(tabs[0]!.textContent).toContain('Nhập nhanh (c_user & xs)');
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(tabs[1]!.textContent).toContain('Dán Cookie / Tải tệp');
    expect(tabs[2]!.textContent).toContain('Tài khoản & Mật khẩu');
    expect(container.textContent).toContain('F12');

    // Submit with only required fields (optional datr whitespace-only, sb empty)
    const cUserInput = container.querySelector<HTMLInputElement>('#quick-c-user-input')!;
    const xsInput = container.querySelector<HTMLInputElement>('#quick-xs-input')!;
    const datrInput = container.querySelector<HTMLInputElement>('#quick-datr-input')!;
    const sbInput = container.querySelector<HTMLInputElement>('#quick-sb-input')!;
    expect(cUserInput).not.toBeNull();
    expect(xsInput).not.toBeNull();
    expect(datrInput).not.toBeNull();
    expect(sbInput).not.toBeNull();

    await act(async () => {
      setNativeValue(cUserInput, ' 1000999 ');
      setNativeValue(xsInput, ' xs_tok== ');
      setNativeValue(datrInput, '   ');
      setNativeValue(sbInput, '');
    });
    await act(async () => {
      container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSaveAppState).toHaveBeenNthCalledWith(1, {
      quickCookies: { cUser: '1000999', xs: 'xs_tok==' }
    });

    // Submit with optional datr & sb populated
    await act(async () => {
      setNativeValue(cUserInput, '1000999');
      setNativeValue(xsInput, 'xs_tok==');
      setNativeValue(datrInput, ' datr_opt ');
      setNativeValue(sbInput, ' sb_opt ');
    });
    await act(async () => {
      container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSaveAppState).toHaveBeenNthCalledWith(2, {
      quickCookies: {
        cUser: '1000999',
        xs: 'xs_tok==',
        datr: 'datr_opt',
        sb: 'sb_opt'
      }
    });
  });

  it('rejects > 256 KB cookie files on Tab 2 without populating or submitting, and loads/submits valid .txt files (Review Focus #5)', async () => {
    const onSaveAppState = vi.fn<(payload: SaveAppStatePayload) => Promise<SessionAuthResponse>>(
      async () => ({
        ok: true,
        status: 'MONITORING',
        botName: 'File Bot',
        botSenderKey: '1000777',
        hasAppState: true
      })
    );

    await act(async () => {
      root.render(
        React.createElement(OverviewView, {
          overview: baseOverview,
          appStateModalOpen: true,
          onSaveAppState,
          onLoginWithCredentials: vi.fn(),
          onClearAppState: async () => {},
          onStartHeadless: async () => ({ ok: true, status: 'MONITORING' as const }),
          onTogglePause: async () => {},
          onClearCache: async () => ({ deletedMessages: 0, freedBytes: 0 }),
          onNavigateGroups: () => {}
        })
      );
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    await act(async () => {
      tabs[1]!.click();
    });

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const textarea = container.querySelector<HTMLTextAreaElement>('#appstate-json-input')!;
    expect(fileInput).not.toBeNull();
    expect(textarea).not.toBeNull();

    // Oversized file (262,145 bytes > 256 KB) -> Vietnamese 256 KB alert, textarea stays empty, not submitted
    const bigFile = new File([new Uint8Array(256 * 1024 + 1)], 'huge.txt', {
      type: 'text/plain'
    });
    await selectFile(fileInput, bigFile);
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/256\s*KB/i);
    expect(textarea.value).toBe('');
    expect(onSaveAppState).not.toHaveBeenCalled();

    // Valid .txt file -> populates #appstate-json-input and submits to onSaveAppState
    const rawCookieContent = 'Cookie: c_user=1000777; xs=44%3Afrom_file==';
    const validFile = new File([rawCookieContent], 'cookies.txt', { type: 'text/plain' });
    await selectFile(fileInput, validFile);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(textarea.value).toBe(rawCookieContent);

    await act(async () => {
      container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onSaveAppState).toHaveBeenCalledWith(rawCookieContent);
    expect(textarea.value).toBe('');
  });

  it('shows 2FA/Render warning on Tab 3, preserves password spaces, keeps modal open on 400 error, and clears password on close and success (Review Focus #5)', async () => {
    const onAppStateModalOpenChange = vi.fn<(open: boolean) => void>();
    const onLoginWithCredentials = vi.fn<
      (email: string, password: string) => Promise<SessionAuthResponse>
    >();

    await act(async () => {
      root.render(
        React.createElement(OverviewView, {
          overview: { ...baseOverview, allowCredentialLogin: true },
          appStateModalOpen: true,
          onAppStateModalOpenChange,
          onSaveAppState: vi.fn(),
          onLoginWithCredentials,
          onClearAppState: async () => {},
          onStartHeadless: async () => ({ ok: true, status: 'MONITORING' as const }),
          onTogglePause: async () => {},
          onClearCache: async () => ({ deletedMessages: 0, freedBytes: 0 }),
          onNavigateGroups: () => {}
        })
      );
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    await act(async () => {
      tabs[2]!.click();
    });

    expect(container.textContent).toMatch(/2FA/i);
    expect(container.textContent).toMatch(/checkpoint/i);
    expect(container.textContent).toMatch(/Render/i);

    const emailInput = container.querySelector<HTMLInputElement>('#fb-cred-email-input')!;
    const pwInput = container.querySelector<HTMLInputElement>('#fb-cred-password-input')!;
    expect(emailInput).not.toBeNull();
    expect(pwInput).not.toBeNull();
    expect(pwInput.type).toBe('password');
    expect(pwInput.autocomplete).toBe('off');

    // HTTP 400 error keeps modal open, displays error in [role="alert"], preserves password spaces
    onLoginWithCredentials.mockRejectedValueOnce(new Error('Sai mật khẩu hoặc bật 2FA'));
    await act(async () => {
      setNativeValue(emailInput, '  clone@example.com  ');
      setNativeValue(pwInput, '  spaced secret  ');
    });
    await act(async () => {
      container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onLoginWithCredentials).toHaveBeenCalledWith('clone@example.com', '  spaced secret  ');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Sai mật khẩu hoặc bật 2FA'
    );
    expect(onAppStateModalOpenChange).not.toHaveBeenCalledWith(false);

    // Closing via Hủy clears password and error
    const cancelBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Hủy'
    )!;
    await act(async () => {
      cancelBtn.click();
    });
    expect(onAppStateModalOpenChange).toHaveBeenCalledWith(false);
    expect(pwInput.value).toBe('');
    expect(emailInput.value).toBe('');
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Closing via × button clears password too
    onAppStateModalOpenChange.mockClear();
    await act(async () => {
      setNativeValue(emailInput, 'clone@example.com');
      setNativeValue(pwInput, '  close via x  ');
    });
    const closeXBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="Đóng"]')!;
    await act(async () => {
      closeXBtn.click();
    });
    expect(onAppStateModalOpenChange).toHaveBeenCalledWith(false);
    expect(pwInput.value).toBe('');

    // Successful login clears password and requests modal close
    onAppStateModalOpenChange.mockClear();
    onLoginWithCredentials.mockResolvedValueOnce({
      ok: true,
      status: 'MONITORING',
      botName: 'Cred Bot',
      botSenderKey: '1000888',
      hasAppState: true
    });
    await act(async () => {
      setNativeValue(emailInput, '  clone@example.com  ');
      setNativeValue(pwInput, '  spaced secret  ');
    });
    await act(async () => {
      container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onLoginWithCredentials).toHaveBeenLastCalledWith(
      'clone@example.com',
      '  spaced secret  '
    );
    expect(pwInput.value).toBe('');
    expect(emailInput.value).toBe('');
    expect(onAppStateModalOpenChange).toHaveBeenCalledWith(false);
  });

  it('clears sensitive inputs and resets to default Quick tab when controlled appStateModalOpen closes and reopens externally', async () => {
    const props = {
      overview: { ...baseOverview, allowCredentialLogin: true },
      onSaveAppState: vi.fn(async () => ({
        ok: true,
        status: 'MONITORING' as const,
        botName: 'Bot',
        botSenderKey: '10001',
        hasAppState: true
      })),
      onLoginWithCredentials: vi.fn(async () => ({
        ok: true,
        status: 'MONITORING' as const,
        botName: 'Bot',
        botSenderKey: '10001',
        hasAppState: true
      })),
      onClearAppState: async () => {},
      onStartHeadless: async () => ({ ok: true, status: 'MONITORING' as const }),
      onTogglePause: async () => {},
      onClearCache: async () => ({ deletedMessages: 0, freedBytes: 0 }),
      onNavigateGroups: () => {}
    };

    await act(async () => {
      root.render(React.createElement(OverviewView, { ...props, appStateModalOpen: true }));
    });

    // Switch to Tab 3 and type credentials
    const tabsOpen1 = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    await act(async () => {
      tabsOpen1[2]!.click();
    });
    const email1 = container.querySelector<HTMLInputElement>('#fb-cred-email-input')!;
    const pw1 = container.querySelector<HTMLInputElement>('#fb-cred-password-input')!;
    await act(async () => {
      setNativeValue(email1, 'secret@example.com');
      setNativeValue(pw1, 'MyPassword123');
    });
    expect(pw1.value).toBe('MyPassword123');

    // Parent closes modal externally (without clicking Hủy or ×)
    await act(async () => {
      root.render(React.createElement(OverviewView, { ...props, appStateModalOpen: false }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // Parent reopens modal externally (e.g., via App.tsx AUTH_REQUIRED red banner)
    await act(async () => {
      root.render(React.createElement(OverviewView, { ...props, appStateModalOpen: true }));
    });

    const tabsOpen2 = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabsOpen2[0]!.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('#quick-c-user-input')).not.toBeNull();

    // Switching back to Tab 3 confirms password/email were wiped on external close
    await act(async () => {
      tabsOpen2[2]!.click();
    });
    expect(container.querySelector<HTMLInputElement>('#fb-cred-email-input')!.value).toBe('');
    expect(container.querySelector<HTMLInputElement>('#fb-cred-password-input')!.value).toBe('');
  });

  it('defaults to local browser tab when canUseLocalBrowserLogin is true, hides credentials tab when disabled, and triggers onStartBrowserLogin', async () => {
    const onStartBrowserLogin = vi.fn<() => Promise<SessionAuthResponse>>(async () => ({
      ok: true,
      status: 'MONITORING',
      botName: 'Browser Bot',
      botSenderKey: '1000444',
      hasAppState: true
    }));

    await act(async () => {
      root.render(
        React.createElement(OverviewView, {
          overview: {
            ...baseOverview,
            canUseLocalBrowserLogin: true,
            allowCredentialLogin: false
          },
          appStateModalOpen: true,
          onSaveAppState: vi.fn(),
          onStartBrowserLogin,
          onCancelBrowserLogin: vi.fn(async () => {}),
          onClearAppState: async () => {},
          onStartHeadless: async () => ({ ok: true, status: 'MONITORING' as const }),
          onTogglePause: async () => {},
          onClearCache: async () => ({ deletedMessages: 0, freedBytes: 0 }),
          onNavigateGroups: () => {}
        })
      );
    });

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(3);
    expect(tabs[0]!.textContent).toContain('Trình duyệt thật (Khuyên dùng)');
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(tabs.some((t) => t.textContent?.includes('Tài khoản & Mật khẩu'))).toBe(false);
    expect(container.textContent).toContain('Google Chrome (hoặc Microsoft Edge) thật');

    const freshCheckbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(freshCheckbox).not.toBeNull();
    expect(freshCheckbox!.checked).toBe(false);
    await act(async () => {
      freshCheckbox!.click();
    });
    expect(freshCheckbox!.checked).toBe(true);

    const openBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.includes('Mở trình duyệt đăng nhập')
    )!;
    expect(openBtn).toBeDefined();
    await act(async () => {
      openBtn.click();
    });
    expect(onStartBrowserLogin).toHaveBeenCalledTimes(1);
    expect(onStartBrowserLogin).toHaveBeenCalledWith({ freshLogin: true });
  });

  it('displays waiting login/2FA progress and triggers onCancelBrowserLogin when status is LOGIN_OPEN', async () => {
    const onCancelBrowserLogin = vi.fn<() => Promise<void>>(async () => {});

    await act(async () => {
      root.render(
        React.createElement(OverviewView, {
          overview: {
            ...baseOverview,
            status: 'LOGIN_OPEN',
            canUseLocalBrowserLogin: true,
            allowCredentialLogin: false,
            browserLoginStage: 'waiting_login'
          },
          appStateModalOpen: true,
          onSaveAppState: vi.fn(),
          onStartBrowserLogin: vi.fn(),
          onCancelBrowserLogin,
          onClearAppState: async () => {},
          onStartHeadless: async () => ({ ok: true, status: 'MONITORING' as const }),
          onTogglePause: async () => {},
          onClearCache: async () => ({ deletedMessages: 0, freedBytes: 0 }),
          onNavigateGroups: () => {}
        })
      );
    });

    expect(container.textContent).toContain(
      'Đang chờ bạn đăng nhập Facebook / 2FA trên cửa sổ trình duyệt...'
    );

    const modalCancelBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')
    ).find((btn) => btn.textContent?.trim() === 'Huỷ')!;
    expect(modalCancelBtn).toBeDefined();
    await act(async () => {
      modalCancelBtn.click();
    });
    expect(onCancelBrowserLogin).toHaveBeenCalledTimes(1);

    const bannerCancelBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('section button')
    ).find((btn) => btn.textContent?.trim() === 'Huỷ đăng nhập')!;
    expect(bannerCancelBtn).toBeDefined();
    await act(async () => {
      bannerCancelBtn.click();
    });
    expect(onCancelBrowserLogin).toHaveBeenCalledTimes(2);
  });
});
