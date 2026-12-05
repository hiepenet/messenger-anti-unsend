import crypto from 'node:crypto';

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

function isTrustedLoopbackHeaders(hostHeader?: string, originHeader?: string): boolean {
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

export function isAuthorizedRequest(params: {
  remoteAddress: string | undefined;
  authHeader?: string;
  queryToken?: string;
  hostHeader?: string;
  originHeader?: string;
  adminPassword: string;
}): boolean {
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
    const expectedBuf = Buffer.from(trimmedPassword, 'utf8');
    const actualBuf = Buffer.from(candidateToken, 'utf8');
    if (expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      return true;
    }
  }

  if (isLoopbackAddress(params.remoteAddress)) {
    return isTrustedLoopbackHeaders(params.hostHeader, params.originHeader);
  }

  // Non-loopback requests ALWAYS require a configured non-empty adminPassword and matching token
  return false;
}
