import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config/config.ts';
import { parseDurationMs } from '../util/time.ts';
import { loadManifests } from './store.ts';
import { eraseTraceEvidence } from '../privacy/erase.ts';
import { listProposals, proposalsDir } from '../wiki/proposal.ts';
import { ensureDirSafe } from '../util/paths.ts';

export function applyRetention(root: string, opts: { dryRun?: boolean; nowMs?: number } = {}): any {
  const cfg = loadConfig(root);
  const nowMs = opts.nowMs ?? Date.now();
  const rawLimit = parseDurationMs(cfg.retention.raw_trace || '90d');
  const normLimit = parseDurationMs(cfg.retention.normalized_trace || '90d');
  const limit = Math.min(rawLimit, normLimit);
  const cutoff = nowMs - limit;
  const manifests = loadManifests(root);
  const traceLast = new Map<string, number>();
  for (const m of manifests) {
    const t = Date.parse(m.sealed_at || m.created_at || '');
    if (!Number.isFinite(t)) continue;
    const cur = traceLast.get(m.trace_id) || 0;
    if (t > cur) traceLast.set(m.trace_id, t);
  }
  const expired = [...traceLast.entries()].filter(([, t]) => t < cutoff).map(([id]) => id);
  const erased: any[] = [];
  if (!opts.dryRun) {
    for (const traceId of expired) {
      try {
        const res = eraseTraceEvidence(root, traceId, { privacy: false, reason: 'retention_expired', nowMs });
        erased.push({ trace_id: traceId, pages_marked: res.pages_marked });
      } catch (err: any) {
        erased.push({ trace_id: traceId, error: err.message });
      }
    }
  }
  // Clean up rejected proposals older than rejected_proposal retention.
  const rejLimit = parseDurationMs(cfg.retention.rejected_proposal || '30d');
  const rejCutoff = nowMs - rejLimit;
  const prunedProposals: string[] = [];
  for (const p of listProposals(root, 'rejected')) {
    const t = Date.parse(p.rejected_at || p.updated_at || '');
    if (Number.isFinite(t) && t < rejCutoff) {
      if (!opts.dryRun) {
        try { fs.unlinkSync(path.join(proposalsDir(root), `${p.proposal_id}.json`)); } catch { /* ignore */ }
      }
      prunedProposals.push(p.proposal_id);
    }
  }
  return {
    dry_run: !!opts.dryRun,
    cutoff: new Date(cutoff).toISOString(),
    expired_trace_ids: expired,
    erased,
    pruned_rejected_proposals: prunedProposals,
  };
}
