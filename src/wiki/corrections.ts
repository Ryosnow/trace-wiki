import { TraceWikiError } from '../util/errors.ts';
import { sha256Hex, newOperationId, newOverrideId } from '../util/ids.ts';
import { nowIso, parseDurationMs } from '../util/time.ts';
import { loadConfig } from '../config/config.ts';
import { baseFileFor, commitFileSet, recoverJournals } from './transaction.ts';
import type { BaseFile } from './transaction.ts';
import { readPageFile, buildLayerIndexContent, readLog, appendLogOperation, formatLogLine } from './store.ts';
import { stringifyFrontmatter } from './frontmatter.ts';
import type { PageData } from './schema.ts';
import { evaluateFreshness } from './lifecycle.ts';
import { openState, closeState } from '../state/db.ts';

function baseFromLoadedPage(page: { relPath: string; sha256: string }): BaseFile {
  return { path: page.relPath, existed: true, sha256: page.sha256, mode: null };
}

function commitPageMutation(root: string, page: { relPath: string; data: PageData; body: string; sha256: string }, nextData: PageData, opts: { kind: string; op: string; logFields: Record<string, any>; actor?: string; extraFiles?: { path: string; after: string; mode?: number }[] }): any {
  const cfg = loadConfig(root);
  const now = nowIso();
  const rel = page.relPath;
  const afterPage = stringifyFrontmatter(nextData, page.body);
  const indexRel = `wiki/${nextData.layer}/index.md`;
  const indexBase = baseFileFor(root, indexRel);
  const logBase = baseFileFor(root, 'wiki/log.md');
  const overlay = new Map<string, PageData>([[rel, nextData]]);
  const indexAfter = buildLayerIndexContent(root, nextData.layer, overlay);
  const logBefore = readLog(root);
  const opId = opts.op || newOperationId();
  const logLine = formatLogLine({
    timestamp: now,
    op: opts.kind,
    operation: opId,
    proposal_revision: 1,
    layer: nextData.layer,
    page: rel.replace(/^wiki\//, ''),
    result: 'applied',
    ...opts.logFields,
  });
  const logAfter = appendLogOperation(logBefore, logLine, opId);
  const extraFiles = opts.extraFiles || [];
  const expectedBaseFiles: BaseFile[] = [
    baseFromLoadedPage(page),
    indexBase,
    logBase,
    ...extraFiles.map((f) => baseFileFor(root, f.path)),
  ];
  const files = [
    { path: rel, after: afterPage, mode: 0o644 },
    { path: indexRel, after: indexAfter, mode: 0o644 },
    { path: 'wiki/log.md', after: logAfter, mode: 0o644 },
    ...extraFiles,
  ];
  const res = commitFileSet({
    root,
    operationId: opId,
    kind: opts.kind,
    actor: opts.actor || 'user:local',
    mode: cfg.policy.mode,
    targetPageId: nextData.id,
    files,
    expectedBaseFiles,
  });
  return { operation_id: opId, ...res };
}

export function deferReview(root: string, pageId: string, until: string, reason: string, nowMs = Date.now()): any {
  recoverJournals(root);
  const page = readPageFile(root, `wiki/${guessLayer(pageId)}/${guessDir(pageId)}/${pageId.slice(pageId.indexOf(':') + 1)}.md`);
  const data = page.data;
  if (data.status === 'deprecated') throw new TraceWikiError('INVALID_STATE', 'deprecated page cannot be deferred');
  const reasons = Array.isArray(data.review_reasons) ? data.review_reasons : [];
  const nonDeferrable = reasons.filter((r: string) => r !== 'ttl_expired');
  if (nonDeferrable.length > 0) {
    throw new TraceWikiError('CANNOT_DEFER', `review reasons cannot be deferred: ${nonDeferrable.join(', ')}`);
  }
  if (!reasons.includes('ttl_expired')) {
    throw new TraceWikiError('CANNOT_DEFER', 'page has no ttl_expired review reason to defer');
  }
  const freshness = evaluateFreshness(page, nowMs);
  if (!freshness.expired) {
    throw new TraceWikiError('CANNOT_DEFER', 'page TTL is not currently expired');
  }
  let untilMs: number;
  if (/^\d+\s*[smhdw]$/.test(until.trim())) {
    untilMs = nowMs + parseDurationMs(until.trim());
  } else {
    untilMs = Date.parse(until);
    if (!Number.isFinite(untilMs)) throw new TraceWikiError('USAGE', `invalid --until time: ${until}`);
  }
  if (untilMs <= nowMs) throw new TraceWikiError('USAGE', '--until must be in the future');
  const maxMs = 90 * 86400_000;
  if (untilMs > nowMs + maxMs) throw new TraceWikiError('USAGE', 'deferral may not exceed 90 days');
  const nextReviewAfter = new Date(untilMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const remainingReasons = (data.review_reasons || []).filter((r: string) => r !== 'ttl_expired');
  const next: PageData = {
    ...data,
    review_after: nextReviewAfter,
    review_reasons: remainingReasons,
    last_deferral: { at: nowIso(nowMs), until: nextReviewAfter, reason: reason || '', actor: 'user:local' },
    updated_at: nowIso(nowMs),
  };
  if (next.status === 'needs_review' && remainingReasons.length === 0) next.status = 'active';
  return commitPageMutation(root, page, next, { kind: 'defer', logFields: { reason: reason || 'deferral', until: next.review_after } });
}

function guessLayer(pageId: string): string {
  const type = pageId.split(':')[0];
  return ['concept', 'guide', 'entity', 'synthesis'].includes(type) ? 'knowledge' : 'memory';
}

function guessDir(pageId: string): string {
  const type = pageId.split(':')[0];
  const map: Record<string, string> = {
    concept: 'concepts', guide: 'guides', entity: 'entities', synthesis: 'syntheses',
    decision: 'decisions', pitfall: 'pitfalls', playbook: 'playbooks', 'session-handoff': 'session-handoffs',
  };
  return map[type] || '';
}

export function findPageForAction(root: string, pageId: string): { relPath: string; absPath: string; data: PageData; body: string; raw: string; sha256: string } {
  const rel = `wiki/${guessLayer(pageId)}/${guessDir(pageId)}/${pageId.slice(pageId.indexOf(':') + 1)}.md`;
  return readPageFile(root, rel);
}

export function retractPage(root: string, pageId: string, reason: string, nowMs = Date.now()): any {
  recoverJournals(root);
  const page = findPageForAction(root, pageId);
  if (page.data.status === 'deprecated') throw new TraceWikiError('INVALID_STATE', `page is already deprecated: ${pageId}`);
  const next: PageData = {
    ...page.data,
    status: 'deprecated',
    deprecation_reason: reason || 'retracted',
    updated_at: nowIso(nowMs),
  };
  return commitPageMutation(root, page, next, { kind: 'retract', logFields: { reason: reason || 'retracted' } });
}

export function supersedePage(root: string, pageId: string, byId: string, reason: string, nowMs = Date.now()): any {
  recoverJournals(root);
  const page = findPageForAction(root, pageId);
  if (page.data.status === 'deprecated') throw new TraceWikiError('INVALID_STATE', `page is already deprecated: ${pageId}`);
  if (pageId === byId) throw new TraceWikiError('SUPERSEDE_SELF', 'cannot supersede page with itself');
  const target = findPageForAction(root, byId);
  if (target.data.status === 'deprecated') throw new TraceWikiError('SUPERSEDE_TARGET_DEPRECATED', `target page is deprecated: ${byId}`);
  // Cycle check.
  let cur: string | null = byId;
  const seen = new Set<string>();
  while (cur) {
    if (cur === pageId) throw new TraceWikiError('SUPERSEDE_CYCLE', 'supersede would create a cycle');
    if (seen.has(cur)) break;
    seen.add(cur);
    try {
      const p = findPageForAction(root, cur);
      cur = p.data.superseded_by || null;
    } catch {
      break;
    }
  }
  const next: PageData = {
    ...page.data,
    status: 'deprecated',
    superseded_by: byId,
    deprecation_reason: reason || `superseded by ${byId}`,
    updated_at: nowIso(nowMs),
  };
  return commitPageMutation(root, page, next, { kind: 'supersede', logFields: { reason: reason || 'superseded', superseded_by: byId } });
}

export function resolveConflict(root: string, pageId: string, otherId: string, note: string, nowMs = Date.now()): any {
  recoverJournals(root);
  const a = findPageForAction(root, pageId);
  const b = findPageForAction(root, otherId);
  if (!(a.data.conflict_with || []).includes(otherId) || !(b.data.conflict_with || []).includes(pageId)) {
    throw new TraceWikiError('INVALID_STATE', 'pages are not in a symmetric conflict');
  }
  const now = nowIso(nowMs);
  const nextA: PageData = {
    ...a.data,
    conflict_with: (a.data.conflict_with || []).filter((x: string) => x !== otherId),
    review_reasons: (a.data.review_reasons || []).filter((r: string) => r !== 'contradiction'),
    updated_at: now,
  };
  const nextB: PageData = {
    ...b.data,
    conflict_with: (b.data.conflict_with || []).filter((x: string) => x !== pageId),
    review_reasons: (b.data.review_reasons || []).filter((r: string) => r !== 'contradiction'),
    updated_at: now,
  };
  const evalA = evaluateFreshness({ data: nextA }, nowMs);
  const evalB = evaluateFreshness({ data: nextB }, nowMs);
  if (nextA.status === 'needs_review' && !evalA.stale && nextA.review_reasons.length === 0) nextA.status = 'active';
  if (nextB.status === 'needs_review' && !evalB.stale && nextB.review_reasons.length === 0) nextB.status = 'active';
  const cfg = loadConfig(root);
  const opId = newOperationId();
  const logBase = baseFileFor(root, 'wiki/log.md');
  const logBefore = readLog(root);
  const logLine = formatLogLine({ timestamp: now, op: 'resolve_conflict', operation: opId, proposal_revision: 1, page: a.relPath.replace(/^wiki\//, ''), conflict_with: otherId, reason: note || 'resolved', result: 'applied' });
  const logAfter = appendLogOperation(logBefore, logLine, opId);
  const files = [
    { path: a.relPath, after: stringifyFrontmatter(nextA, a.body), mode: 0o644 },
    { path: b.relPath, after: stringifyFrontmatter(nextB, b.body), mode: 0o644 },
    { path: 'wiki/log.md', after: logAfter, mode: 0o644 },
  ];
  const layers = new Set([nextA.layer, nextB.layer]);
  const overlay = new Map<string, PageData>([[a.relPath, nextA], [b.relPath, nextB]]);
  const expectedBaseFiles: BaseFile[] = [
    baseFromLoadedPage(a),
    baseFromLoadedPage(b),
    logBase,
  ];
  for (const layer of layers) {
    const indexRel = `wiki/${layer}/index.md`;
    expectedBaseFiles.push(baseFileFor(root, indexRel));
    files.push({ path: indexRel, after: buildLayerIndexContent(root, layer, overlay), mode: 0o644 });
  }
  const res = commitFileSet({ root, operationId: opId, kind: 'resolve_conflict', actor: 'user:local', mode: cfg.policy.mode, targetPageId: pageId, files, expectedBaseFiles });
  return { operation_id: opId, ...res };
}

export function setOverride(root: string, pageId: string, reason: string, scope = 'page', actor = 'user:local', approvalId: string | null = null, nowMs = Date.now()): any {
  recoverJournals(root);
  const page = findPageForAction(root, pageId);
  const overrideId = newOverrideId();
  const now = nowIso(nowMs);
  const record = {
    override_id: overrideId,
    page_id: pageId,
    base_page_hash: page.sha256,
    scope: ['page', 'claim', 'body', 'status'].includes(scope) ? scope : 'page',
    reason: reason || '',
    actor,
    approval_id: approvalId,
    created_at: now,
    active: true,
    superseded_by: null,
  };
  const rel = `wiki/governance/overrides/${overrideId}.json`;
  const cfg = loadConfig(root);
  const opId = newOperationId();
  const logBase = baseFileFor(root, 'wiki/log.md');
  const overrideBase = baseFileFor(root, rel);
  const logBefore = readLog(root);
  const logLine = formatLogLine({ timestamp: now, op: 'override', operation: opId, proposal_revision: 1, page: page.relPath.replace(/^wiki\//, ''), override: overrideId, reason: reason || '', result: 'applied' });
  const logAfter = appendLogOperation(logBefore, logLine, opId);
  const res = commitFileSet({
    root,
    operationId: opId,
    kind: 'override',
    actor,
    mode: cfg.policy.mode,
    targetPageId: pageId,
    files: [
      { path: rel, after: JSON.stringify(record, null, 2) + '\n', mode: 0o644 },
      { path: 'wiki/log.md', after: logAfter, mode: 0o644 },
    ],
    expectedBaseFiles: [
      baseFromLoadedPage(page),
      logBase,
      overrideBase,
    ],
  });
  // SQLite override projection is rebuildable.
  const db = openState(root);
  try {
    db.prepare(`INSERT INTO overrides(override_id, page_id, active, override_json, updated_at) VALUES(?, ?, 1, ?, ?)
      ON CONFLICT(override_id) DO UPDATE SET page_id = excluded.page_id, active = 1, override_json = excluded.override_json, updated_at = excluded.updated_at`)
      .run(overrideId, pageId, JSON.stringify(record), now);
  } finally { closeState(db); }
  return { override_id: overrideId, ...res };
}
