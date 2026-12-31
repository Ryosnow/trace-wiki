import fs from 'node:fs';
import path from 'node:path';
import { TraceWikiError } from './errors.ts';

export function ensureDirSafe(dir: string, mode = 0o700): void {
  try {
    fs.mkdirSync(dir, { recursive: true, mode });
    if (mode === 0o700) {
      try { fs.chmodSync(dir, 0o700); } catch { /* ignore */ }
    }
  } catch (err: any) {
    throw new TraceWikiError('PERMISSION_ERROR', `cannot create directory ${dir}: ${err.message}`);
  }
}

export function normalizeRelPath(p: string): string {
  const s = p.replace(/\\/g, '/');
  if (!s || s.startsWith('/') || /^[A-Za-z]:\//.test(s) || s.includes('\0')) {
    throw new TraceWikiError('PATH_ESCAPE', `unsafe absolute or empty path: ${p}`);
  }
  const parts = s.split('/');
  if (parts.some((part) => part === '..' || part === '.')) {
    throw new TraceWikiError('PATH_ESCAPE', `unsafe path traversal: ${p}`);
  }
  return parts.filter((x) => x !== '').join('/');
}

export function safeResolve(root: string, rel: string): string {
  const normalized = normalizeRelPath(rel);
  const resolved = path.resolve(root, normalized);
  const rootAbs = path.resolve(root);
  if (resolved !== rootAbs && !resolved.startsWith(rootAbs + path.sep)) {
    throw new TraceWikiError('PATH_ESCAPE', `path escapes root: ${rel}`);
  }
  return resolved;
}

export function assertInside(root: string, target: string): void {
  const rootAbs = path.resolve(root);
  const targetAbs = path.resolve(target);
  if (targetAbs !== rootAbs && !targetAbs.startsWith(rootAbs + path.sep)) {
    throw new TraceWikiError('PATH_ESCAPE', `path escapes root: ${target}`);
  }
}
