import fs from 'node:fs';
import path from 'node:path';

export interface RotatingFileLoggerOptions {
  maxBytes?: number;
  maxBackups?: number;
}

export class RotatingFileLogger {
  private readonly logFilePath: string;
  private readonly maxBytes: number;
  private readonly maxBackups: number;

  constructor(logFilePath: string, options: RotatingFileLoggerOptions = {}) {
    this.logFilePath = path.resolve(logFilePath);
    this.maxBytes = Math.max(100, options.maxBytes ?? 2 * 1024 * 1024);
    this.maxBackups = Math.max(1, options.maxBackups ?? 2);
  }

  info(message: string, meta?: unknown): void {
    this.write('INFO', message, meta);
  }

  warn(message: string, meta?: unknown): void {
    this.write('WARN', message, meta);
  }

  error(message: string, meta?: unknown): void {
    this.write('ERROR', message, meta);
  }

  private write(level: 'INFO' | 'WARN' | 'ERROR', message: string, meta?: unknown): void {
    try {
      fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
      const ts = new Date().toISOString();
      const suffix =
        meta !== undefined
          ? ` ${meta instanceof Error ? meta.stack ?? meta.message : JSON.stringify(meta)}`
          : '';
      const line = `[${ts}] [${level}] ${message}${suffix}\n`;
      this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'));
      fs.appendFileSync(this.logFilePath, line, 'utf8');
    } catch {
      // Never crash the service due to disk logging errors
    }
  }

  private rotateIfNeeded(incomingBytes: number): void {
    let currentSize = 0;
    try {
      currentSize = fs.statSync(this.logFilePath).size;
    } catch {
      return;
    }

    if (currentSize + incomingBytes <= this.maxBytes) {
      return;
    }

    for (let i = this.maxBackups; i >= 1; i--) {
      const src = i === 1 ? this.logFilePath : `${this.logFilePath}.${i - 1}`;
      const dst = `${this.logFilePath}.${i}`;
      try {
        if (fs.existsSync(dst)) {
          fs.unlinkSync(dst);
        }
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      } catch {
        // Ignore individual rotation errors
      }
    }
  }
}
