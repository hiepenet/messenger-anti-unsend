import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface EncryptedEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string; // base64, 12 bytes random
  tag: string; // base64, 16 bytes auth tag
  ct: string; // base64 ciphertext
}

const KEY_BYTE_LENGTH = 32;
const IV_BYTE_LENGTH = 12;
const AUTH_TAG_BYTE_LENGTH = 16;
const HEX_KEY_REGEX = /^[0-9a-f]{64}$/i;
const SCRYPT_FORMAT_REGEX = /^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/;
const DECRYPT_ERROR_MESSAGE =
  'Không thể giải mã dữ liệu phiên (sai khoá mã hoá hoặc dữ liệu bị sửa đổi).';

function assertValidKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTE_LENGTH) {
    throw new Error('Khoá mã hoá phải có độ dài đúng 32 byte.');
  }
}

function parseKeyString(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  if (HEX_KEY_REGEX.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length === KEY_BYTE_LENGTH && decoded.toString('base64') === trimmed) {
    return decoded;
  }

  return null;
}

export function isEncryptedEnvelope(raw: string): boolean {
  if (typeof raw !== 'string' || !raw) {
    return false;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return false;
  }

  const candidate = parsed as Record<string, unknown>;
  return (
    candidate.v === 1 &&
    candidate.alg === 'aes-256-gcm' &&
    typeof candidate.iv === 'string' &&
    typeof candidate.tag === 'string' &&
    typeof candidate.ct === 'string'
  );
}

export function loadOrCreateMasterKey(params: {
  envKey?: string;
  keyFilePath: string;
}): Buffer {
  const trimmedEnvKey = params.envKey?.trim();
  if (trimmedEnvKey) {
    const parsed = parseKeyString(trimmedEnvKey);
    if (!parsed) {
      throw new Error(
        'Khoá mã hoá trong biến môi trường không hợp lệ (cần 64 ký tự hex hoặc base64 giải mã ra đúng 32 byte).'
      );
    }
    return parsed;
  }

  if (fs.existsSync(params.keyFilePath)) {
    const rawBytes = fs.readFileSync(params.keyFilePath);
    if (rawBytes.length === KEY_BYTE_LENGTH) {
      return Buffer.from(rawBytes);
    }

    const parsed = parseKeyString(rawBytes.toString('utf8'));
    if (parsed) {
      return parsed;
    }

    throw new Error(
      `Tệp khoá mã hoá bị hỏng hoặc không hợp lệ: ${params.keyFilePath}`
    );
  }

  fs.mkdirSync(path.dirname(params.keyFilePath), { recursive: true });
  const key = crypto.randomBytes(KEY_BYTE_LENGTH);
  fs.writeFileSync(params.keyFilePath, key.toString('hex'), {
    encoding: 'utf8',
    mode: 0o600
  });
  return key;
}

export function encryptSecret(plaintext: string, key: Buffer): string {
  assertValidKey(key);

  const iv = crypto.randomBytes(IV_BYTE_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  const envelope: EncryptedEnvelope = {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64')
  };

  return JSON.stringify(envelope);
}

export function decryptSecret(
  stored: string,
  key: Buffer
): {
  plaintext: string;
  wasLegacyPlaintext: boolean;
} {
  assertValidKey(key);

  if (!isEncryptedEnvelope(stored)) {
    return {
      plaintext: stored,
      wasLegacyPlaintext: true
    };
  }

  try {
    const envelope = JSON.parse(stored) as EncryptedEnvelope;
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const ct = Buffer.from(envelope.ct, 'base64');

    if (iv.length !== IV_BYTE_LENGTH || tag.length !== AUTH_TAG_BYTE_LENGTH) {
      throw new Error(DECRYPT_ERROR_MESSAGE);
    }

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(ct),
      decipher.final()
    ]).toString('utf8');

    return {
      plaintext,
      wasLegacyPlaintext: false
    };
  } catch {
    throw new Error(DECRYPT_ERROR_MESSAGE);
  }
}

export function isHashedAdminPassword(raw: string): boolean {
  return SCRYPT_FORMAT_REGEX.test(raw);
}

export function hashAdminPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyAdminPassword(password: string, stored: string): boolean {
  if (!stored || !stored.trim()) {
    return false;
  }

  if (isHashedAdminPassword(stored)) {
    const [, nStr, rStr, pStr, saltB64, hashB64] = stored.split('$');
    const N = Number(nStr);
    const r = Number(rStr);
    const p = Number(pStr);

    if (
      !Number.isSafeInteger(N) ||
      !Number.isSafeInteger(r) ||
      !Number.isSafeInteger(p) ||
      N < 2 ||
      r < 1 ||
      p < 1 ||
      (N & (N - 1)) !== 0
    ) {
      return false;
    }

    try {
      const salt = Buffer.from(saltB64, 'base64');
      const expectedHash = Buffer.from(hashB64, 'base64');
      if (salt.length === 0 || expectedHash.length === 0) {
        return false;
      }

      const derivedHash = crypto.scryptSync(password, salt, expectedHash.length, {
        N,
        r,
        p
      });
      if (derivedHash.length !== expectedHash.length) {
        return false;
      }

      return crypto.timingSafeEqual(derivedHash, expectedHash);
    } catch {
      return false;
    }
  }

  const passwordBuf = Buffer.from(password, 'utf8');
  const storedBuf = Buffer.from(stored, 'utf8');
  if (passwordBuf.length !== storedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(passwordBuf, storedBuf);
}
