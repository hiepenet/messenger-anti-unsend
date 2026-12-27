import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decryptSecret,
  encryptSecret,
  hashAdminPassword,
  isEncryptedEnvelope,
  isHashedAdminPassword,
  loadOrCreateMasterKey,
  verifyAdminPassword,
  type EncryptedEnvelope
} from '../../src/security/secret-crypto.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-crypto-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('secret-crypto', () => {
  describe('encryptSecret / decryptSecret / isEncryptedEnvelope', () => {
    it('round-trips Vietnamese text and JSON with wasLegacyPlaintext=false', () => {
      const key = crypto.randomBytes(32);
      const payload = JSON.stringify({
        note: 'Xin chào Messenger — không thể thu hồi tin nhắn!',
        cookies: [{ key: 'c_user', value: '10000123456789' }]
      });

      const encrypted = encryptSecret(payload, key);
      expect(isEncryptedEnvelope(encrypted)).toBe(true);

      const envelope = JSON.parse(encrypted) as EncryptedEnvelope;
      expect(envelope.v).toBe(1);
      expect(envelope.alg).toBe('aes-256-gcm');
      expect(Buffer.from(envelope.iv, 'base64')).toHaveLength(12);
      expect(Buffer.from(envelope.tag, 'base64')).toHaveLength(16);

      const decrypted = decryptSecret(encrypted, key);
      expect(decrypted).toEqual({
        plaintext: payload,
        wasLegacyPlaintext: false
      });
    });

    it('uses a fresh random IV on every encryption', () => {
      const key = crypto.randomBytes(32);
      const first = JSON.parse(encryptSecret('same', key)) as EncryptedEnvelope;
      const second = JSON.parse(encryptSecret('same', key)) as EncryptedEnvelope;
      expect(first.iv).not.toBe(second.iv);
      expect(first.ct).not.toBe(second.ct);
    });

    it('identifies non-envelope strings as legacy plaintext', () => {
      const key = crypto.randomBytes(32);
      const legacyJson = JSON.stringify([{ key: 'xs', value: 'legacy' }]);
      expect(isEncryptedEnvelope(legacyJson)).toBe(false);
      expect(isEncryptedEnvelope('not-json')).toBe(false);
      expect(isEncryptedEnvelope(JSON.stringify({ v: 2, alg: 'aes-256-gcm', iv: '', tag: '', ct: '' }))).toBe(false);
      expect(isEncryptedEnvelope(JSON.stringify({ v: 1, alg: 'aes-128-gcm', iv: '', tag: '', ct: '' }))).toBe(false);
      expect(isEncryptedEnvelope(JSON.stringify({ v: 1, alg: 'aes-256-gcm', iv: 123, tag: '', ct: '' }))).toBe(false);

      expect(decryptSecret(legacyJson, key)).toEqual({
        plaintext: legacyJson,
        wasLegacyPlaintext: true
      });
    });

    it('throws descriptive Vietnamese error on tampered auth tag', () => {
      const key = crypto.randomBytes(32);
      const envelope = JSON.parse(encryptSecret('secret', key)) as EncryptedEnvelope;
      const tagBuf = Buffer.from(envelope.tag, 'base64');
      tagBuf[0] ^= 0xff;
      envelope.tag = tagBuf.toString('base64');

      expect(() => decryptSecret(JSON.stringify(envelope), key)).toThrow(
        'Không thể giải mã dữ liệu phiên (sai khoá mã hoá hoặc dữ liệu bị sửa đổi).'
      );
    });

    it('throws descriptive Vietnamese error on tampered ciphertext', () => {
      const key = crypto.randomBytes(32);
      const envelope = JSON.parse(encryptSecret('secret payload', key)) as EncryptedEnvelope;
      const ctBuf = Buffer.from(envelope.ct, 'base64');
      ctBuf[0] ^= 0x01;
      envelope.ct = ctBuf.toString('base64');

      expect(() => decryptSecret(JSON.stringify(envelope), key)).toThrow(
        'Không thể giải mã dữ liệu phiên (sai khoá mã hoá hoặc dữ liệu bị sửa đổi).'
      );
    });

    it('throws descriptive Vietnamese error when decrypted with wrong 32-byte key', () => {
      const keyA = crypto.randomBytes(32);
      const keyB = crypto.randomBytes(32);
      const encrypted = encryptSecret('cookie-data', keyA);

      expect(() => decryptSecret(encrypted, keyB)).toThrow(
        'Không thể giải mã dữ liệu phiên (sai khoá mã hoá hoặc dữ liệu bị sửa đổi).'
      );
    });

    it('rejects invalid key length', () => {
      const badKey = crypto.randomBytes(16);
      expect(() => encryptSecret('hi', badKey)).toThrow();
      expect(() => decryptSecret('hi', badKey)).toThrow();
    });
  });

  describe('loadOrCreateMasterKey', () => {
    it('prefers valid hex envKey and does not create key file', () => {
      const dir = makeTempDir();
      const keyFilePath = path.join(dir, 'nested', 'master.key');
      const expected = crypto.randomBytes(32);

      const loaded = loadOrCreateMasterKey({
        envKey: `  ${expected.toString('hex')}  `,
        keyFilePath
      });

      expect(loaded.equals(expected)).toBe(true);
      expect(fs.existsSync(keyFilePath)).toBe(false);
    });

    it('prefers valid base64 envKey', () => {
      const dir = makeTempDir();
      const keyFilePath = path.join(dir, 'master.key');
      const expected = crypto.randomBytes(32);

      const loaded = loadOrCreateMasterKey({
        envKey: expected.toString('base64'),
        keyFilePath
      });

      expect(loaded.equals(expected)).toBe(true);
      expect(fs.existsSync(keyFilePath)).toBe(false);
    });

    it('rejects invalid envKey with descriptive Vietnamese error', () => {
      const dir = makeTempDir();
      const keyFilePath = path.join(dir, 'master.key');

      expect(() =>
        loadOrCreateMasterKey({ envKey: 'too-short', keyFilePath })
      ).toThrow(/khoá|mã hoá|32 byte/i);

      expect(() =>
        loadOrCreateMasterKey({ envKey: Buffer.alloc(16, 1).toString('base64'), keyFilePath })
      ).toThrow(/khoá|mã hoá|32 byte/i);

      expect(() =>
        loadOrCreateMasterKey({ envKey: 'z'.repeat(64), keyFilePath })
      ).toThrow(/khoá|mã hoá|32 byte/i);
    });

    it('creates parent directories and reuses key file across calls', () => {
      const dir = makeTempDir();
      const keyFilePath = path.join(dir, 'keys', 'master.key');

      const first = loadOrCreateMasterKey({ keyFilePath });
      expect(first).toHaveLength(32);
      expect(fs.existsSync(keyFilePath)).toBe(true);

      const fileContent = fs.readFileSync(keyFilePath, 'utf8').trim();
      expect(fileContent).toMatch(/^[0-9a-f]{64}$/i);

      const second = loadOrCreateMasterKey({ keyFilePath });
      expect(second.equals(first)).toBe(true);
    });

    it('reads raw 32-byte and base64 key files and throws on corrupted file', () => {
      const dir = makeTempDir();
      const rawKeyPath = path.join(dir, 'raw.key');
      const rawKey = crypto.randomBytes(32);
      fs.writeFileSync(rawKeyPath, rawKey);
      expect(loadOrCreateMasterKey({ keyFilePath: rawKeyPath }).equals(rawKey)).toBe(true);

      const b64KeyPath = path.join(dir, 'b64.key');
      fs.writeFileSync(b64KeyPath, rawKey.toString('base64'), 'utf8');
      expect(loadOrCreateMasterKey({ keyFilePath: b64KeyPath }).equals(rawKey)).toBe(true);

      const badKeyPath = path.join(dir, 'bad.key');
      fs.writeFileSync(badKeyPath, 'corrupted-key-data', 'utf8');
      expect(() => loadOrCreateMasterKey({ keyFilePath: badKeyPath })).toThrow(/khoá|hỏng|không hợp lệ/i);
    });
  });

  describe('hashAdminPassword / isHashedAdminPassword / verifyAdminPassword', () => {
    it('produces scrypt$ formatted hash with random salts', () => {
      const h1 = hashAdminPassword('mat-khau-manh-123');
      const h2 = hashAdminPassword('mat-khau-manh-123');

      expect(h1.startsWith('scrypt$16384$8$1$')).toBe(true);
      expect(isHashedAdminPassword(h1)).toBe(true);
      expect(isHashedAdminPassword(h2)).toBe(true);
      expect(h1).not.toBe(h2);
    });

    it('verifies hashed passwords accurately', () => {
      const stored = hashAdminPassword('s3cr3t-P@ss!');
      expect(verifyAdminPassword('s3cr3t-P@ss!', stored)).toBe(true);
      expect(verifyAdminPassword('wrong-password', stored)).toBe(false);
    });

    it('supports legacy plaintext fallback with timing-safe equality', () => {
      expect(isHashedAdminPassword('plain-admin-pass')).toBe(false);
      expect(verifyAdminPassword('plain-admin-pass', 'plain-admin-pass')).toBe(true);
      expect(verifyAdminPassword('plain-admin-pasx', 'plain-admin-pass')).toBe(false);
      expect(verifyAdminPassword('short', 'plain-admin-pass')).toBe(false);
    });

    it('returns false for empty stored value or malformed scrypt hash', () => {
      expect(verifyAdminPassword('anything', '')).toBe(false);
      expect(verifyAdminPassword('anything', '   ')).toBe(false);
      expect(verifyAdminPassword('anything', 'scrypt$0$8$1$AAAA$BBBB')).toBe(false);
      expect(verifyAdminPassword('anything', 'scrypt$3$8$1$AAAA$BBBB')).toBe(false);
      expect(verifyAdminPassword('anything', 'scrypt$16384$8$1$bad!$bad!')).toBe(false);
    });
  });
});
