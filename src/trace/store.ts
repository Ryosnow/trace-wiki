import fs from 'node:fs';
import path from 'node:path';
import { listFilesRecursive } from '../util/fs.ts';
import { safeResolve } from '../util/paths.ts';

export function tracesDir(root: string): string {
  return path.join(root, '.tracewiki', 'traces');
}

export function manifestsDir(root: string): string {
  return path.join(tracesDir(root), 'manifests');
}

export function blobsDir(root: string): string {
  return path.join(tracesDir(root), 'blobs', 'sha256');
}

export function listManifestFiles(root: string): string[] {
  return listFilesRecursive(manifestsDir(root), (f) => f.endsWith('.json'));
}

export function loadManifests(root: string): any[] {
  const out: any[] = [];
  for (const f of listManifestFiles(root)) {
    try {
      const m = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (m && m.sealed) out.push({ ...m, _manifest_file: f });
    } catch {
      // ignore malformed manifest; doctor reports
    }
  }
  out.sort((a, b) => String(a.sealed_at || '').localeCompare(String(b.sealed_at || '')));
  return out;
}

export function readEventsFile(root: string, relEventsPath: string): any[] {
  const abs = safeResolve(tracesDir(root), relEventsPath);
  if (!fs.existsSync(abs)) return [];
  const out: any[] = [];
  for (const line of fs.readFileSync(abs, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // skip malformed
    }
  }
  return out;
}

export function capturesForTrace(root: string, traceId: string): { manifests: any[]; files: string[] } {
  const manifests = loadManifests(root).filter((m) => m.trace_id === traceId);
  const files = new Set<string>();
  for (const m of manifests) {
    if (m.raw_path) files.add(path.join(tracesDir(root), m.raw_path));
    if (m.events_path) files.add(path.join(tracesDir(root), m.events_path));
    if (m._manifest_file) files.add(m._manifest_file);
  }
  return { manifests, files: [...files] };
}

export function blobRefsFromManifest(m: any): string[] {
  return Array.isArray(m.blobs) ? m.blobs : [];
}

export function allBlobRefs(root: string, excludeTraceId?: string): Set<string> {
  const refs = new Set<string>();
  for (const m of loadManifests(root)) {
    if (excludeTraceId && m.trace_id === excludeTraceId) continue;
    for (const b of blobRefsFromManifest(m)) refs.add(b);
  }
  return refs;
}

export function countBlobs(root: string): number {
  return listFilesRecursive(blobsDir(root), (f) => /^[0-9a-f]{64}$/.test(path.basename(f))).length;
}
