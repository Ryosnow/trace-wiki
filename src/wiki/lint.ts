import fs from 'node:fs';
import path from 'node:path';
import { TraceWikiError } from '../util/errors.ts';
import { sha256Hex, randomId } from '../util/ids.ts';
import { nowIso } from '../util/time.ts';
import { loadConfig } from '../config/config.ts';
import { openState, closeState } from '../state/db.ts';
import { readAllPageFilesForLint, listPages, buildLayerIndexContent, readLog, appendLogOperation, formatLogLine, wikiPath } from './store.ts';
import { validatePageData, validatePagePath, pagePathForId, splitPageId, layerOfType } from './schema.ts';
import type { LoadedPage, PageData } from './schema.ts';
import { evaluateFreshness } from './lifecycle.ts';
import { commitFileSet, recoverJournals } from './transaction.ts';
import { stringifyFrontmatter } from './frontmatter.ts';

export interface LintFinding {
  severity: 'error' | 'warning' | 'info';
  code: string;
  path?: string;
  page_id?: string;
  message: string;
}

export function lintWiki(root: string, opts: { fix?: boolean; nowMs?: number } = {}): any {
  recoverJournals(root);
  const cfg = loadConfig(root);
  const nowMs = opts.nowMs ?? Date.now();
  const findings: LintFinding[] = [];
  const scanned = readAllPageFilesForLint(root);
  const pagesById = new Map<string, LoadedPage>();
  const aliasMap = new Map<string, string[]>();
  const filesByRel = new Map<string, LoadedPage>();

  for (const entry of scanned) {
    if (entry.error || !entry.page) {
      findings.push({ severity: 'error', code: 'PARSE_ERROR', path: entry.relPath, message: entry.error || 'parse failed' });
      continue;
    }
    const page = entry.page;
    filesByRel.set(entry.relPath, page);
    const errors = validatePageData(page.data, entry.relPath);
    for (const e of errors) findings.push({ severity: 'error', code: 'SCHEMA_INVALID', path: entry.relPath, page_id: page.data.id, message: e });
    if (validatePagePath(page.data, entry.relPath).length === 0 && page.data.id) {
      if (pagesById.has(page.data.id)) {
        findings.push({ severity: 'error', code: 'DUPLICATE_PAGE_ID', path: entry.relPath, page_id: page.data.id, message: `duplicate page id also at ${pagesById.get(page.data.id)!.relPath}` });
      } else {
        pagesById.set(page.data.id, page);
      }
    }
    for (const alias of page.data.aliases || []) {
      const key = String(alias).toLowerCase();
      const arr = aliasMap.get(key) || [];
      arr.push(page.data.id);
      aliasMap.set(key, arr);
    }
  }

  for (const [alias, ids] of aliasMap.entries()) {
    const uniq = [...new Set(ids)];
    if (uniq.length > 1) {
      findings.push({ severity: 'warning', code: 'DUPLICATE_ALIAS', message: `alias "${alias}" used by ${uniq.join(', ')}` });
    }
  }

  // Conflict symmetry and supersede graph.
  for (const page of pagesById.values()) {
    const d = page.data;
    for (const otherId of d.conflict_with || []) {
      const other = pagesById.get(otherId);
      if (!other) {
        findings.push({ severity: 'error', code: 'CONFLICT_TARGET_MISSING', path: page.relPath, page_id: d.id, message: `conflict_with target missing: ${otherId}` });
      } else if (!(other.data.conflict_with || []).includes(d.id)) {
        findings.push({ severity: 'warning', code: 'ASYMMETRIC_CONFLICT', path: page.relPath, page_id: d.id, message: `conflict with ${otherId} is not symmetric` });
      }
    }
    if (d.superseded_by) {
      if (d.superseded_by === d.id) {
        findings.push({ severity: 'error', code: 'SUPERSEDE_SELF', path: page.relPath, page_id: d.id, message: 'page supersedes itself' });
      } else if (!pagesById.has(d.superseded_by)) {
        findings.push({ severity: 'error', code: 'SUPERSEDE_TARGET_MISSING', path: page.relPath, page_id: d.id, message: `superseded_by target missing: ${d.superseded_by}` });
      } else if (pagesById.get(d.superseded_by)!.data.status === 'deprecated') {
        findings.push({ severity: 'warning', code: 'SUPERSEDE_TARGET_DEPRECATED', path: page.relPath, page_id: d.id, message: `superseded_by target is deprecated: ${d.superseded_by}` });
      }
    }
    const state = evaluateFreshness(page, nowMs);
    if (state.expired) {
      findings.push({ severity: 'warning', code: 'TTL_EXPIRED', path: page.relPath, page_id: d.id, message: `review_after ${d.review_after} has passed` });
    }
    if (d.status === 'active' && d.claim_type === 'hypothesis' && d.verified_at === null) {
      findings.push({ severity: 'info', code: 'HYPOTHESIS_UNVERIFIED', path: page.relPath, page_id: d.id, message: 'active hypothesis has no verification record' });
    }
    if (d.status === 'deprecated' && state.expired) {
      findings.push({ severity: 'info', code: 'DEPRECATED_EXPIRED', path: page.relPath, page_id: d.id, message: 'deprecated page expired; stays deprecated' });
    }
  }

  // Supersede cycle detection.
  for (const page of pagesById.values()) {
    const trail: string[] = [];
    let cur: string | null = page.data.superseded_by || null;
    const local = new Set<string>([page.data.id]);
    while (cur) {
      if (local.has(cur)) {
        findings.push({ severity: 'error', code: 'SUPERSEDE_CYCLE', page_id: page.data.id, message: `supersede cycle involving ${[...local, cur].join(' -> ')}` });
        break;
      }
      local.add(cur);
      trail.push(cur);
      const next = pagesById.get(cur);
      cur = next?.data.superseded_by || null;
    }
  }

  // Verify evidence refs against local trace events when available.
  if (cfg.freshness.review_on_missing_trace) {
    let dbEvents: Set<string> | null = null;
    try {
      const db = openState(root);
      try {
        const rows = db.prepare('SELECT event_id FROM events').all() as any[];
        dbEvents = new Set(rows.map((r) => r.event_id));
      } finally { closeState(db); }
    } catch { dbEvents = null; }
    for (const page of pagesById.values()) {
      for (const s of page.data.sources || []) {
        if (s.kind !== 'trace') continue;
        const m = /^trace:([A-Za-z0-9_]+)#(evt_[A-Za-z0-9]+)$/.exec(s.ref || '');
        if (m && dbEvents && dbEvents.size > 0 && !dbEvents.has(m[2])) {
          findings.push({ severity: 'warning', code: 'MISSING_TRACE_SOURCE', path: page.relPath, page_id: page.data.id, message: `trace event not found locally: ${s.ref}` });
        }
      }
    }
  }

  // Overrides integrity.
  const overridesDir = wikiPath(root, 'governance', 'overrides');
  if (fs.existsSync(overridesDir)) {
    for (const name of fs.readdirSync(overridesDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const ov = JSON.parse(fs.readFileSync(path.join(overridesDir, name), 'utf8'));
        if (!ov.page_id || !pagesById.has(ov.page_id)) {
          findings.push({ severity: 'warning', code: 'OVERRIDE_PAGE_MISSING', path: `wiki/governance/overrides/${name}`, message: `override references missing page ${ov.page_id}` });
        }
      } catch {
        findings.push({ severity: 'error', code: 'OVERRIDE_INVALID', path: `wiki/governance/overrides/${name}`, message: 'invalid override JSON' });
      }
    }
  }

  let fixed = 0;
  if (opts.fix) {
    const mutations: { page: LoadedPage; nextData: PageData; reason: string }[] = [];
    for (const page of pagesById.values()) {
      const d = page.data;
      const state = evaluateFreshness(page, nowMs);
      if (d.status === 'active' && state.expired) {
        const nextData: PageData = {
          ...d,
          status: 'needs_review',
          review_reasons: Array.from(new Set([...(d.review_reasons || []), 'ttl_expired'])),
          updated_at: nowIso(nowMs),
        };
        mutations.push({ page, nextData, reason: 'ttl_expired' });
      }
    }
    for (const mut of mutations) {
      const rel = mut.page.relPath;
      const layer = mut.nextData.layer;
      const now = nowIso(nowMs);
      const afterPage = stringifyFrontmatter(mut.nextData, mut.page.body);
      const overlay = new Map<string, PageData>([[rel, mut.nextData]]);
      const indexRel = `wiki/${layer}/index.md`;
      const indexAfter = buildLayerIndexContent(root, layer, overlay);
      const logBefore = readLog(root);
      const opId = 'op_lint_' + randomId('x', 6).replace('x_', '');
      const logLine = formatLogLine({
        timestamp: now, op: 'needs_review', operation: opId, proposal_revision: 1,
        layer, page: rel.replace(/^wiki\//, ''), reason: mut.reason, base: `sha256:${mut.page.sha256.slice(0, 8)}`, result: 'applied',
      });
      const logAfter = appendLogOperation(logBefore, logLine, opId);
      commitFileSet({
        root,
        operationId: opId,
        kind: 'lint-status',
        actor: 'system:lint',
        mode: cfg.policy.mode,
        targetPageId: mut.nextData.id,
        files: [
          { path: rel, after: afterPage, mode: 0o644 },
          { path: indexRel, after: indexAfter, mode: 0o644 },
          { path: 'wiki/log.md', after: logAfter, mode: 0o644 },
        ],
      });
      fixed++;
    }
  }

  const errors = findings.filter((f) => f.severity === 'error');
  return {
    ok: errors.length === 0,
    pages: pagesById.size,
    findings,
    error_count: errors.length,
    warning_count: findings.filter((f) => f.severity === 'warning').length,
    fixed,
  };
}

export function reindexWiki(root: string): any {
  recoverJournals(root);
  const cfg = loadConfig(root);
  const layers = ['knowledge', 'memory'];
  const files: { path: string; after: string; mode: number }[] = [];
  let changed = 0;
  for (const layer of layers) {
    const rel = `wiki/${layer}/index.md`;
    const abs = wikiPath(root, layer, 'index.md');
    const before = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
    const after = buildLayerIndexContent(root, layer);
    if (after !== before) {
      files.push({ path: rel, after, mode: 0o644 });
      changed++;
    }
  }
  if (files.length === 0) return { changed: 0, files: [] };
  const now = nowIso();
  const opId = 'op_reindex_' + randomId('x', 6).replace('x_', '');
  const logBefore = readLog(root);
  const logLine = formatLogLine({ timestamp: now, op: 'reindex', operation: opId, proposal_revision: 1, result: 'applied', reason: 'deterministic index rebuild' });
  const logAfter = appendLogOperation(logBefore, logLine, opId);
  files.push({ path: 'wiki/log.md', after: logAfter, mode: 0o644 });
  commitFileSet({ root, operationId: opId, kind: 'reindex', actor: 'system:reindex', mode: cfg.policy.mode, files });
  return { changed, operation_id: opId, files: files.map((f) => f.path) };
}
