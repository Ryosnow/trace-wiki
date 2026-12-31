import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './ids.ts';

export function ensureDir(dir: string, mode = 0o700): void {
  fs.mkdirSync(dir, { recursive: true, mode });
  try {
    // Best effort tighten private directories.
    if (mode === 0o700) fs.chmodSync(dir, mode);
  } catch {
    // ignore on filesystems that do not support chmod
  }
}

export function ensurePrivateDir(dir: string): void {
  ensureDir(dir, 0o700);
}

export function writeFileAtomic(file: string, content: string | Buffer, mode = 0o600): void {
  const dir = path.dirname(file);
  ensureDir(dir, mode === 0o600 ? 0o700 : 0o755);
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    // ignore
  }
  fs.renameSync(tmp, file);
  fsyncDir(dir);
}

export function fsyncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Some filesystems do not permit fsync on directories.
  }
}

export function appendFileDurable(file: string, content: string, mode = 0o600): void {
  ensureDir(path.dirname(file), mode === 0o600 ? 0o700 : 0o755);
  const fd = fs.openSync(file, 'a', mode);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function readTextIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err: any) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export function readJsonIfExists<T = any>(file: string): T | null {
  const text = readTextIfExists(file);
  if (text === null) return null;
  return JSON.parse(text) as T;
}

export function writeJsonAtomic(file: string, value: unknown, mode = 0o600): void {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n', mode);
}

export function fileSha256(file: string): string | null {
  try {
    return sha256Hex(fs.readFileSync(file));
  } catch (err: any) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export function fileMode(file: string): number | null {
  try {
    return fs.statSync(file).mode & 0o777;
  } catch (err: any) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export function ensurePrivateFile(file: string): void {
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // ignore
  }
}

export function listFilesRecursive(dir: string, filter?: (file: string) => boolean): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile() && (!filter || filter(full))) out.push(full);
    }
  }
  out.sort();
  return out;
}

export function safeJoin(root: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || normalized.includes('\0')) {
    throw new Error(`unsafe path: ${relPath}`);
  }
  const resolved = path.resolve(root, normalized);
  const rootWithSep = path.resolve(root) + path.sep;
  if (resolved !== path.resolve(root) && !resolved.startsWith(rootWithSep)) {
    throw new Error(`path escapes root: ${relPath}`);
  }
  return resolved;
}

export function removeFileIfExists(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (err: any) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

export function removeDirIfExists(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}
