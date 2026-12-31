import fs from 'node:fs';
import path from 'node:path';
import { ensureDirSafe } from '../util/paths.ts';
import { randomUUID } from '../util/ids.ts';
import { readJsonIfExists, writeJsonAtomic } from '../util/fs.ts';

export function installMetaPath(root: string): string {
  return path.join(root, '.tracewiki', 'install.json');
}

export function getInstallMeta(root: string): { install_id: string; created_at: string } {
  const p = installMetaPath(root);
  const existing = readJsonIfExists<{ install_id: string; created_at: string }>(p);
  if (existing && existing.install_id) return existing;
  ensureDirSafe(path.dirname(p), 0o700);
  const meta = { install_id: randomUUID(), created_at: new Date().toISOString() };
  writeJsonAtomic(p, meta, 0o600);
  return meta;
}

export function getInstallId(root: string): string {
  return getInstallMeta(root).install_id;
}

export function wikiRoot(root: string): string {
  return path.join(root, 'wiki');
}
