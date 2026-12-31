import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { TraceWikiError } from '../util/errors.ts';
import { sha256Hex } from '../util/ids.ts';
import { nowIso } from '../util/time.ts';
import { ensureDirSafe } from '../util/paths.ts';
import { readTextIfExists, writeJsonAtomic, writeFileAtomic, removeFileIfExists, removeDirIfExists, listFilesRecursive } from '../util/fs.ts';
import { loadConfig } from '../config/config.ts';
import { openState, closeState } from '../state/db.ts';
import { loadManifests, tracesDir, blobsDir, readEventsFile, allBlobRefs } from '../trace/store.ts';
import { findSensitiveMatches } from '../capture/redactor.ts';
import { listPages, buildLayerIndexContent, readLog, appendLogOperation, formatLogLine, wikiPath } from '../wiki/store.ts';
import { parseFrontmatter, stringifyFrontmatter } from '../wiki/frontmatter.ts';
import { evaluateFreshness } from '../wiki/lifecycle.ts';
import { commitFileSet, recoverJournals } from '../wiki/transaction.ts';
import type { PageData } from '../wiki/schema.ts';

function collectTraceTokensAndSecrets(root: string, traceId: string, manifests: any[], cfg: any): { eventIds: string[]; blobRefs: string[]; secrets: string[]; targetFiles: string[] } {
  const eventIds: string[] = [];
  const blobRefs = new Set<string>();
  const secrets = new Set<string>();
  const targetFiles: string[] = [];
  const deny = cfg.privacy.denylist_patterns || [];
  for (const m of manifests) {
    if (m.events_path) {
      const abs = path.join(tracesDir(root), m.events_path);
      if (fs.existsSync(abs)) {
        targetFiles.push(abs);
        const text = fs.readFileSync(abs, 'utf8');
        for (const match of findSensitiveMatches(text, deny)) if (match.value.length >= 4) secrets.add(match.value);
        for (const ev of readEventsFile(root, m.events_path)) {
          if (ev.event_id) eventIds.push(ev.event_id);
        }
      }
    }
    if (m.raw_path) {
      const abs = path.join(tracesDir(root), m.raw_path);
      if (fs.existsSync(abs)) {
        targetFiles.push(abs);
        const text = fs.readFileSync(abs, 'utf8');
        for (const match of findSensitiveMatches(text, deny)) if (match.value.length >= 4) secrets.add(match.value);
      }
    }
    if (m._manifest_file) targetFiles.push(m._manifest_file);
    for (const b of m.blobs || []) blobRefs.add(b);
  }
  // Include event ids from SQLite as a fallback if event files were already partially removed.
  try {
    const db = openState(root);
    try {
      const rows = db.prepare('SELECT event_id, event_json FROM events WHERE trace_id = ?').all(traceId) as any[];
      for (const r of rows) {
        eventIds.push(r.event_id);
        for (const match of findSensitiveMatches(String(r.event_json || ''), deny)) if (match.value.length >= 4) secrets.add(match.value);
      }
    } finally { closeState(db); }
  } catch { /* ignore */ }
  return { eventIds: [...new Set(eventIds)], blobRefs: [...blobRefs], secrets: [...secrets], targetFiles: [...new Set(targetFiles)] };
}

function scrubLine(line: string, tokens: string[], secrets: string[]): string {
  for (const s of secrets) {
    if (s && line.includes(s)) line = line.split(s).join('[REDACTED:ERASED_SECRET]');
  }
  for (const t of tokens) {
    if (t && line.includes(t)) return '[SOURCE_ERASED]';
  }
  for (const s of secrets) {
    if (s && line.includes('[REDACTED:ERASED_SECRET]')) return '[SOURCE_ERASED]';
  }
  return line;
}

function markAffectedPages(root: string, traceIds: string[], allEventIds: string[], secrets: string[], now: string): { relPath: string; nextData: PageData; body: string }[] {
  const pages = listPages(root);
  const out: { relPath: string; nextData: PageData; body: string }[] = [];
  const tokens = [...traceIds, ...allEventIds];
  for (const page of pages) {
    const raw = page.raw;
    let affected = false;
    for (const tid of traceIds) if (raw.includes(tid)) affected = true;
    for (const eid of allEventIds) if (raw.includes(eid)) affected = true;
    for (const secret of secrets) if (secret && raw.includes(secret)) affected = true;
    if (!affected) continue;
    const lines = raw.split('\n');
    let fmEnd = -1;
    if (lines[0] === '---') {
      for (let i = 1; i < lines.length; i++) {
        if (lines[i] === '---') { fmEnd = i; break; }
      }
    }
    const outLines: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      if (fmEnd >= 0 && i <= fmEnd) {
        // Preserve YAML structure: only replace token substrings inline in frontmatter.
        for (const s of secrets) if (s && line.includes(s)) line = line.split(s).join('[REDACTED:ERASED_SECRET]');
        for (const t of tokens) if (t && line.includes(t)) line = line.split(t).join('[SOURCE_ERASED]');
        outLines.push(line);
      } else {
        let hit = false;
        for (const s of secrets) if (s && line.includes(s)) hit = true;
        for (const t of tokens) if (t && line.includes(t)) hit = true;
        outLines.push(hit ? '[SOURCE_ERASED]' : line);
      }
    }
    const scrubbed = outLines.join('\n');
    let parsed;
    try {
      parsed = parseFrontmatter(scrubbed);
    } catch {
      parsed = { data: { ...page.data }, body: page.body };
    }
    const data = parsed.data as PageData;
    if (data.status !== 'deprecated') data.status = 'needs_review';
    data.review_reasons = Array.from(new Set([...(data.review_reasons || []), 'source_erased']));
    data.updated_at = now;
    if (secrets.length > 0) data.semantic_updated_at = now;
    out.push({ relPath: page.relPath, nextData: data, body: parsed.body });
  }
  return out;
}

function removeEmptyDirs(startDir: string, stopDir: string): void {
  let cur = path.resolve(startDir);
  const stop = path.resolve(stopDir);
  while (cur.startsWith(stop) && cur !== stop) {
    try {
      if (fs.readdirSync(cur).length === 0) fs.rmdirSync(cur);
      else break;
    } catch { break; }
    cur = path.dirname(cur);
  }
}

function gitLogTokens(root: string, tokens: string[]): string[] {
  try {
    execFileSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], { stdio: ['ignore', 'ignore', 'ignore'] });
  } catch {
    return [];
  }
  const commits = new Set<string>();
  for (const token of tokens) {
    if (!token || token.length < 4) continue;
    try {
      const res = spawnSync('git', ['-C', root, 'log', '--all', '--format=%H', '-S', token, '--', '.'], { encoding: 'utf8', timeout: 15000 });
      if (res.status === 0) {
        for (const line of (res.stdout || '').split('\n')) if (line.trim()) commits.add(line.trim());
      }
    } catch { /* ignore */ }
  }
  return [...commits].sort();
}

function rewriteHistory(root: string, tokens: string[]): { ok: boolean; error?: string } {
  if (tokens.length === 0) return { ok: true };
  const scriptPath = path.join(os.tmpdir(), `tracewiki-filter-${process.pid}-${Date.now()}.cjs`);
  const payload = JSON.stringify(tokens.filter((t) => t && t.length >= 4));
  const script = `
const fs = require('node:fs');
const path = require('node:path');
const tokens = ${payload};
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (ent.isFile()) {
      try {
        const buf = fs.readFileSync(p);
        if (buf.includes(0)) continue;
        let text = buf.toString('utf8');
        let changed = false;
        for (const t of tokens) {
          if (t && text.includes(t)) { text = text.split(t).join('[REDACTED:ERASED_SECRET]'); changed = true; }
        }
        if (changed) fs.writeFileSync(p, text);
      } catch {}
    }
  }
}
walk(process.cwd());
`;
  writeFileAtomic(scriptPath, script, 0o600);
  try {
    const env = {
      ...process.env,
      FILTER_BRANCH_SQUELCH_WARNING: '1',
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'TraceWiki',
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'tracewiki@localhost',
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'TraceWiki',
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'tracewiki@localhost',
    };
    const res = spawnSync('git', ['-C', root, 'filter-branch', '--force', '--tree-filter', `node ${JSON.stringify(scriptPath)}`, '--', '--all'], {
      encoding: 'utf8',
      env,
      timeout: 120000,
    });
    if (res.status !== 0) return { ok: false, error: (res.stderr || res.stdout || '').slice(0, 500) || `filter-branch failed: ${res.status}` };
    try { execFileSync('git', ['-C', root, 'for-each-ref', '--format=%(refname)', 'refs/original'], { encoding: 'utf8' }); } catch { /* ignore */ }
    try {
      const refs = execFileSync('git', ['-C', root, 'for-each-ref', '--format=%(refname)', 'refs/original'], { encoding: 'utf8' }).split('\n').filter(Boolean);
      for (const ref of refs) execFileSync('git', ['-C', root, 'update-ref', '-d', ref], { stdio: 'ignore' });
    } catch { /* ignore */ }
    try { execFileSync('git', ['-C', root, 'reflog', 'expire', '--expire=now', '--all'], { stdio: 'ignore' }); } catch { /* ignore */ }
    try { execFileSync('git', ['-C', root, 'gc', '--prune=now'], { stdio: 'ignore' }); } catch { /* ignore */ }
    return { ok: true };
  } finally {
    removeFileIfExists(scriptPath);
  }
}

export interface EraseOptions {
  privacy: boolean;
  rewriteHistory?: boolean;
  reason?: string;
  nowMs?: number;
}

export function eraseTraceEvidence(root: string, traceId: string, opts: EraseOptions): any {
  if (!/^[A-Za-z0-9_-]+$/.test(traceId)) throw new TraceWikiError('USAGE', `invalid trace id: ${traceId}`);
  recoverJournals(root);
  const cfg = loadConfig(root);
  const nowMs = opts.nowMs ?? Date.now();
  const now = nowIso(nowMs);
  const manifests = loadManifests(root).filter((m) => m.trace_id === traceId);
  const db = openState(root);
  let dbEventCount = 0;
  let dbSourceCount = 0;
  try {
    dbEventCount = Number((db.prepare('SELECT COUNT(*) AS n FROM events WHERE trace_id = ?').get(traceId) as any)?.n ?? 0);
    dbSourceCount = Number((db.prepare('SELECT COUNT(*) AS n FROM sources WHERE trace_id = ?').get(traceId) as any)?.n ?? 0);
  } finally { closeState(db); }
  const tombstonePath = path.join(root, '.tracewiki', 'tombstones', `${traceId}.json`);
  if (manifests.length === 0 && dbEventCount === 0 && dbSourceCount === 0) {
    const existingTomb = readTextIfExists(tombstonePath);
    if (existingTomb) return { ...JSON.parse(existingTomb), already_erased: true };
    throw new TraceWikiError('NOT_FOUND', `trace not found: ${traceId}`);
  }
  const { eventIds, blobRefs, secrets, targetFiles } = collectTraceTokensAndSecrets(root, traceId, manifests, cfg);
  // Shared blob handling: privacy erase deletes even shared blobs and flags other trace evidence.
  const otherManifests = loadManifests(root).filter((m) => m.trace_id !== traceId);
  const otherBlobRefs = new Set<string>();
  const blobToOtherTraces = new Map<string, Set<string>>();
  for (const m of otherManifests) {
    for (const b of m.blobs || []) {
      otherBlobRefs.add(b);
      if (!blobToOtherTraces.has(b)) blobToOtherTraces.set(b, new Set());
      blobToOtherTraces.get(b)!.add(m.trace_id);
    }
  }
  const sharedAffectedTraces = new Set<string>();
  const blobsToDelete: string[] = [];
  const blobsRetained: string[] = [];
  for (const b of blobRefs) {
    const shared = otherBlobRefs.has(b);
    if (opts.privacy) {
      blobsToDelete.push(b);
      if (shared) for (const t of blobToOtherTraces.get(b) || []) sharedAffectedTraces.add(t);
    } else {
      if (shared) blobsRetained.push(b);
      else blobsToDelete.push(b);
    }
  }
  const affectedTraceIds = [traceId, ...sharedAffectedTraces];
  let allEventIds = eventIds.slice();
  for (const t of sharedAffectedTraces) {
    for (const m of otherManifests.filter((x) => x.trace_id === t)) {
      if (m.events_path) for (const ev of readEventsFile(root, m.events_path)) if (ev.event_id) allEventIds.push(ev.event_id);
    }
  }
  allEventIds = [...new Set(allEventIds)];
  // Also collect page-side sensitive values if privacy erase.
  const pagesToMark = markAffectedPages(root, affectedTraceIds, allEventIds, opts.privacy ? secrets : [], now);
  // Commit wiki page state changes through the journal.
  let operationId: string | null = null;
  if (pagesToMark.length > 0 || opts.privacy) {
    operationId = `op_${opts.privacy ? 'privacy_erase' : 'trace_erase'}_${sha256Hex(traceId + now).slice(0, 10)}`;
    const overlay = new Map<string, PageData>();
    const files: { path: string; after: string; mode: number }[] = [];
    const layers = new Set<string>();
    for (const p of pagesToMark) {
      overlay.set(p.relPath, p.nextData);
      layers.add(p.nextData.layer);
      files.push({ path: p.relPath, after: stringifyFrontmatter(p.nextData, p.body), mode: 0o644 });
    }
    const logBefore = readLog(root);
    const logLine = formatLogLine({
      timestamp: now,
      op: opts.privacy ? 'privacy_erase' : 'trace_erase',
      operation: operationId,
      proposal_revision: 1,
      trace_hash: sha256Hex(traceId).slice(0, 12),
      pages_marked: pagesToMark.length,
      reason: opts.reason || (opts.privacy ? 'privacy erase' : 'trace erase'),
      result: 'applied',
    });
    const logAfter = appendLogOperation(logBefore, logLine, operationId);
    for (const layer of layers) {
      files.push({ path: `wiki/${layer}/index.md`, after: buildLayerIndexContent(root, layer, overlay), mode: 0o644 });
    }
    files.push({ path: 'wiki/log.md', after: logAfter, mode: 0o644 });
    commitFileSet({
      root,
      operationId,
      kind: opts.privacy ? 'privacy_erase' : 'trace_erase',
      actor: 'system:privacy',
      mode: cfg.policy.mode,
      files,
    });
  }
  // Delete trace artifacts.
  const deleted = { raw: 0, events: 0, manifests: 0, blobs: 0, jobs: 0, proposals: 0, reports: 0, journals: 0, tombstones: 0 };
  for (const m of manifests) {
    if (m.raw_path) {
      const p = path.join(tracesDir(root), m.raw_path);
      if (fs.existsSync(p)) { fs.unlinkSync(p); deleted.raw++; removeEmptyDirs(path.dirname(p), tracesDir(root)); }
    }
    if (m.events_path) {
      const p = path.join(tracesDir(root), m.events_path);
      if (fs.existsSync(p)) { fs.unlinkSync(p); deleted.events++; removeEmptyDirs(path.dirname(p), tracesDir(root)); }
    }
    if (m._manifest_file && fs.existsSync(m._manifest_file)) {
      fs.unlinkSync(m._manifest_file); deleted.manifests++; removeEmptyDirs(path.dirname(m._manifest_file), tracesDir(root));
    }
  }
  for (const ref of blobsToDelete) {
    const hash = ref.split('/').pop();
    if (!hash) continue;
    const p = path.join(blobsDir(root), hash.slice(0, 2), hash);
    if (fs.existsSync(p)) { fs.unlinkSync(p); deleted.blobs++; }
  }
  // Delete candidate/job/report/proposal artifacts that reference the trace.
  const db2 = openState(root);
  try {
    const candidateRows = db2.prepare('SELECT candidate_id, revision, candidate_json FROM candidates').all() as any[];
    const candidateIds = new Set<string>();
    for (const row of candidateRows) {
      if (String(row.candidate_json || '').includes(traceId)) {
        candidateIds.add(row.candidate_id);
      }
    }
    for (const cid of candidateIds) {
      const jobDir = path.join(root, '.tracewiki', 'jobs', cid);
      if (fs.existsSync(jobDir)) { removeDirIfExists(jobDir); deleted.jobs++; }
      db2.prepare('DELETE FROM candidates WHERE candidate_id = ?').run(cid);
    }
    const reportsDir = path.join(root, '.tracewiki', 'reports');
    if (fs.existsSync(reportsDir)) {
      for (const name of fs.readdirSync(reportsDir)) {
        const f = path.join(reportsDir, name);
        const text = readTextIfExists(f) || '';
        if (text.includes(traceId) || [...candidateIds].some((c) => name.includes(c))) {
          try { fs.unlinkSync(f); deleted.reports++; } catch { /* ignore */ }
        }
      }
    }
    // Proposals referencing the trace.
    const proposalsDir = path.join(root, '.tracewiki', 'proposals');
    if (fs.existsSync(proposalsDir)) {
      for (const name of fs.readdirSync(proposalsDir)) {
        if (!name.endsWith('.json')) continue;
        const f = path.join(proposalsDir, name);
        const text = readTextIfExists(f) || '';
        const matches = text.includes(traceId) || [...secrets].some((s) => s && text.includes(s));
        if (!matches) continue;
        let prop: any = null;
        try { prop = JSON.parse(text); } catch { /* ignore */ }
        const isPending = prop?.status === 'pending';
        const shouldDelete = opts.privacy || isPending;
        if (!shouldDelete) continue;
        try { fs.unlinkSync(f); deleted.proposals++; } catch { /* ignore */ }
        if (prop?.proposal_id) {
          db2.prepare('DELETE FROM proposals WHERE proposal_id = ?').run(prop.proposal_id);
          db2.prepare('DELETE FROM operations WHERE operation_id = ?').run(prop.operation_id);
        }
      }
    }
    // Privacy erase: clear matching journals (before/after content) and derived docs/manual/quarantine files.
    if (opts.privacy) {
      const journalBase = path.join(root, '.tracewiki', 'state', 'journal');
      if (fs.existsSync(journalBase)) {
        const files = listFilesRecursive(journalBase);
        const junkDirs = new Set<string>();
        for (const f of files) {
          const text = readTextIfExists(f) || '';
          if (text.includes(traceId) || [...secrets].some((s) => s && text.includes(s))) {
            // journal/<op>/<rev>/...
            const rel = path.relative(journalBase, f).split(path.sep);
            if (rel.length >= 2) junkDirs.add(path.join(journalBase, rel[0], rel[1]));
          }
        }
        for (const d of junkDirs) { if (fs.existsSync(d)) { removeDirIfExists(d); deleted.journals++; } }
      }
      for (const dirRel of ['.tracewiki/documents', '.tracewiki/manual', '.tracewiki/quarantine']) {
        const dir = path.join(root, dirRel);
        if (!fs.existsSync(dir)) continue;
        for (const f of listFilesRecursive(dir)) {
          const text = readTextIfExists(f) || '';
          if (text.includes(traceId) || [...secrets].some((s) => s && text.includes(s))) {
            try { fs.unlinkSync(f); deleted.tombstones++; } catch { /* ignore */ }
          }
        }
      }
    }
    // SQLite cleanup.
    db2.exec('BEGIN IMMEDIATE');
    try {
      db2.prepare('DELETE FROM events WHERE trace_id = ?').run(traceId);
      db2.prepare('DELETE FROM sources WHERE trace_id = ?').run(traceId);
      for (const row of db2.prepare('SELECT candidate_id, revision, candidate_json FROM candidates').all() as any[]) {
        if (String(row.candidate_json || '').includes(traceId)) {
          db2.prepare('DELETE FROM candidates WHERE candidate_id = ? AND revision = ?').run(row.candidate_id, row.revision);
        }
      }
      db2.exec('COMMIT');
    } catch (err) {
      db2.exec('ROLLBACK');
      throw err;
    }
  } finally { closeState(db2); }
  // History residual check for privacy erase.
  let historyCommits: string[] = [];
  let historyCheckTokens: string[] = [];
  if (opts.privacy) {
    historyCheckTokens = [traceId, ...secrets];
    historyCommits = gitLogTokens(root, historyCheckTokens);
    if (historyCommits.length > 0 && opts.rewriteHistory) {
      rewriteHistory(root, historyCheckTokens);
      historyCommits = gitLogTokens(root, historyCheckTokens);
    }
  }
  const tombstone = {
    kind: opts.privacy ? 'privacy_erase' : 'trace_erase',
    trace_hash: sha256Hex(traceId).slice(0, 12),
    erased_at: now,
    reason: opts.reason || null,
    deleted,
    blobs_deleted: blobsToDelete.length,
    blobs_retained_shared: blobsRetained.length,
    shared_affected_traces: [...sharedAffectedTraces],
    pages_marked: pagesToMark.map((p) => p.nextData.id),
    operation_id: operationId,
    history_residual_commits: historyCommits,
    history_rewritten: opts.privacy && !!opts.rewriteHistory && historyCommits.length === 0 && historyCheckTokens.length > 0,
  };
  ensureDirSafe(path.dirname(tombstonePath), 0o700);
  writeJsonAtomic(tombstonePath, tombstone, 0o600);
  const historyResidual = historyCommits.length > 0;
  return {
    trace_id: traceId,
    mode: opts.privacy ? 'privacy_erase' : 'trace_erase',
    ok: !historyResidual,
    history_residual: historyResidual,
    history_residual_commits: historyCommits,
    history_rewritten: tombstone.history_rewritten,
    deleted,
    blobs_deleted: blobsToDelete.length,
    blobs_retained_shared: blobsRetained.length,
    shared_affected_traces: [...sharedAffectedTraces],
    pages_marked: pagesToMark.map((p) => p.nextData.id),
    operation_id: operationId,
  };
}
