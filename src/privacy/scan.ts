import fs from 'node:fs';
import path from 'node:path';
import { TraceWikiError } from '../util/errors.ts';
import { sha256Hex } from '../util/ids.ts';
import { listFilesRecursive } from '../util/fs.ts';
import { loadConfig } from '../config/config.ts';
import { detectSensitive } from '../capture/redactor.ts';

export interface ScanFinding {
  path: string;
  area: string;
  rule: string;
  line: number;
  severity: 'leak' | 'private_raw' | 'warning';
  hash: string;
}

function areaForRel(rel: string): { area: string; privateRaw: boolean } | null {
  if (rel.startsWith('.tracewiki/traces/raw/')) return { area: 'raw', privateRaw: true };
  if (rel.startsWith('.tracewiki/traces/events/')) return { area: 'events', privateRaw: false };
  if (rel.startsWith('.tracewiki/traces/blobs/')) return { area: 'blobs', privateRaw: false };
  if (rel.startsWith('.tracewiki/traces/manifests/')) return { area: 'manifests', privateRaw: false };
  if (rel.startsWith('.tracewiki/documents/')) return { area: 'documents', privateRaw: false };
  if (rel.startsWith('.tracewiki/manual/')) return { area: 'manual', privateRaw: false };
  if (rel.startsWith('.tracewiki/jobs/')) return { area: 'jobs', privateRaw: false };
  if (rel.startsWith('.tracewiki/proposals/')) return { area: 'proposals', privateRaw: false };
  if (rel.startsWith('.tracewiki/quarantine/')) return { area: 'quarantine', privateRaw: false };
  if (rel.startsWith('.tracewiki/state/journal/')) return { area: 'journal', privateRaw: false };
  if (rel.startsWith('.tracewiki/approvals/')) return { area: 'approvals', privateRaw: false };
  if (rel.startsWith('wiki/')) return { area: 'wiki', privateRaw: false };
  return null;
}

export function privacyScan(root: string, opts: { includeRaw?: boolean; maxFindings?: number } = {}): any {
  const cfg = loadConfig(root);
  const deny = cfg.privacy.denylist_patterns || [];
  const findings: ScanFinding[] = [];
  const files = listFilesRecursive(root, (f) => {
    const rel = path.relative(root, f).replace(/\\/g, '/');
    if (rel.startsWith('.git/')) return false;
    if (rel.startsWith('.tracewiki/locks/')) return false;
    if (rel.startsWith('.tracewiki/state/state.sqlite')) return false;
    if (rel.startsWith('.tracewiki/state/budget-ledger.jsonl')) return false;
    if (rel.startsWith('.tracewiki/traces/raw/') && opts.includeRaw === false) return false;
    if (rel.startsWith('runtime/')) return false;
    return true;
  });
  const maxFindings = opts.maxFindings ?? 500;
  let truncated = false;
  let leaks = 0;
  const byArea: Record<string, number> = {};
  const byRule: Record<string, number> = {};
  for (const file of files) {
    const rel = path.relative(root, file).replace(/\\/g, '/');
    const areaInfo = areaForRel(rel);
    if (!areaInfo) continue;
    let text: string;
    try {
      const stat = fs.statSync(file);
      if (stat.size > 20 * 1024 * 1024) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      const rules = detectSensitive(line, deny);
      if (rules.length === 0) continue;
      for (const rule of rules) {
        byRule[rule] = (byRule[rule] || 0) + 1;
        if (areaInfo.privateRaw) {
          byArea[areaInfo.area] = (byArea[areaInfo.area] || 0) + 1;
          continue;
        }
        leaks++;
        byArea[areaInfo.area] = (byArea[areaInfo.area] || 0) + 1;
        if (findings.length < maxFindings) {
          findings.push({
            path: rel,
            area: areaInfo.area,
            rule,
            line: i + 1,
            severity: 'leak',
            hash: sha256Hex(line).slice(0, 12),
          });
        } else {
          truncated = true;
        }
      }
    }
  }
  return {
    root,
    scanned_files: files.length,
    leak_count: leaks,
    ok: leaks === 0,
    findings,
    truncated,
    counts_by_area: byArea,
    counts_by_rule: byRule,
  };
}
