import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TraceWikiError } from '../util/errors.ts';
import { sha256Hex } from '../util/ids.ts';
import { evaluateFreshness, defaultIncludedBySearch } from '../wiki/lifecycle.ts';
import type { SearchIncludeOpts } from '../wiki/lifecycle.ts';
import { listPages, readPageFile } from '../wiki/store.ts';
import type { LoadedPage } from '../wiki/schema.ts';
import { parseQuery } from './query.ts';
import { recoverJournals } from '../wiki/transaction.ts';
import { withReadLock } from '../util/lock.ts';
import { isProjectAllowed } from '../util/projects.ts';
import type { ProjectFilter } from '../util/projects.ts';

export interface SearchOptions extends SearchIncludeOpts, ProjectFilter {
  root: string;
  query: string;
  layers?: string[];
  types?: string[];
  tags?: string[];
  project?: string | null;
  sourceType?: string | null;
  limit?: number;
  any?: boolean;
  regex?: boolean;
  all?: boolean;
  excludeHypothesis?: boolean;
}

export interface SearchResultItem {
  page_id: string;
  title: string;
  layer: string;
  type: string;
  source_type: string;
  scope: string;
  path: string;
  citation: string;
  page_sha256: string;
  excerpt_sha256: string;
  matched_lines: number[];
  rank: number;
  snippet: string;
  status: string;
  claim_type: string;
  confidence: number;
  verified_at: string | null;
  review_after: string;
  freshness: { state: string; review_due: boolean };
  stale: boolean;
  disputed: boolean;
  warnings: string[];
  sources: string[];
  tags: string[];
  project: string | null;
  project_id: string | null;
}

export interface SearchResponse {
  query: string;
  wiki_revision: string;
  snapshot_id: string;
  layer_counts: Record<string, number>;
  results: SearchResultItem[];
}

interface RgMatch {
  line: number;
  text: string;
}

function getWikiRevision(root: string): string {
  try {
    const res = spawnSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' });
    if (res.status === 0 && res.stdout.trim()) return `git:${res.stdout.trim()}`;
  } catch {
    // ignore
  }
  return 'git:uncommitted';
}

function runRg(root: string, args: string[], paths: string[]): { matches: Map<string, RgMatch[]>; stderr: string } {
  const maxBuffer = 128 * 1024 * 1024;
  const fullArgs = ['--json', '--no-messages', ...args, '--', ...paths];
  const res = spawnSync('rg', fullArgs, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer,
    timeout: 2000,
  });
  if (res.error) {
    const anyErr = res.error as any;
    if (anyErr.code === 'ENOENT') {
      throw new TraceWikiError('CONFIG_RG_MISSING', 'ripgrep (rg) was not found in PATH', null, 3);
    }
    if (anyErr.code === 'ETIMEDOUT') {
      throw new TraceWikiError('QUERY_TIMEOUT', 'query timed out after 2 seconds');
    }
    throw new TraceWikiError('QUERY_FAILED', `rg failed: ${anyErr.message}`);
  }
  if (res.status !== 0 && res.status !== 1) {
    throw new TraceWikiError('QUERY_FAILED', `rg exited with status ${res.status}: ${(res.stderr || '').slice(0, 500)}`);
  }
  const stdout = res.stdout || '';
  if (Buffer.byteLength(stdout, 'utf8') > 64 * 1024 * 1024) {
    throw new TraceWikiError('QUERY_TOO_BROAD', 'query scan output exceeded 64 MiB');
  }
  const matches = new Map<string, RgMatch[]>();
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type !== 'match') continue;
    const rawPath = obj.data?.path?.text;
    if (!rawPath) continue;
    const rel = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const lineNo = Number(obj.data?.line_number ?? 0);
    const text = String(obj.data?.lines?.text ?? '').replace(/\r?\n$/, '');
    const arr = matches.get(rel) || [];
    if (!arr.some((m) => m.line === lineNo && m.text === text)) arr.push({ line: lineNo, text });
    matches.set(rel, arr);
  }
  return { matches, stderr: res.stderr || '' };
}

function metadataMatches(page: LoadedPage, opts: SearchOptions): boolean {
  const d = page.data;
  if (!isProjectAllowed(d.project ?? null, d.project_id ?? null, opts)) return false;
  if (opts.layers && opts.layers.length > 0 && !opts.layers.includes(d.layer)) return false;
  if (opts.types && opts.types.length > 0 && !opts.types.includes(d.type)) return false;
  if (opts.sourceType && d.source_type !== opts.sourceType) return false;
  if (opts.tags && opts.tags.length > 0) {
    const pageTags = new Set((d.tags || []).map((t: string) => t.toLowerCase()));
    for (const tag of opts.tags) if (!pageTags.has(tag.toLowerCase())) return false;
  }
  if (opts.project) {
    const p = opts.project.toLowerCase();
    const alias = d.project ? String(d.project).toLowerCase() : '';
    const pid = d.project_id ? String(d.project_id).toLowerCase() : '';
    if (p !== alias && p !== pid) return false;
  }
  const state = evaluateFreshness(page);
  if (!defaultIncludedBySearch(state, opts)) return false;
  if (opts.excludeHypothesis && d.claim_type === 'hypothesis') return false;
  return true;
}

function hasMetadataFilter(opts: SearchOptions): boolean {
  return !!(
    (opts.types && opts.types.length) ||
    (opts.tags && opts.tags.length) ||
    opts.project ||
    opts.sourceType ||
    opts.layers && opts.layers.length === 1
  );
}

function computeRank(page: LoadedPage, opts: SearchOptions, parsed: { raw: string; terms: string[]; mode: string }, matchedLines: number[]): number {
  const d = page.data;
  const q = opts.query.trim().toLowerCase();
  let score = matchedLines.length > 0 ? 10 + Math.min(10, matchedLines.length) : 5;
  const title = String(d.title || '').toLowerCase();
  const aliases = (d.aliases || []).map((a: any) => String(a).toLowerCase());
  const tags = (d.tags || []).map((t: any) => String(t).toLowerCase());
  const entities = (d.entities || []).map((e: any) => String(e).toLowerCase());
  if (q && title === q) score += 60;
  else if (aliases.includes(q)) score += 50;
  else if (q && title.includes(q)) score += 30;
  else if (q && aliases.some((a: string) => a.includes(q))) score += 25;
  for (const term of parsed.terms) {
    const t = term.toLowerCase();
    if (title === t) score += 25;
    else if (title.includes(t)) score += 12;
    if (aliases.includes(t)) score += 18;
    else if (aliases.some((a: string) => a.includes(t))) score += 10;
    if (tags.includes(t) || entities.includes(t)) score += 8;
  }
  if (d.claim_type === 'fact' && d.verified_at) score += 1;
  return Math.max(0, Math.min(100, Math.round(score)));
}

function freshnessInfo(page: LoadedPage, state: ReturnType<typeof evaluateFreshness>): { state: string; review_due: boolean } {
  let st = 'fresh';
  if (state.deprecated) st = 'deprecated';
  else if (state.stale) st = 'stale';
  else if (state.needsReview) st = 'needs_review';
  return { state: st, review_due: state.expired };
}

function pickSnippet(page: LoadedPage, matched: RgMatch[]): { snippet: string; line: number } {
  const fmLines = page.raw.split('\n').indexOf('---', 1);
  const frontmatterEnd = fmLines >= 1 ? fmLines + 1 : 0;
  const bodyMatches = matched.filter((m) => m.line > frontmatterEnd && m.text.trim() !== '');
  const chosen = bodyMatches[0] ?? matched.find((m) => m.text.trim() !== '') ?? matched[0];
  if (chosen) return { snippet: chosen.text.trim().slice(0, 300), line: chosen.line };
  const bodyLines = page.body.split('\n');
  const firstText = bodyLines.find((l) => l.trim() && !l.startsWith('#')) || bodyLines.find((l) => l.trim()) || '';
  return { snippet: firstText.trim().slice(0, 300), line: frontmatterEnd + 1 };
}

function performSearchOnce(opts: SearchOptions, attempt: number): SearchResponse {
  const root = opts.root;
  const layers = opts.layers && opts.layers.length ? opts.layers : ['knowledge', 'memory'];
  const limit = Math.max(1, Math.min(100, opts.limit ?? 20));
  const parsed = parseQuery(opts.query ?? '', {
    regex: opts.regex,
    any: opts.any,
    all: opts.all,
    metadataFilter: hasMetadataFilter(opts),
  });
  const pages = listPages(root, layers);
  const candidatePages = pages.filter((p) => metadataMatches(p, opts));
  if (candidatePages.length > 10000) {
    throw new TraceWikiError('QUERY_TOO_BROAD', 'query matched more than 10,000 candidate pages');
  }
  if (candidatePages.length === 0) {
    return {
      query: opts.query ?? '',
      wiki_revision: getWikiRevision(root),
      snapshot_id: 'sha256:' + sha256Hex(''),
      layer_counts: { knowledge: 0, memory: 0 },
      results: [],
    };
  }
  const byPath = new Map<string, LoadedPage>();
  for (const p of candidatePages) byPath.set(p.relPath, p);

  let matchedMap = new Map<string, RgMatch[]>();
  if (parsed.mode !== 'all') {
    const relPaths = candidatePages.map((p) => p.relPath);
    if (parsed.mode === 'regex') {
      const { matches } = runRg(root, ['-i', '-e', parsed.terms[0]], relPaths);
      matchedMap = matches;
    } else if (parsed.any) {
      const rgArgs = ['-i', '-F'];
      for (const term of parsed.terms) rgArgs.push('-e', term);
      const { matches } = runRg(root, rgArgs, relPaths);
      matchedMap = matches;
    } else {
      let intersection: Set<string> | null = null;
      const lineUnion = new Map<string, RgMatch[]>();
      for (const term of parsed.terms) {
        const { matches } = runRg(root, ['-i', '-F', '-e', term], relPaths);
        const keys = new Set<string>(matches.keys());
        if (intersection === null) intersection = keys;
        else intersection = new Set([...intersection].filter((k) => keys.has(k)));
        for (const [k, arr] of matches) {
          const prev = lineUnion.get(k) || [];
          const seen = new Set(prev.map((m) => `${m.line}:${m.text}`));
          for (const m of arr) {
            if (!seen.has(`${m.line}:${m.text}`)) {
              prev.push(m);
              seen.add(`${m.line}:${m.text}`);
            }
          }
          lineUnion.set(k, prev);
        }
      }
      for (const key of intersection ?? []) {
        const arr = lineUnion.get(key) ?? [];
        arr.sort((a, b) => a.line - b.line);
        matchedMap.set(key, arr);
      }
    }
  } else {
    for (const p of candidatePages) matchedMap.set(p.relPath, []);
  }

  if (matchedMap.size > 10000) {
    throw new TraceWikiError('QUERY_TOO_BROAD', 'query matched more than 10,000 pages');
  }

  // Verify page hashes and build results.
  const results: SearchResultItem[] = [];
  let changed = false;
  for (const [rel, matches] of matchedMap.entries()) {
    const original = byPath.get(rel);
    if (!original) continue;
    let currentRaw: string;
    try {
      currentRaw = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      changed = true;
      continue;
    }
    const currentSha = sha256Hex(currentRaw);
    if (currentSha !== original.sha256) {
      changed = true;
      continue;
    }
    const page = original;
    const state = evaluateFreshness(page);
    const { snippet, line } = pickSnippet(page, matches);
    const matchedLines = matches.map((m) => m.line).sort((a, b) => a - b).slice(0, 50);
    const citation = `${page.relPath}#L${line}`;
    const rank = computeRank(page, opts, parsed, matchedLines);
    const warnings = [...state.warnings];
    if (opts.excludeHypothesis === false && page.data.claim_type === 'hypothesis' && !warnings.includes('HYPOTHESIS_UNVERIFIED')) {
      warnings.push('HYPOTHESIS_UNVERIFIED');
    }
    results.push({
      page_id: page.data.id,
      title: page.data.title,
      layer: page.data.layer,
      type: page.data.type,
      source_type: page.data.source_type,
      scope: page.data.scope,
      path: page.relPath,
      citation,
      page_sha256: page.sha256,
      excerpt_sha256: sha256Hex(snippet),
      matched_lines: matchedLines,
      rank,
      snippet,
      status: page.data.status,
      claim_type: page.data.claim_type,
      confidence: page.data.confidence,
      verified_at: page.data.verified_at,
      review_after: page.data.review_after,
      freshness: freshnessInfo(page, state),
      stale: state.stale || state.needsReview,
      disputed: state.disputed,
      warnings,
      sources: (page.data.sources || []).map((s: any) => s.ref),
      tags: page.data.tags || [],
      project: page.data.project ?? null,
      project_id: page.data.project_id ?? null,
    });
  }
  if (changed) {
    if (attempt === 0) return performSearchOnce(opts, 1);
    throw new TraceWikiError('SNAPSHOT_CHANGED', 'wiki pages changed while executing query');
  }
  results.sort((a, b) => b.rank - a.rank || a.path.localeCompare(b.path));
  const limited = results.slice(0, limit);
  const layerCounts: Record<string, number> = { knowledge: 0, memory: 0 };
  for (const r of limited) layerCounts[r.layer] = (layerCounts[r.layer] || 0) + 1;
  const snapshotSource = candidatePages
    .map((p) => `${p.relPath}\u0000${p.sha256}`)
    .sort()
    .join('\n');
  const snapshotId = 'sha256:' + sha256Hex(snapshotSource).slice(0, 16);
  return {
    query: opts.query ?? '',
    wiki_revision: getWikiRevision(root),
    snapshot_id: snapshotId,
    layer_counts: layerCounts,
    results: limited,
  };
}

export function searchWiki(opts: SearchOptions): SearchResponse {
  recoverJournals(opts.root);
  return withReadLock(opts.root, () => performSearchOnce(opts, 0));
}

export interface ContextOptions extends SearchOptions {
  maxChars?: number;
  perPageLimit?: number;
}

export function buildContext(opts: ContextOptions): any {
  recoverJournals(opts.root);
  return withReadLock(opts.root, () => buildContextLocked(opts));
}

function buildContextLocked(opts: ContextOptions): any {
  const maxChars = Math.max(200, Math.min(60000, opts.maxChars ?? (opts.layers && opts.layers.length === 1 && opts.layers[0] === 'memory' ? 6000 : 4000)));
  const searchOpts: SearchOptions = { ...opts, limit: Math.min(10, opts.limit ?? 8) };
  if (!opts.includeHypothesis && opts.excludeHypothesis === undefined) searchOpts.excludeHypothesis = true;
  const search = performSearchOnce(searchOpts, 0);
  const blocks: string[] = [];
  const results: any[] = [];
  let used = 0;
  for (const item of search.results) {
    let page: LoadedPage;
    try {
      page = readPageFile(opts.root, item.path);
    } catch {
      continue;
    }
    const lines = page.raw.split('\n');
    const bodyStart = page.raw.split('\n').indexOf('---', 1) + 1;
    let excerpt = '';
    let citation = item.citation;
    const matched = item.matched_lines || [];
    if (matched.length > 0) {
      const chosen = matched.filter((n) => n > bodyStart)[0] ?? matched[0];
      const start = Math.max(bodyStart + 1, chosen - 2);
      const end = Math.min(lines.length, chosen + 2);
      excerpt = lines.slice(start - 1, end).join('\n').trim();
      citation = `${page.relPath}#L${start}-L${end}`;
    } else {
      const bodyLines = lines.slice(bodyStart).filter((l: string) => l.trim() !== '');
      excerpt = bodyLines.slice(0, 12).join('\n').trim();
      citation = `${page.relPath}#L${bodyStart + 1}`;
    }
    if (excerpt.length > 900) excerpt = excerpt.slice(0, 897) + '...';
    const header = `## ${item.title} [${item.layer}/${item.type}] (${item.claim_type})\n` +
      `citation: ${citation}\n` +
      `page_id: ${item.page_id} | page_sha256: ${item.page_sha256} | snapshot_id: ${search.snapshot_id}\n` +
      `freshness: ${item.freshness.state} | warnings: ${item.warnings.length ? item.warnings.join(',') : 'none'}\n`;
    const block = `${header}\n${excerpt}\n`;
    if (used + block.length > maxChars) {
      const remaining = maxChars - used;
      if (remaining < 120) break;
      blocks.push(block.slice(0, remaining - 3) + '...');
      used = maxChars;
      results.push({ ...item, excerpt: block.slice(0, remaining - 3), citation, excerpt_sha256: sha256Hex(block.slice(0, remaining - 3)) });
      break;
    }
    blocks.push(block);
    used += block.length;
    results.push({ ...item, excerpt, citation, excerpt_sha256: sha256Hex(excerpt) });
  }
  const text = blocks.join('\n');
  return {
    query: opts.query ?? '',
    wiki_revision: search.wiki_revision,
    snapshot_id: search.snapshot_id,
    layer_counts: search.layer_counts,
    max_chars: maxChars,
    used_chars: used,
    text,
    results,
  };
}

function extractSection(body: string, section: string | null): { text: string; startLine: number; endLine: number } {
  const lines = body.split('\n');
  if (!section) {
    return { text: body, startLine: 1, endLine: lines.length };
  }
  const needle = section.trim().toLowerCase();
  const headingRe = /^(#{1,6})\s+(.*)$/;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = headingRe.exec(lines[i]);
    if (m && m[2].trim().toLowerCase().includes(needle)) {
      start = i;
      level = m[1].length;
      break;
    }
  }
  if (start < 0) {
    throw new TraceWikiError('SECTION_NOT_FOUND', `section not found: ${section}`);
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = headingRe.exec(lines[i]);
    if (m && m[1].length <= level) {
      end = i;
      break;
    }
  }
  return { text: lines.slice(start, end).join('\n').trim(), startLine: start + 1, endLine: end };
}

export function getPage(root: string, pageIdOrAlias: string, opts: { section?: string | null; maxChars?: number } & ProjectFilter = {}): any {
  recoverJournals(root);
  return withReadLock(root, () => getPageLocked(root, pageIdOrAlias, opts));
}

function getPageLocked(root: string, pageIdOrAlias: string, opts: { section?: string | null; maxChars?: number } & ProjectFilter): any {
  const all = listPages(root, ['knowledge', 'memory']);
  let page = all.find((p) => p.data.id === pageIdOrAlias) || null;
  if (!page) {
    const lower = pageIdOrAlias.toLowerCase();
    page = all.find((p) => (p.data.aliases || []).some((a: any) => String(a).toLowerCase() === lower)) || null;
  }
  if (!page) {
    page = all.find((p) => String(p.data.title || '').toLowerCase() === pageIdOrAlias.toLowerCase()) || null;
  }
  if (!page) throw new TraceWikiError('NOT_FOUND', `page not found: ${pageIdOrAlias}`);
  if (!isProjectAllowed(page.data.project ?? null, page.data.project_id ?? null, opts)) {
    throw new TraceWikiError('PROJECT_NOT_ALLOWED', `page project is not allowed: ${page.data.id}`);
  }
  const fmEnd = page.raw.split('\n').indexOf('---', 1);
  const fmLines = fmEnd >= 1 ? fmEnd : 0;
  const bodyLineOffset = fmLines + 2; // first body line number in file (1-based approximation)
  const extracted = extractSection(page.body, opts.section ?? null);
  const maxChars = Math.max(100, Math.min(100000, opts.maxChars ?? 12000));
  let excerpt = extracted.text;
  let truncated = false;
  if (excerpt.length > maxChars) {
    excerpt = excerpt.slice(0, maxChars - 24) + '\n...[TRUNCATED]...';
    truncated = true;
  }
  const state = evaluateFreshness(page);
  const startLine = bodyLineOffset + extracted.startLine - 1;
  const endLine = bodyLineOffset + extracted.endLine - 1;
  return {
    page_id: page.data.id,
    title: page.data.title,
    layer: page.data.layer,
    type: page.data.type,
    source_type: page.data.source_type,
    scope: page.data.scope,
    path: page.relPath,
    citation: extracted.startLine === 1 && extracted.endLine === page.body.split('\n').length
      ? `${page.relPath}#L1`
      : `${page.relPath}#L${startLine}-L${endLine}`,
    page_sha256: page.sha256,
    excerpt_sha256: sha256Hex(excerpt),
    excerpt,
    truncated,
    status: page.data.status,
    claim_type: page.data.claim_type,
    confidence: page.data.confidence,
    verified_at: page.data.verified_at,
    review_after: page.data.review_after,
    freshness: freshnessInfo(page, state),
    stale: state.stale || state.needsReview,
    disputed: state.disputed,
    warnings: state.warnings,
    sources: (page.data.sources || []).map((s: any) => s.ref),
    metadata: page.data,
  };
}
