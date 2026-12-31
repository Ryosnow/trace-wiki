import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig, configPath } from './config/config.ts';
import { openState, closeState } from './state/db.ts';
import { recoverJournals, listUnfinalizedJournals } from './wiki/transaction.ts';
import { wikiPath } from './wiki/store.ts';
import { discoverSourceFiles } from './capture/capture.ts';
import { budgetStatus } from './distill/budget.ts';
import { getControl, daemonStatus } from './scheduler/control.ts';
import { privacyScan } from './privacy/scan.ts';
import { isLocalOrFakeProvider } from './distill/provider.ts';

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'error';
  code?: string;
  message: string;
  details?: any;
}

export function runDoctor(root: string, opts: { skipPrivacy?: boolean; nowMs?: number } = {}): any {
  const checks: DoctorCheck[] = [];
  const add = (c: DoctorCheck) => checks.push(c);
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor >= 22) add({ name: 'node', status: 'ok', message: `Node ${process.versions.node}` });
  else add({ name: 'node', status: 'error', code: 'NODE_VERSION', message: `Node 22+ required, found ${process.versions.node}` });
  const rg = spawnSync('rg', ['--version'], { encoding: 'utf8' });
  if (rg.status === 0) add({ name: 'ripgrep', status: 'ok', message: (rg.stdout || '').split('\n')[0] });
  else add({ name: 'ripgrep', status: 'error', code: 'CONFIG_RG_MISSING', message: 'ripgrep (rg) not found in PATH; install ripgrep' });
  if (!fs.existsSync(configPath(root))) {
    add({ name: 'config', status: 'error', code: 'CONFIG_MISSING', message: `config missing: ${configPath(root)}; run tracewiki init` });
  } else {
    try {
      const cfg = loadConfig(root);
      add({ name: 'config', status: 'ok', message: `config loaded (mode=${cfg.policy.mode}, raw_mode=${cfg.privacy.raw_mode})` });
    } catch (err: any) {
      add({ name: 'config', status: 'error', code: err.code || 'CONFIG_INVALID', message: err.message });
    }
  }
  let cfg: any = null;
  try { cfg = loadConfig(root); } catch { /* already reported */ }
  for (const [name, p] of [['wiki/knowledge', wikiPath(root, 'knowledge')], ['wiki/memory', wikiPath(root, 'memory')]] as [string, string][]) {
    if (fs.existsSync(p)) add({ name: `dir:${name}`, status: 'ok', message: 'exists' });
    else add({ name: `dir:${name}`, status: 'warn', code: 'WIKI_DIR_MISSING', message: `missing directory ${p}` });
  }
  try {
    const db = openState(root);
    db.prepare('SELECT 1').get();
    closeState(db);
    add({ name: 'state', status: 'ok', message: 'sqlite state writable' });
  } catch (err: any) {
    add({ name: 'state', status: 'error', code: 'STATE_UNWRITABLE', message: `state sqlite error: ${err.message}` });
  }
  try {
    const rec = recoverJournals(root);
    const pending = listUnfinalizedJournals(root);
    if (pending.length > 0) {
      const gitError = pending.map((p) => p.journal.git_error).find(Boolean);
      add({
        name: 'journal',
        status: 'error',
        code: gitError ? 'GIT_COMMIT_FAILED' : 'JOURNAL_UNFINALIZED',
        message: gitError
          ? `git commit failed; journal remains committed and will retry: ${gitError}`
          : `${pending.length} journal(s) remain unfinalized (operation ${pending[0].journal.operation_id})`,
        details: { pending: pending.map((p) => ({ operation_id: p.journal.operation_id, state: p.journal.state, git_error: p.journal.git_error ?? null })) },
      });
    } else {
      add({ name: 'journal', status: 'ok', message: rec.recovered.length ? `recovered ${rec.recovered.length} pending journal(s)` : 'no pending journal' });
    }
  } catch (err: any) {
    add({ name: 'journal', status: 'error', code: err.code || 'JOURNAL_ERROR', message: err.message });
  }
  try {
    const st = fs.statSync(path.join(root, '.tracewiki'));
    const mode = st.mode & 0o777;
    if ((mode & 0o077) === 0) add({ name: 'permissions', status: 'ok', message: `.tracewiki mode ${mode.toString(8)}` });
    else add({ name: 'permissions', status: 'warn', code: 'PERMISSIONS_TOO_OPEN', message: `.tracewiki mode ${mode.toString(8)}; expected 0700` });
  } catch {
    add({ name: 'permissions', status: 'warn', code: 'PERMISSIONS_MISSING', message: '.tracewiki directory missing' });
  }
  let gitOk = false;
  try {
    const res = spawnSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
    gitOk = res.status === 0 && (res.stdout || '').trim() === 'true';
  } catch { gitOk = false; }
  if (gitOk) add({ name: 'git', status: 'ok', message: 'wiki root is a git repository' });
  else add({ name: 'git', status: 'warn', code: 'GIT_MISSING', message: 'wiki root is not a git repository; history/rollback unavailable' });
  if (cfg) {
    const sourceFiles = discoverSourceFiles(root, cfg);
    const configured = [...cfg.capture.claude_code_paths, ...cfg.capture.codex_paths, ...cfg.capture.opencode_paths];
    if (configured.length === 0) add({ name: 'adapters', status: 'warn', code: 'ADAPTER_SOURCE_MISSING', message: 'no capture paths configured' });
    else if (sourceFiles.length === 0) add({ name: 'adapters', status: 'warn', code: 'ADAPTER_SOURCE_MISSING', message: `no .jsonl session files found in configured paths: ${configured.join(', ')}` });
    else add({ name: 'adapters', status: 'ok', message: `${sourceFiles.length} JSONL source file(s) discovered` });
    const budget = budgetStatus(root, cfg, opts.nowMs ?? Date.now());
    if (budget.hard_limit_paused) add({ name: 'budget', status: 'error', code: 'BUDGET_HARD_LIMIT', message: 'budget hard limit reached; model calls paused' });
    else add({ name: 'budget', status: 'ok', message: `budget ok (day ${budget.daily_used}/${budget.daily_limit}, month ${budget.monthly_used}/${budget.monthly_limit})` });
    if (isLocalOrFakeProvider(cfg)) {
      add({ name: 'provider', status: 'ok', message: 'local/fake provider (no cloud egress)' });
    } else if (!process.env.OPENCODE_API_KEY && !process.env.TRACEWIKI_API_KEY) {
      add({ name: 'provider', status: 'warn', code: 'PROVIDER_AUTH_MISSING', message: 'OPENCODE_API_KEY is not set; cloud triage will fail until configured' });
    } else {
      add({ name: 'provider', status: 'ok', message: `provider=${cfg.models.provider} model=${cfg.models.triage_model}` });
    }
    const daemon = daemonStatus(root, cfg.schedule.interval);
    if (daemon === 'stale') add({ name: 'daemon', status: 'warn', code: 'DAEMON_HEARTBEAT_STALE', message: 'daemon heartbeat is stale' });
    else add({ name: 'daemon', status: 'ok', message: `daemon=${daemon}` });
    if (!opts.skipPrivacy) {
      try {
        const scan = privacyScan(root, { includeRaw: false, maxFindings: 20 });
        if (scan.leak_count > 0) add({ name: 'privacy', status: 'error', code: 'PRIVACY_LEAK_DETECTED', message: `${scan.leak_count} sensitive pattern(s) found outside private raw`, details: { counts_by_area: scan.counts_by_area } });
        else add({ name: 'privacy', status: 'ok', message: 'no sensitive leaks outside raw' });
      } catch (err: any) {
        add({ name: 'privacy', status: 'warn', code: 'PRIVACY_SCAN_FAILED', message: err.message });
      }
    }
  }
  const errors = checks.filter((c) => c.status === 'error');
  return { ok: errors.length === 0, root, checks, error_count: errors.length, warning_count: checks.filter((c) => c.status === 'warn').length };
}
