import fs from 'node:fs';
import path from 'node:path';
import { TraceWikiError } from './errors.ts';
import { ensureDirSafe } from './paths.ts';

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

export interface LockHandle {
  release: () => void;
  path: string;
}

function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err && err.code === 'EPERM';
  }
}

export function acquireWriterLock(root: string, timeoutMs = 5000): LockHandle {
  const lockDir = path.join(root, '.tracewiki', 'locks');
  ensureDirSafe(lockDir, 0o700);
  const lockPath = path.join(lockDir, 'wiki.lock');
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, acquired_at: new Date().toISOString() }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        path: lockPath,
        release: () => {
          if (released) return;
          released = true;
          try {
            const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (data.token === token) fs.unlinkSync(lockPath);
          } catch {
            try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
          }
        },
      };
    } catch (err: any) {
      if (!err || err.code !== 'EEXIST') throw err;
      // Reclaim stale lock from dead process.
      try {
        const text = fs.readFileSync(lockPath, 'utf8');
        const data = JSON.parse(text);
        if (data && data.pid && !pidAlive(data.pid)) {
          try { fs.unlinkSync(lockPath); continue; } catch { /* raced */ }
        }
      } catch {
        // Lock file may be mid-write; retry until deadline.
      }
      if (Date.now() >= deadline) {
        throw new TraceWikiError('WIKI_BUSY', `wiki writer lock busy: ${lockPath}`, null, 5);
      }
      sleepSync(25);
    }
  }
}

export function withWriterLock<T>(root: string, fn: () => T, timeoutMs = 5000): T {
  const lock = acquireWriterLock(root, timeoutMs);
  try {
    return fn();
  } finally {
    lock.release();
  }
}

// Cooperative shared-reader lock marker. Writers wait for readers to drain.
export function withReadLock<T>(root: string, fn: () => T, timeoutMs = 5000): T {
  const lockDir = path.join(root, '.tracewiki', 'locks');
  ensureDirSafe(lockDir, 0o700);
  const readersDir = path.join(lockDir, 'readers');
  ensureDirSafe(readersDir, 0o700);
  const writerPath = path.join(lockDir, 'wiki.lock');
  const deadline = Date.now() + timeoutMs;
  const readerPath = path.join(readersDir, `${process.pid}-${Math.random().toString(16).slice(2)}.reader`);
  while (true) {
    if (!fs.existsSync(writerPath)) {
      try {
        fs.writeFileSync(readerPath, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
        if (!fs.existsSync(writerPath)) {
          try {
            return fn();
          } finally {
            try { fs.unlinkSync(readerPath); } catch { /* ignore */ }
          }
        }
        try { fs.unlinkSync(readerPath); } catch { /* ignore */ }
      } catch {
        try { fs.unlinkSync(readerPath); } catch { /* ignore */ }
      }
    }
    if (Date.now() >= deadline) {
      throw new TraceWikiError('WIKI_BUSY', 'wiki reader lock busy', null, 5);
    }
    sleepSync(15);
  }
}
