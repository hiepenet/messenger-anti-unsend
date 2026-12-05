import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RotatingFileLogger } from '../../src/core/logger.js';

describe('RotatingFileLogger', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'au-logger-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes structured lines and rotates app.log when exceeding maxBytes', () => {
    const logPath = path.join(tmpDir, 'logs', 'app.log');
    const logger = new RotatingFileLogger(logPath, { maxBytes: 120, maxBackups: 2 });

    logger.info('First startup message line with payload AAAAAAAAAAAAAAAA');
    logger.warn('Second warning message line with payload BBBBBBBBBBBBBBBB');
    logger.error('Third error message line with payload CCCCCCCCCCCCCCCCCC');

    expect(fs.existsSync(logPath)).toBe(true);
    expect(fs.existsSync(`${logPath}.1`)).toBe(true);
    expect(fs.existsSync(`${logPath}.2`)).toBe(true);

    const combined =
      fs.readFileSync(`${logPath}.2`, 'utf8') +
      '\n' +
      fs.readFileSync(`${logPath}.1`, 'utf8') +
      '\n' +
      fs.readFileSync(logPath, 'utf8');
    expect(combined).toContain('[INFO]');
    expect(combined).toContain('[WARN]');
    expect(combined).toContain('[ERROR]');
    expect(combined).toContain('Third error message');
  });
});
