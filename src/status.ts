import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { loadConfig } from './config/config.ts';
import { openState, closeState, metaGet } from './state/db.ts';
import { listPages } from './wiki/store.ts';
import { evaluateFreshness } from './wiki/lifecycle.ts';
import { listProposals } from './wiki/proposal.ts';
import { captureStatus } from './capture/capture.ts';
import { budgetStatus } from './distill/budget.ts';
import { getControl, daemonStatus } from './scheduler/control.ts';
import { modelForProvider } from './distill/provider.ts';
import { listFilesRecursive, readJsonIfExists } from './util/fs.ts';

function gitRevision(root: string): string {
  try {
    const out = execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out) return `git:${out}`;
  } catch { /* ignore */ }
  return 'git:uncommitted';
}

export function getStatus(root: string, nowMs = Date.now()): any {
  const cfg = loadConfig(root);
  const control = getControl(root);
  const daemon = daemonStatus(root, cfg.schedule.interval);
  const cap = captureStatus(root);
  const pages = listPages(root);
  const pagesCount = { knowledge: 0, memory: 0 };
  const stalePages = { knowledge: 0, memory: 0 };
  let disputed = 0;
  for (const p of pages) {
    pagesCount[p.data.layer as 'knowledge' | 'memory'] = (pagesCount[p.data.layer as 'knowledge' | 'memory'] || 0) + 1;
    const st = evaluateFreshness(p, nowMs);
    if (st.stale || st.needsReview) stalePages[p.data.layer as 'knowledge' | 'memory'] = (stalePages[p.data.layer as 'knowledge' | 'memory'] || 0) + 1;
    if (st.disputed) disputed++;
  }
  const proposals = listProposals(root, 'all');
  const reviewPending = proposals.filter((p) => p.status === 'pending').length;
  const promotionPending = proposals.filter((p) => p.status === 'pending' && p.kind === 'promote').length;
  const db = openState(root);
  let pendingEpisodes = 0;
  let lastEventAt: string | null = null;
  let lastRunAt: string | null = null;
  let quarantined = 0;
  try {
    pendingEpisodes = Number((db.prepare(`
      SELECT COUNT(DISTINCT e.trace_id) AS n FROM events e
      WHERE NOT EXISTS (
        SELECT 1 FROM candidates c WHERE c.trace_id = e.trace_id AND c.status IN ('proposed','skipped','quarantined')
      )
    `).get() as any)?.n ?? 0);
    lastRunAt = metaGet(db, 'last_run_at');
    const maxOcc = db.prepare('SELECT MAX(occurred_at) AS t FROM events').get() as any;
    lastEventAt = maxOcc?.t || metaGet(db, 'last_event_at');
    const candQuarantined = Number((db.prepare("SELECT COUNT(*) AS n FROM candidates WHERE status='quarantined'").get() as any)?.n ?? 0);
    quarantined += candQuarantined;
  } finally { closeState(db); }
  const qDir = path.join(root, '.tracewiki', 'quarantine');
  if (fs.existsSync(qDir)) quarantined += listFilesRecursive(qDir).length;
  const budget = budgetStatus(root, cfg, nowMs);
  return {
    root,
    daemon,
    capture: daemon === 'running' ? 'running' : 'idle',
    paused: !!control.paused,
    pause_reason: control.pause_reason ?? null,
    mode: cfg.policy.mode,
    model: modelForProvider(cfg, 'triage'),
    pending_episodes: pendingEpisodes,
    capture_gap_count: cap.capture_gap_count,
    last_event_at: lastEventAt,
    last_run_at: lastRunAt,
    last_wiki_revision: gitRevision(root),
    pages: pagesCount,
    budget: {
      daily_used: budget.daily_used,
      daily_limit: budget.daily_limit,
      monthly_used: budget.monthly_used,
      monthly_limit: budget.monthly_limit,
      hard_limit_paused: !!budget.hard_limit_paused,
    },
    review_pending: reviewPending,
    promotion_pending: promotionPending,
    stale_pages: stalePages,
    disputed_pages: disputed,
    quarantined,
    events: cap.events,
    traces: cap.traces,
  };
}
