import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WikiError } from '../errors.js';

export function sha256(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function readText(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

/**
 * Write a file atomically: temp file in the same directory, fsync, rename.
 * A failure before rename leaves the previous file untouched.
 */
export function atomicWriteFile(file: string, data: string | Buffer, maxBytes?: number): void {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  if (maxBytes !== undefined && buffer.byteLength > maxBytes) {
    throw new WikiError('TOO_LARGE', `content is ${buffer.byteLength} bytes, limit is ${maxBytes}`, {
      size: buffer.byteLength,
      limit: maxBytes,
    });
  }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeSync(fd, buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    syncDir(dir);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw error;
  }
}

function syncDir(dir: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is best effort and unsupported on some platforms.
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}
