import fs from 'node:fs';
import path from 'node:path';
import { TraceWikiError } from '../util/errors.ts';
import { ensureDirSafe, safeResolve } from '../util/paths.ts';
import { readTextIfExists, writeFileAtomic } from '../util/fs.ts';
import { sha256Hex } from '../util/ids.ts';
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.ts';
import type { PageData, LoadedPage } from './schema.ts';
import { TYPE_TO_DIR, DIR_TO_TYPE, validatePageData, validatePagePath } from './schema.ts';
import { evaluateFreshness as evalFresh } from './lifecycle.ts';

export function wikiPath(root: string, ...parts: string[]): string {
  return path.join(root, 'wiki', ...parts);
}

export function ensureWikiStructure(root: string): void {
  ensureDirSafe(root, 0o700);
  ensureDirSafe(path.join(root, '.tracewiki'), 0o700);
  ensureDirSafe(wikiPath(root), 0o755);
  ensureDirSafe(wikiPath(root, 'knowledge'), 0o755);
  ensureDirSafe(wikiPath(root, 'memory'), 0o755);
  for (const type of Object.keys(TYPE_TO_DIR)) {
    const layer = ['concept', 'guide', 'entity', 'synthesis'].includes(type) ? 'knowledge' : 'memory';
    ensureDirSafe(wikiPath(root, layer, TYPE_TO_DIR[type]), 0o755);
  }
  ensureDirSafe(wikiPath(root, 'governance', 'overrides'), 0o755);
  const logFile = wikiPath(root, 'log.md');
  if (!fs.existsSync(logFile)) {
    writeFileAtomic(logFile, '# TraceWiki Log\n\n', 0o644);
  }
  for (const layer of ['knowledge', 'memory'] as const) {
    const idx = wikiPath(root, layer, 'index.md');
    if (!fs.existsSync(idx)) {
      const title = layer === 'knowledge' ? '# Knowledge Index' : '# Memory Index';
      writeFileAtomic(idx, `${title}\n\n`, 0o644);
    }
  }
  const gitignore = path.join(root, '.gitignore');
  if (!fs.existsSync(gitignore)) {
    writeFileAtomic(gitignore, '.tracewiki/\nruntime/\n*.sqlite\n*.sqlite-wal\n*.sqlite-shm\n', 0o644);
  }
}

export function pageFiles(root: string, layers: string[] = ['knowledge', 'memory']): string[] {
  const out: string[] = [];
  for (const layer of layers) {
    for (const [dirName, type] of Object.entries(DIR_TO_TYPE)) {
      if ((layer === 'knowledge') !== (TYPE_TO_DIR[type].startsWith('concept') || ['guide', 'entity', 'synthesis'].includes(type))) continue;
      const dir = wikiPath(root, layer, dirName);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.md')) continue;
        if (name === 'index.md') continue;
        out.push(`wiki/${layer}/${dirName}/${name}`);
      }
    }
  }
  out.sort();
  return out;
}

export function readPageFile(root: string, relPath: string): LoadedPage {
  const abs = safeResolve(root, relPath);
  let raw: string;
  try {
    raw = fs.readFileSync(abs, 'utf8');
  } catch (err: any) {
    if (err && err.code === 'ENOENT') throw new TraceWikiError('NOT_FOUND', `page not found: ${relPath}`);
    throw err;
  }
  const parsed = parseFrontmatter(raw);
  return {
    relPath: relPath.replace(/\\/g, '/'),
    absPath: abs,
    data: parsed.data as PageData,
    body: parsed.body,
    raw: parsed.raw,
    sha256: sha256Hex(raw),
  };
}

export function listPages(root: string, layers: string[] = ['knowledge', 'memory']): LoadedPage[] {
  const pages: LoadedPage[] = [];
  for (const rel of pageFiles(root, layers)) {
    // Only paths that fit the fixed type directories are pages.
    const parts = rel.split('/');
    if (parts.length !== 4) continue;
    if (!DIR_TO_TYPE[parts[2]]) continue;
    try {
      const page = readPageFile(root, rel);
      pages.push(page);
    } catch {
      // Ignore malformed files during broad scans; lint reports them separately.
    }
  }
  return pages;
}

export function readAllPageFilesForLint(root: string, layers: string[] = ['knowledge', 'memory']): { relPath: string; page?: LoadedPage; error?: string }[] {
  const out: { relPath: string; page?: LoadedPage; error?: string }[] = [];
  for (const rel of pageFiles(root, layers)) {
    try {
      out.push({ relPath: rel, page: readPageFile(root, rel) });
    } catch (err: any) {
      out.push({ relPath: rel, error: err.message });
    }
  }
  return out;
}

export function findPageById(root: string, id: string): LoadedPage | null {
  const pages = listPages(root);
  for (const p of pages) {
    if (p.data.id === id) return p;
  }
  return null;
}

export function findPagesByAliasOrId(root: string, needle: string): LoadedPage[] {
  const pages = listPages(root);
  const exact: LoadedPage[] = [];
  const rest: LoadedPage[] = [];
  const lower = needle.toLowerCase();
  for (const p of pages) {
    if (p.data.id === needle) exact.push(p);
    else {
      const aliases = Array.isArray(p.data.aliases) ? p.data.aliases : [];
      if (aliases.some((a) => String(a).toLowerCase() === lower)) rest.push(p);
      else if (typeof p.data.title === 'string' && p.data.title.toLowerCase() === lower) rest.push(p);
    }
  }
  return [...exact, ...rest];
}

export function buildLayerIndexContent(root: string, layer: string, overlay?: Map<string, PageData>, excludePaths?: Set<string>): string {
  const entries: { rel: string; data: PageData }[] = [];
  if (overlay) {
    for (const [rel, data] of overlay.entries()) {
      if (data.layer === layer) entries.push({ rel, data });
    }
  }
  for (const page of listPages(root, [layer])) {
    if (excludePaths && excludePaths.has(page.relPath)) continue;
    if (overlay && overlay.has(page.relPath)) {
      const idx = entries.findIndex((e) => e.rel === page.relPath);
      if (idx >= 0) {
        if (overlay.get(page.relPath)!.status === 'deprecated' || true) entries[idx] = { rel: page.relPath, data: overlay.get(page.relPath)! };
        continue;
      }
    }
    entries.push({ rel: page.relPath, data: page.data });
  }
  // Deduplicate by path, overlay wins.
  const byPath = new Map<string, PageData>();
  for (const e of entries) byPath.set(e.rel, e.data);
  const sorted = [...byPath.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const lines = sorted.map(([rel, d]) => {
    const fromWiki = rel.startsWith('wiki/') ? rel.slice(5) : rel;
    const tags = Array.isArray(d.tags) ? d.tags.join(',') : '';
    return `- [${d.title}](${fromWiki}) | layer=${d.layer} | source_type=${d.source_type} | scope=${d.scope} | type=${d.type} | tags=${tags} | updated=${d.updated_at}`;
  });
  const title = layer === 'knowledge' ? '# Knowledge Index' : '# Memory Index';
  return `${title}\n\n<!-- generated from frontmatter by tracewiki reindex; do not edit by hand -->\n${lines.join('\n')}${lines.length ? '\n' : ''}`;
}

export function logPath(root: string): string {
  return wikiPath(root, 'log.md');
}

export function readLog(root: string): string {
  return readTextIfExists(logPath(root)) ?? '# TraceWiki Log\n\n';
}

export function appendLogOperation(baseLog: string, line: string, operationId: string): string {
  if (baseLog.includes(`operation=${operationId}`)) return baseLog;
  const prefix = baseLog.endsWith('\n') ? baseLog : baseLog + '\n';
  return prefix + line + '\n';
}

export function formatLogLine(fields: Record<string, string | number | null | undefined>): string {
  const timestamp = fields.timestamp || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const parts = [timestamp];
  const order = ['op', 'operation', 'proposal_revision', 'layer', 'source_type', 'page', 'from', 'to', 'reason', 'base_sha256', 'after_sha256', 'mode', 'approval', 'actor', 'base', 'result'];
  for (const key of order) {
    if (fields[key] !== undefined && fields[key] !== null) parts.push(`${key}=${String(fields[key]).replace(/[\r\n|]/g, ' ')}`);
  }
  for (const [k, v] of Object.entries(fields)) {
    if (order.includes(k) || k === 'timestamp') continue;
    if (v !== undefined && v !== null) parts.push(`${k}=${String(v).replace(/[\r\n|]/g, ' ')}`);
  }
  return parts.join(' | ');
}

export function writePageContent(root: string, relPath: string, data: Record<string, any>, body: string): string {
  const text = stringifyFrontmatter(data, body);
  const abs = safeResolve(root, relPath);
  writeFileAtomic(abs, text, 0o644);
  return text;
}

export function pageSummary(page: LoadedPage): any {
  const state = evalFresh(page);
  return {
    page_id: page.data.id,
    layer: page.data.layer,
    type: page.data.type,
    source_type: page.data.source_type,
    scope: page.data.scope,
    status: page.data.status,
    effective_status: state.status,
    claim_type: page.data.claim_type,
    confidence: page.data.confidence,
    verified_at: page.data.verified_at,
    review_after: page.data.review_after,
    stale: state.stale,
    disputed: state.disputed,
    warnings: state.warnings,
  };
}
