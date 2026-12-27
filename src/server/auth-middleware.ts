import crypto from 'node:crypto';
import { verifyAdminPassword } from '../security/secret-crypto.js';

export const SESSION_COOKIE_NAME = 'au_session';
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WS_TICKET_TTL_MS = 30 * 1000;
const DEFAULT_RATE_LIMIT_MAX_FAILS = 5;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

const IPV4_LOOPBACK_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const normalized = addr.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) return false;

  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1' || normalized === 'localhost') {
    return true;
  }

  const ipv4Candidate = normalized.startsWith('::ffff:') ? normalized.slice(7) : normalized;
  return IPV4_LOOPBACK_RE.test(ipv4Candidate);
}

function extractHostWithoutPort(rawHost: string): string {
  const trimmed = rawHost.trim();
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    return endBracket !== -1 ? trimmed.slice(1, endBracket) : trimmed;
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx !== -1 && trimmed.indexOf(':') === colonIdx) {
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

export function isTrustedLoopbackHeaders(hostHeader?: string, originHeader?: string): boolean {
  if (typeof hostHeader === 'string' && hostHeader.trim().length > 0) {
    const hostOnly = extractHostWithoutPort(hostHeader);
    if (!isLoopbackAddress(hostOnly)) {
      return false;
    }
  }

  if (typeof originHeader === 'string' && originHeader.trim().length > 0) {
    try {
      const parsedOrigin = new URL(originHeader);
      if (!isLoopbackAddress(parsedOrigin.hostname)) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

export function isStrictLoopbackRequest(params: {
  remoteAddress: string | undefined;
  hostHeader?: string;
  originHeader?: string;
}): boolean {
  return (
    isLoopbackAddress(params.remoteAddress) &&
    isTrustedLoopbackHeaders(params.hostHeader, params.originHeader)
  );
}

export function parseCookieHeader(rawCookie: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!rawCookie || typeof rawCookie !== 'string') {
    return cookies;
  }
  for (const part of rawCookie.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

interface RateLimitEntry {
  failures: number[];
}

export interface AdminSessionStoreOptions {
  sessionTtlMs?: number;
  wsTicketTtlMs?: number;
  rateLimitMaxFails?: number;
  rateLimitWindowMs?: number;
  nowFn?: () => number;
}

export class AdminSessionStore {
  private readonly sessionTtlMs: number;
  private readonly wsTicketTtlMs: number;
  private readonly rateLimitMaxFails: number;
  private readonly rateLimitWindowMs: number;
  private readonly nowFn: () => number;

  private readonly sessions = new Map<string, number>();
  private readonly wsTickets = new Map<string, number>();
  private readonly rateLimits = new Map<string, RateLimitEntry>();

  constructor(options: AdminSessionStoreOptions = {}) {
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.wsTicketTtlMs = options.wsTicketTtlMs ?? DEFAULT_WS_TICKET_TTL_MS;
    this.rateLimitMaxFails = options.rateLimitMaxFails ?? DEFAULT_RATE_LIMIT_MAX_FAILS;
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
    this.nowFn = options.nowFn ?? Date.now;
  }

  createSession(): { token: string; expiresAt: number } {
    this.pruneExpired();
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = this.nowFn() + this.sessionTtlMs;
    this.sessions.set(token, expiresAt);
    return { token, expiresAt };
  }

  validateSession(token: string | undefined): boolean {
    if (!token || !token.trim()) return false;
    const expiresAt = this.sessions.get(token);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.nowFn()) {
      this.sessions.delete(token);
      return false;
    }
    return true;
  }

  revokeSession(token: string | undefined): void {
    if (!token) return;
    this.sessions.delete(token);
  }

  issueWsTicket(): { ticket: string; expiresInSec: number } {
    this.pruneExpired();
    const ticket = crypto.randomBytes(24).toString('base64url');
    const expiresAt = this.nowFn() + this.wsTicketTtlMs;
    this.wsTickets.set(ticket, expiresAt);
    return {
      ticket,
      expiresInSec: Math.max(1, Math.round(this.wsTicketTtlMs / 1000))
    };
  }

  consumeWsTicket(ticket: string | undefined): boolean {
    if (!ticket || !ticket.trim()) return false;
    const expiresAt = this.wsTickets.get(ticket);
    if (expiresAt === undefined) return false;
    // Always delete immediately so tickets are strictly one-time use
    this.wsTickets.delete(ticket);
    return expiresAt > this.nowFn();
  }

  checkRateLimit(rawIp: string | undefined): { allowed: boolean; retryAfterSec: number } {
    const ip = this.normalizeIp(rawIp);
    const now = this.nowFn();
    const entry = this.rateLimits.get(ip);
    if (!entry) {
      return { allowed: true, retryAfterSec: 0 };
    }
    entry.failures = entry.failures.filter((ts) => now - ts < this.rateLimitWindowMs);
    if (entry.failures.length === 0) {
      this.rateLimits.delete(ip);
      return { allowed: true, retryAfterSec: 0 };
    }
    if (entry.failures.length >= this.rateLimitMaxFails) {
      const oldest = entry.failures[0]!;
      const retryAfterMs = Math.max(0, this.rateLimitWindowMs - (now - oldest));
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000))
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordFailedAttempt(rawIp: string | undefined): void {
    const ip = this.normalizeIp(rawIp);
    const now = this.nowFn();
    const existing = this.rateLimits.get(ip);
    const failures = existing
      ? existing.failures.filter((ts) => now - ts < this.rateLimitWindowMs)
      : [];
    failures.push(now);
    this.rateLimits.set(ip, { failures });
  }

  clearRateLimit(rawIp: string | undefined): void {
    this.rateLimits.delete(this.normalizeIp(rawIp));
  }

  private normalizeIp(rawIp: string | undefined): string {
    return (rawIp ?? 'unknown').trim().toLowerCase() || 'unknown';
  }

  private pruneExpired(): void {
    const now = this.nowFn();
    for (const [token, exp] of this.sessions) {
      if (exp <= now) this.sessions.delete(token);
    }
    for (const [ticket, exp] of this.wsTickets) {
      if (exp <= now) this.wsTickets.delete(ticket);
    }
  }
}

export function isAuthorizedRequest(params: {
  remoteAddress: string | undefined;
  authHeader?: string;
  queryToken?: string;
  sessionCookie?: string;
  sessionStore?: AdminSessionStore;
  hostHeader?: string;
  originHeader?: string;
  adminPassword: string;
}): boolean {
  if (params.sessionStore && params.sessionStore.validateSession(params.sessionCookie)) {
    return true;
  }

  const trimmedPassword = params.adminPassword.trim();

  let candidateToken: string | undefined;
  if (typeof params.authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(params.authHeader.trim());
    if (match?.[1]) {
      candidateToken = match[1].trim();
    }
  }

  if (!candidateToken && typeof params.queryToken === 'string' && params.queryToken.trim().length > 0) {
    candidateToken = params.queryToken.trim();
  }

  if (trimmedPassword.length > 0 && candidateToken) {
    if (verifyAdminPassword(candidateToken, trimmedPassword)) {
      return true;
    }
  }

  if (isLoopbackAddress(params.remoteAddress)) {
    return isTrustedLoopbackHeaders(params.hostHeader, params.originHeader);
  }

  // Non-loopback requests ALWAYS require a configured non-empty adminPassword/session and matching token
  return false;
}
