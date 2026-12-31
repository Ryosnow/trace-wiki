import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { TraceWikiError, asTraceWikiError } from '../util/errors.ts';
import { parseArgs, optString, optBool, optInt, requirePositional } from '../util/args.ts';
import type { ParsedArgs } from '../util/args.ts';
import { resolveRoot, loadConfig, initConfig, configPath, setConfigValue, maskedConfigText, expandHome } from '../config/config.ts';
import { ensureWikiStructure, wikiPath, readLog } from '../wiki/store.ts';
import { getInstallMeta } from '../config/install.ts';
import { searchWiki, buildContext, getPage } from '../search/search.ts';
import { rememberManual, ingestDocument } from '../ingest/writes.ts';
import { listProposals, loadProposal, proposalDiff, createApproval, applyProposal, rejectProposal } from '../wiki/proposal.ts';
import { captureImportFile, captureCollect, captureStatus, rebuildStateFromManifests } from '../capture/capture.ts';
import { inferAgentFromPath, ADAPTERS } from '../capture/adapters/index.ts';
import { runOnce } from '../distill/runner.ts';
import { runMcpServer } from '../mcp/server.ts';
import { installIntegrations, uninstallIntegrations } from '../integrations/installer.ts';
import { getStatus } from '../status.ts';
import { runDoctor } from '../doctor.ts';
import { privacyScan } from '../privacy/scan.ts';
import { eraseTraceEvidence } from '../privacy/erase.ts';
import { applyRetention } from '../trace/retention.ts';
import { sourceShow } from '../trace/source.ts';
import { lintWiki, reindexWiki } from '../wiki/lint.ts';
import { deferReview, retractPage, supersedePage, resolveConflict, setOverride } from '../wiki/corrections.ts';
import { setPaused, getControl, heartbeat } from '../scheduler/control.ts';
import { budgetStatus, reconcileUnsettledReservations } from '../distill/budget.ts';
import { ensureDirSafe } from '../util/paths.ts';
import { writeFileAtomic } from '../util/fs.ts';
import { parseDurationMs, nowIso } from '../util/time.ts';
import * as readlinePromises from 'node:readline/promises';

const VERSION = '0.1.0';

function out(text: string): void {
  process.stdout.write(text.endsWith('\n') ? text : text + '\n');
}

function outJson(value: any): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function optList(args: ParsedArgs, key: string): string[] {
  const v = args.options[key];
  if (v === undefined) return [];
  const arr = Array.isArray(v) ? v : [v];
  const res: string[] = [];
  for (const item of arr) {
    if (item === true) continue;
    for (const part of String(item).split(',')) {
      const t = part.trim();
      if (t) res.push(t);
    }
  }
  return res;
}

function initHome(root: string, opts: { mode?: string | null; yes?: boolean } = {}): any {
  ensureDirSafe(root, 0o700);
  ensureWikiStructure(root);
  ensureDirSafe(path.join(root, '.tracewiki', 'state', 'journal'), 0o700);
  ensureDirSafe(path.join(root, '.tracewiki', 'traces'), 0o700);
  ensureDirSafe(path.join(root, '.tracewiki', 'approvals'), 0o700);
  ensureDirSafe(path.join(root, '.tracewiki', 'proposals'), 0o700);
  ensureDirSafe(path.join(root, '.tracewiki', 'manual'), 0o700);
  ensureDirSafe(path.join(root, '.tracewiki', 'documents'), 0o700);
  ensureDirSafe(path.join(root, '.tracewiki', 'jobs'), 0o700);
  ensureDirSafe(path.join(root, '.tracewiki', 'quarantine'), 0o700);
  ensureDirSafe(path.join(root, '.tracewiki', 'reports'), 0o700);
  ensureDirSafe(path.join(root, '.tracewiki', 'logs'), 0o700);
  const overrides = opts.mode ? { policy: { mode: opts.mode } } : {};
  const cfg = initConfig(root, overrides);
  if (opts.mode && !['review', 'guarded-auto', 'auto'].includes(opts.mode)) {
    throw new TraceWikiError('USAGE', '--mode must be review|guarded-auto|auto');
  }
  const meta = getInstallMeta(root);
  let gitInitialized = false;
  try {
    const res = spawnSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
    if (!(res.status === 0 && res.stdout.trim() === 'true')) {
      const initRes = spawnSync('git', ['-C', root, 'init', '-q'], { encoding: 'utf8' });
      gitInitialized = initRes.status === 0;
    } else {
      gitInitialized = true;
    }
    if (gitInitialized) {
      // Initial commit only if repo has no commits yet.
      const head = spawnSync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' });
      if (head.status !== 0) {
        const env = {
          ...process.env,
          GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'TraceWiki',
          GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'tracewiki@localhost',
          GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'TraceWiki',
          GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'tracewiki@localhost',
        };
        spawnSync('git', ['-C', root, 'add', 'tracewiki.toml', '.gitignore', 'wiki'], { env, stdio: 'ignore' });
        spawnSync('git', ['-C', root, 'commit', '-q', '-m', 'tracewiki: init'], { env, stdio: 'ignore' });
      }
    }
  } catch { /* git is optional */ }
  return { root, config: configPath(root), install_id: meta.install_id, mode: cfg.policy.mode, git: gitInitialized };
}

function ensureInitialized(root: string): void {
  if (!fs.existsSync(configPath(root))) {
    throw new TraceWikiError('CONFIG_MISSING', `TraceWiki root is not initialized: ${root}; run tracewiki init first`, null, 3);
  }
}

function buildSearchOptions(root: string, args: ParsedArgs, forceMemory: boolean): any {
  const positionals = args.positionals.slice(1);
  const query = positionals.join(' ');
  const layerOpt = optString(args.options, 'layer');
  const knowledgeFlag = optBool(args.options, 'knowledge');
  const memoryFlag = optBool(args.options, 'memory');
  if (forceMemory) {
    if (knowledgeFlag || (layerOpt && layerOpt !== 'memory')) {
      throw new TraceWikiError('LAYER_VIOLATION', 'recall only searches memory and may not switch to knowledge');
    }
  }
  let layers: string[] | undefined;
  if (layerOpt) {
    if (layerOpt !== 'knowledge' && layerOpt !== 'memory') throw new TraceWikiError('USAGE', '--layer must be knowledge|memory');
    layers = [layerOpt];
  } else if (forceMemory) {
    layers = ['memory'];
  } else if (knowledgeFlag && !memoryFlag) {
    layers = ['knowledge'];
  } else if (memoryFlag && !knowledgeFlag) {
    layers = ['memory'];
  } else if (knowledgeFlag && memoryFlag) {
    layers = ['knowledge', 'memory'];
  }
  if (forceMemory && layers && layers.some((l) => l !== 'memory')) {
    throw new TraceWikiError('LAYER_VIOLATION', 'recall only searches memory');
  }
  return {
    root,
    query,
    layers,
    types: optList(args, 'type'),
    tags: optList(args, 'tag'),
    project: optString(args.options, 'project'),
    sourceType: optString(args.options, 'source-type'),
    limit: optInt(args.options, 'limit', 20),
    any: optBool(args.options, 'any'),
    regex: optBool(args.options, 'regex'),
    all: optBool(args.options, 'all'),
    includeStale: optBool(args.options, 'include-stale'),
    includeDisputed: optBool(args.options, 'include-disputed'),
    includeDeprecated: optBool(args.options, 'include-deprecated'),
    includeHypothesis: optBool(args.options, 'include-hypothesis') || !optBool(args.options, 'exclude-hypothesis'),
  };
}

function printSearchResults(res: any, asJson: boolean): void {
  if (asJson) { outJson(res); return; }
  if (res.results.length === 0) {
    out('No results.');
    return;
  }
  const lines: string[] = [];
  lines.push(`snapshot=${res.snapshot_id} revision=${res.wiki_revision} counts=${JSON.stringify(res.layer_counts)}`);
  for (const r of res.results) {
    lines.push(`- [${r.layer}/${r.type}] ${r.title} (${r.page_id})`);
    lines.push(`  ${r.citation} sha256=${r.page_sha256.slice(0, 12)} claim=${r.claim_type} freshness=${r.freshness.state} warnings=${r.warnings.join(',') || 'none'}`);
    lines.push(`  ${r.snippet}`);
  }
  out(lines.join('\n'));
}

async function confirmTty(prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new TraceWikiError('TTY_REQUIRED', 'interactive confirmation requires a TTY; pass --yes for non-interactive use');
  }
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${prompt} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function cmdReview(root: string, args: ParsedArgs): Promise<void> {
  const sub = args.positionals[1];
  const asJson = optBool(args.options, 'json');
  if (!sub || sub === 'list') {
    const status = optString(args.options, 'status', 'pending');
    const items = listProposals(root, status);
    if (asJson) { outJson(items.map((p) => ({ proposal_id: p.proposal_id, operation_id: p.operation_id, status: p.status, revision: p.revision, action: p.action, kind: p.kind, target_layer: p.target_layer, target_page_id: p.target_page_id, title: p.title, created_at: p.created_at, updated_at: p.updated_at }))); return; }
    if (items.length === 0) { out('No proposals.'); return; }
    for (const p of items) {
      out(`${p.proposal_id} | status=${p.status} | action=${p.action} | rev=${p.revision} | layer=${p.target_layer} | target=${p.target_page_id} | ${p.title}`);
    }
    return;
  }
  if (sub === 'show') {
    const id = requirePositional(args, 2, 'proposal-id');
    const p = loadProposal(root, id);
    if (asJson) { outJson(p); return; }
    out(`proposal: ${p.proposal_id} (revision ${p.revision}, status ${p.status})`);
    out(`operation: ${p.operation_id} | kind=${p.kind} | action=${p.action} | mode=${p.mode}`);
    out(`target: ${p.target_layer} ${p.target_page_id} (${p.page_type})`);
    out(`title: ${p.title}`);
    out(`claim_type: ${p.claim_type} | confidence: ${p.confidence}`);
    out(`policy: ${JSON.stringify(p.policy_evaluation)}`);
    if (p.reason) out(`reason: ${p.reason}`);
    out('base_files:');
    for (const b of p.base_files) out(`  - ${b.path} existed=${b.existed} sha256=${b.sha256 || 'null'}`);
    out('files:');
    for (const f of p.files) out(`  - ${f.path} (${f.after === null ? 'delete' : `${f.after.length} chars`})`);
    return;
  }
  if (sub === 'diff') {
    const id = requirePositional(args, 2, 'proposal-id');
    const p = loadProposal(root, id);
    out(proposalDiff(root, p));
    return;
  }
  if (sub === 'approve') {
    const id = requirePositional(args, 2, 'proposal-id');
    const p = loadProposal(root, id);
    if (!optBool(args.options, 'yes')) {
      const ok = await confirmTty(`Approve proposal ${p.proposal_id} (${p.action} ${p.target_page_id}, revision ${p.revision})?`);
      if (!ok) throw new TraceWikiError('APPROVAL_CANCELLED', 'approval cancelled by user');
    }
    const ttl = optString(args.options, 'ttl', '15m') || '15m';
    const approval = createApproval(root, p.proposal_id, ttl);
    if (asJson) { outJson(approval); return; }
    out(approval.approval_id);
    return;
  }
  if (sub === 'apply') {
    const id = requirePositional(args, 2, 'proposal-id');
    const approvalId = optString(args.options, 'approval');
    if (!approvalId) throw new TraceWikiError('USAGE', 'review apply requires --approval <approval-id>');
    const result = applyProposal(root, id, approvalId);
    if (asJson) { outJson(result); return; }
    out(`applied proposal ${result.proposal_id} operation ${result.operation_id}${result.already_applied ? ' (already applied)' : ''}`);
    return;
  }
  if (sub === 'reject') {
    const id = requirePositional(args, 2, 'proposal-id');
    const reason = optString(args.options, 'reason', '') || '';
    const p = rejectProposal(root, id, reason);
    if (asJson) { outJson({ proposal_id: p.proposal_id, status: p.status, rejection_reason: p.rejection_reason }); return; }
    out(`rejected proposal ${p.proposal_id}`);
    return;
  }
  if (sub === 'defer') {
    const pageId = requirePositional(args, 2, 'page-id');
    const until = optString(args.options, 'until');
    if (!until) throw new TraceWikiError('USAGE', 'review defer requires --until <time>');
    const reason = optString(args.options, 'reason', '') || '';
    const res = deferReview(root, pageId, until, reason);
    if (asJson) { outJson(res); return; }
    out(`deferred ${pageId} (operation ${res.operation_id})`);
    return;
  }
  if (sub === 'resolve') {
    const pageId = requirePositional(args, 2, 'page-id');
    const other = optString(args.options, 'with');
    if (!other) throw new TraceWikiError('USAGE', 'review resolve requires --with <other-page-id>');
    const note = optString(args.options, 'note', '') || '';
    const res = resolveConflict(root, pageId, other, note);
    if (asJson) { outJson(res); return; }
    out(`resolved conflict between ${pageId} and ${other} (operation ${res.operation_id})`);
    return;
  }
  throw new TraceWikiError('USAGE', `unknown review subcommand: ${sub}`);
}

async function cmdWiki(root: string, args: ParsedArgs): Promise<void> {
  const sub = args.positionals[1];
  const asJson = optBool(args.options, 'json');
  if (sub === 'lint') {
    const res = lintWiki(root, { fix: optBool(args.options, 'fix') });
    if (asJson) { outJson(res); return; }
    out(`lint: ${res.pages} pages, ${res.error_count} errors, ${res.warning_count} warnings${res.fixed ? `, fixed ${res.fixed}` : ''}`);
    for (const f of res.findings) out(`[${f.severity}] ${f.code}${f.path ? ` ${f.path}` : ''}${f.page_id ? ` (${f.page_id})` : ''}: ${f.message}`);
    if (res.error_count > 0) process.exitCode = 1;
    return;
  }
  if (sub === 'reindex') {
    const res = reindexWiki(root);
    if (asJson) { outJson(res); return; }
    out(res.changed ? `reindexed ${res.changed} index file(s)` : 'indexes already up to date');
    return;
  }
  if (sub === 'retract') {
    const pageId = requirePositional(args, 2, 'page-id');
    const reason = optString(args.options, 'reason', '') || '';
    const res = retractPage(root, pageId, reason);
    if (asJson) { outJson(res); return; }
    out(`retracted ${pageId} (operation ${res.operation_id})`);
    return;
  }
  if (sub === 'supersede') {
    const pageId = requirePositional(args, 2, 'page-id');
    const by = optString(args.options, 'by');
    if (!by) throw new TraceWikiError('USAGE', 'wiki supersede requires --by <target-page-id>');
    const reason = optString(args.options, 'reason', '') || '';
    const res = supersedePage(root, pageId, by, reason);
    if (asJson) { outJson(res); return; }
    out(`superseded ${pageId} by ${by} (operation ${res.operation_id})`);
    return;
  }
  if (sub === 'override') {
    const pageId = requirePositional(args, 2, 'page-id');
    const reason = optString(args.options, 'reason', '') || '';
    const scope = optString(args.options, 'scope', 'page') || 'page';
    const res = setOverride(root, pageId, reason, scope);
    if (asJson) { outJson(res); return; }
    out(`override ${res.override_id} set for ${pageId} (operation ${res.operation_id})`);
    return;
  }
  if (sub === 'log') {
    const limit = optInt(args.options, 'limit', 50);
    const lines = readLog(root).split('\n').filter((l) => l.trim());
    const sliced = lines.slice(Math.max(0, lines.length - limit));
    if (asJson) { outJson({ lines: sliced }); return; }
    out(sliced.join('\n'));
    return;
  }
  if (sub === 'promote') {
    throw new TraceWikiError('NOT_IMPLEMENTED', 'wiki promote is not implemented in this MVP (see IMPLEMENTATION-NOTES.md)');
  }
  throw new TraceWikiError('USAGE', `unknown wiki subcommand: ${sub}`);
}

async function cmdCapture(root: string, args: ParsedArgs): Promise<void> {
  const sub = args.positionals[1] || 'status';
  const asJson = optBool(args.options, 'json');
  if (sub === 'status') {
    const st = captureStatus(root);
    if (asJson) { outJson(st); return; }
    out(`capture: manifests=${st.manifests} events=${st.events} traces=${st.traces} sources=${st.sources} blobs=${st.blobs} gaps=${st.capture_gap_count} raw_mode=${st.raw_mode}`);
    for (const s of st.source_list) out(`- ${s.agent} gen=${s.generation} offset=${s.offset} trace=${s.trace_id} path=${s.path}`);
    return;
  }
  if (sub === 'import') {
    const files = args.positionals.slice(2);
    const agentOpt = optString(args.options, 'agent');
    if (files.length === 0) {
      const res = captureCollect(root, { agent: agentOpt || undefined });
      if (asJson) { outJson(res); return; }
      out(`collect: discovered ${res.files} file(s), captured ${res.captured.filter((c) => c.status !== 'noop').length} batch(es), errors=${res.errors.length}`);
      for (const c of res.captured) if (c.status !== 'noop') out(`- ${c.agent} ${c.file}: events=${c.event_count} new=${c.new_events} trace=${c.trace_id}`);
      for (const e of res.errors) out(`! ${e.file}: ${e.error}`);
      return;
    }
    const results: any[] = [];
    for (const f of files) {
      let agent = agentOpt;
      if (!agent) agent = inferAgentFromPath(f);
      if (!agent || !ADAPTERS[agent]) throw new TraceWikiError('USAGE', `cannot infer adapter for ${f}; pass --agent claude-code|codex|opencode`);
      results.push(captureImportFile(root, f, agent));
    }
    if (asJson) { outJson(results.length === 1 ? results[0] : results); return; }
    for (const r of results) out(`${r.status}: ${r.agent} ${r.file} events=${r.event_count} new=${r.new_events} trace=${r.trace_id} generation=${r.generation}`);
    return;
  }
  if (sub === 'replay') {
    const res = rebuildStateFromManifests(root);
    if (asJson) { outJson(res); return; }
    out(`replayed manifests=${res.manifests} new_events=${res.events} new_sources=${res.sources}`);
    return;
  }
  if (sub === 'collect') {
    const agentOpt = optString(args.options, 'agent');
    const res = captureCollect(root, { agent: agentOpt || undefined });
    if (asJson) { outJson(res); return; }
    out(`collect: discovered ${res.files} file(s), errors=${res.errors.length}`);
    for (const c of res.captured) if (c.status !== 'noop') out(`- ${c.agent} ${c.file}: events=${c.event_count} trace=${c.trace_id}`);
    return;
  }
  throw new TraceWikiError('USAGE', `unknown capture subcommand: ${sub}`);
}

async function cmdRun(root: string, args: ParsedArgs): Promise<void> {
  if (!optBool(args.options, 'once')) {
    throw new TraceWikiError('USAGE', 'run requires --once in this MVP; use tracewiki daemon for a loop');
  }
  const fake = optString(args.options, 'fake-response');
  if (fake) process.env.TRACEWIKI_FAKE_RESPONSE = fake;
  if (optString(args.options, 'provider') === 'fake') process.env.TRACEWIKI_FAKE_PROVIDER = '1';
  const res = await runOnce(root);
  if (optBool(args.options, 'json')) outJson(res);
  else {
    out(`run: candidates=${res.candidates_built} processed=${res.candidates_processed} llm_calls=${res.llm_calls} proposals=${res.proposals_created} skipped=${res.skipped} quarantined=${res.quarantined} deferred=${res.deferred}${res.paused ? ' (paused)' : ''}`);
    for (const p of res.proposals) out(`- proposal ${p.proposal_id} (${p.action} ${p.target_page_id})`);
    for (const e of res.errors) out(`! ${e.code}${e.candidate_id ? ` ${e.candidate_id}` : ''}`);
  }
}

async function cmdDaemon(root: string, args: ParsedArgs): Promise<void> {
  const cfg = loadConfig(root);
  const once = optBool(args.options, 'once');
  const intervalStr = optString(args.options, 'interval') || cfg.schedule.interval || '15m';
  const intervalMs = parseDurationMs(intervalStr);
  let stopped = false;
  const stop = () => { stopped = true; heartbeat(root, 'stopped'); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const tick = async () => {
    heartbeat(root, 'running');
    try {
      captureCollect(root);
    } catch (err: any) {
      heartbeat(root, 'running');
    }
    try {
      await runOnce(root);
    } catch (err: any) {
      // keep daemon alive; log without content
    }
    heartbeat(root, 'running');
  };
  await tick();
  if (once) {
    heartbeat(root, 'stopped');
    return;
  }
  while (!stopped) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, 60000)));
    if (!stopped) await tick();
  }
}

async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const args = parseArgs(argv);
  const options = args.options;
  const asJson = optBool(options, 'json');
  const root = resolveRoot(optString(options, 'root'));
  const cmd = args.positionals[0];
  if (!cmd || optBool(options, 'help') || cmd === 'help') {
    out(`TraceWiki ${VERSION} — local two-layer wiki (knowledge + memory) driven by agent traces

Usage: tracewiki [--root <dir>] <command> [options]

Commands:
  init [--mode review]              Initialize home/config/wiki/git
  install [--agents ...] [--with-mcp] [--dry-run]
                                    Install TraceWiki skill for claude-code, codex, opencode;
                                    --with-mcp also writes MCP server config (optional)
  uninstall [--agents ...]          Remove only unchanged installed skill/config entries (keep user edits)
  doctor [--json]                   Check environment, adapters, state, budget, privacy
  status [--json]                   Show capture, pages, review, freshness, budget status
  config show|set|edit              Inspect or update effective config
  search <query> [options]          Search both layers or --knowledge / --memory
  recall <query> [options]          Search memory only (never knowledge)
  get <page-id> [--section S]       Read a page or section with citation and warnings
  context <query> [options]         Build explicit bounded excerpts with citations
  remember <text> [--type T]        Create a manual memory proposal
  ingest <file...> --type T         Create knowledge proposal(s) from docs
  review list|show|diff|approve|apply|reject|defer|resolve
  capture status|import|replay|collect
  run --once [--json]               Run bounded background triage/writer once
  daemon [--interval 15m]           Foreground daemon loop (capture + run)
  pause / resume                    Pause or resume LLM/Wiki-write distillation
  mcp serve [--allow-source]        Start read-only MCP stdio server
  privacy scan|erase                Scan for secrets or erase sensitive trace evidence
  trace erase|retention             Erase one trace or apply retention
  source show <ref>                 Show locally redacted normalized evidence
  wiki lint|reindex|retract|supersede|override|log
  budget show                       Show token/cost ledger status
  version                           Print version`);
    return;
  }
  if (cmd === 'version' || optBool(options, 'version')) {
    out(`tracewiki ${VERSION}`);
    return;
  }
  if (cmd === 'init') {
    const res = initHome(root, { mode: optString(options, 'mode'), yes: optBool(options, 'yes') });
    if (asJson) outJson(res); else out(`initialized TraceWiki at ${res.root} (mode=${res.mode}, install_id=${res.install_id})`);
    return;
  }
  if (cmd === 'install') {
    if (!fs.existsSync(configPath(root))) initHome(root, {});
    const agents = optList(args, 'agents').length ? optList(args, 'agents') : (optList(args, 'agent').length ? optList(args, 'agent') : undefined);
    const res = installIntegrations({
      root,
      agents,
      name: optString(options, 'name') || 'tracewiki',
      dryRun: optBool(options, 'dry-run'),
      withMcp: optBool(options, 'with-mcp'),
      clientHome: optString(options, 'client-home') || undefined,
    });
    if (!res.ok) process.exitCode = 1;
    if (asJson) { outJson(res); return; }
    for (const c of res.changes) {
      out(`${c.status}: ${c.kind || 'mcp'} ${c.client} ${c.file} ${c.pointer || ''}`.trimEnd());
      if (res.dry_run && c.diff) out(c.diff);
      if (c.status === 'error') out(`! ${c.code}: ${c.message}`);
    }
    if (!res.with_mcp) out('skill installed (MCP config not touched; pass --with-mcp to also configure the read-only MCP server)');
    if (res.manifest) out(`manifest: ${res.manifest}`);
    return;
  }
  if (cmd === 'uninstall') {
    const agents = optList(args, 'agents').length ? optList(args, 'agents') : (optList(args, 'agent').length ? optList(args, 'agent') : undefined);
    const res = uninstallIntegrations({ root, agents, clientHome: optString(options, 'client-home') || undefined, dryRun: optBool(options, 'dry-run') });
    if (!res.ok) process.exitCode = 1;
    if (asJson) { outJson(res); return; }
    for (const r of res.results) {
      out(`${r.status}: ${r.kind || 'mcp'} ${r.client} ${r.file}${r.pointer ? ` ${r.pointer}` : ''}`);
      if (r.status === 'error' || r.status === 'UNINSTALL_MODIFIED') out(`! ${r.code ? `${r.code}: ` : ''}${r.message || ''}`);
    }
    return;
  }
  ensureInitialized(root);
  if (cmd === 'doctor') {
    const res = runDoctor(root, { skipPrivacy: optBool(options, 'skip-privacy') });
    if (asJson) outJson(res);
    else {
      for (const c of res.checks) out(`[${c.status}] ${c.name}${c.code ? ` (${c.code})` : ''}: ${c.message}`);
      out(res.ok ? 'doctor: ok' : `doctor: ${res.error_count} error(s)`);
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'status') {
    const res = getStatus(root);
    if (asJson) outJson(res);
    else {
      out(`mode=${res.mode} paused=${res.paused} daemon=${res.daemon} capture=${res.capture} model=${res.model}`);
      out(`pages: knowledge=${res.pages.knowledge} memory=${res.pages.memory} | review_pending=${res.review_pending} stale=${res.stale_pages.knowledge}/${res.stale_pages.memory} disputed=${res.disputed_pages} quarantined=${res.quarantined}`);
      out(`capture: events=${res.events} traces=${res.traces} gaps=${res.capture_gap_count} last_event_at=${res.last_event_at || 'never'} last_run_at=${res.last_run_at || 'never'}`);
      out(`budget: day=${res.budget.daily_used}/${res.budget.daily_limit} month=${res.budget.monthly_used}/${res.budget.monthly_limit} hard_limit_paused=${res.budget.hard_limit_paused}`);
    }
    return;
  }
  if (cmd === 'config') {
    const sub = args.positionals[1] || 'show';
    if (sub === 'show') {
      if (asJson) outJson(loadConfig(root)); else out(maskedConfigText(root));
      return;
    }
    if (sub === 'set') {
      const key = requirePositional(args, 2, 'config-key');
      const value = requirePositional(args, 3, 'config-value');
      const res = setConfigValue(root, key, value);
      if (asJson) outJson({ key, old: res.old, value: res.value });
      else out(`${key} = ${JSON.stringify(res.value)} (was ${JSON.stringify(res.old)})`);
      return;
    }
    if (sub === 'edit') {
      const editor = process.env.VISUAL || process.env.EDITOR;
      if (!editor) { out(configPath(root)); return; }
      const res = spawnSync(editor, [configPath(root)], { stdio: 'inherit' });
      if (res.status !== 0) process.exitCode = res.status || 1;
      return;
    }
    throw new TraceWikiError('USAGE', `unknown config subcommand: ${sub}`);
  }
  if (cmd === 'search') {
    const opts = buildSearchOptions(root, args, false);
    const res = searchWiki(opts);
    printSearchResults(res, asJson);
    return;
  }
  if (cmd === 'recall') {
    const opts = buildSearchOptions(root, args, true);
    const res = searchWiki(opts);
    printSearchResults(res, asJson);
    return;
  }
  if (cmd === 'get') {
    const id = requirePositional(args, 1, 'page-id');
    const res = getPage(root, id, { section: optString(options, 'section'), maxChars: optInt(options, 'max-chars', 12000) });
    if (asJson) { outJson(res); return; }
    out(`${res.title} (${res.page_id})`);
    out(`layer=${res.layer} type=${res.type} claim=${res.claim_type} freshness=${res.freshness.state} warnings=${res.warnings.join(',') || 'none'}`);
    out(`citation: ${res.citation} page_sha256=${res.page_sha256}`);
    out('---');
    out(res.excerpt);
    return;
  }
  if (cmd === 'context') {
    const opts = buildSearchOptions(root, args, false);
    const res = buildContext({
      ...opts,
      maxChars: optInt(options, 'max-chars', opts.layers && opts.layers.length === 1 && opts.layers[0] === 'memory' ? 6000 : 4000),
      includeHypothesis: optBool(options, 'include-hypothesis'),
    });
    if (asJson) { outJson(res); return; }
    out(res.text || 'No matching pages.');
    return;
  }
  if (cmd === 'remember') {
    const text = args.positionals.slice(1).join(' ').trim();
    if (!text) throw new TraceWikiError('USAGE', 'remember requires text');
    const proposal = rememberManual(root, {
      text,
      type: optString(options, 'type') || 'pitfall',
      title: optString(options, 'title'),
      project: optString(options, 'project'),
      projectId: optString(options, 'project-id'),
      aliases: optList(args, 'alias'),
      tags: optList(args, 'tag'),
    });
    if (asJson) { outJson({ proposal_id: proposal.proposal_id, operation_id: proposal.operation_id, status: proposal.status, target_page_id: proposal.target_page_id, revision: proposal.revision }); return; }
    out(`proposal ${proposal.proposal_id} created (status=pending, target=${proposal.target_page_id})`);
    out(`next: tracewiki review show ${proposal.proposal_id}; tracewiki review approve ${proposal.proposal_id}; tracewiki review apply ${proposal.proposal_id} --approval <approval-id>`);
    return;
  }
  if (cmd === 'ingest') {
    const files = args.positionals.slice(1);
    if (files.length === 0) throw new TraceWikiError('USAGE', 'ingest requires at least one file');
    const type = optString(options, 'type');
    if (!type) throw new TraceWikiError('USAGE', 'ingest requires --type concept|guide|entity|synthesis');
    const results: any[] = [];
    for (const file of files) {
      const p = ingestDocument(root, {
        file,
        type,
        title: optString(options, 'title'),
        slug: optString(options, 'slug'),
        scope: optString(options, 'scope'),
        project: optString(options, 'project'),
        projectId: optString(options, 'project-id'),
        aliases: optList(args, 'alias'),
        tags: optList(args, 'tag'),
      });
      results.push({ proposal_id: p.proposal_id, operation_id: p.operation_id, status: p.status, target_page_id: p.target_page_id, title: p.title, revision: p.revision });
    }
    if (asJson) { outJson(results.length === 1 ? results[0] : results); return; }
    for (const r of results) out(`proposal ${r.proposal_id} created (status=pending, target=${r.target_page_id})`);
    return;
  }
  if (cmd === 'review') { await cmdReview(root, args); return; }
  if (cmd === 'capture') { await cmdCapture(root, args); return; }
  if (cmd === 'wiki') { await cmdWiki(root, args); return; }
  if (cmd === 'run') { await cmdRun(root, args); return; }
  if (cmd === 'daemon') { await cmdDaemon(root, args); return; }
  if (cmd === 'pause') {
    const reason = optString(options, 'reason', 'manual pause') || 'manual pause';
    const st = setPaused(root, true, reason);
    if (asJson) outJson(st); else out(`paused: ${reason}`);
    return;
  }
  if (cmd === 'resume') {
    const st = setPaused(root, false, null);
    if (asJson) outJson(st); else out('resumed');
    return;
  }
  if (cmd === 'mcp') {
    const sub = args.positionals[1] || 'serve';
    if (sub !== 'serve') throw new TraceWikiError('USAGE', `unknown mcp subcommand: ${sub}`);
    const projectsRaw = optString(options, 'projects');
    const allowed = projectsRaw ? projectsRaw.split(',').map((s) => s.trim()).filter(Boolean) : null;
    await runMcpServer({ root, allowSource: optBool(options, 'allow-source'), allowedProjects: allowed });
    return;
  }
  if (cmd === 'privacy') {
    const sub = args.positionals[1];
    if (sub === 'scan') {
      const res = privacyScan(root, { includeRaw: !optBool(options, 'exclude-raw') });
      if (asJson) { outJson(res); return; }
      out(`privacy scan: files=${res.scanned_files} leaks=${res.leak_count} (private raw findings excluded from leaks)`);
      for (const f of res.findings) out(`- [${f.severity}/${f.area}] ${f.path}:${f.line} rule=${f.rule} hash=${f.hash}`);
      if (res.truncated) out(`... truncated; total leaks=${res.leak_count}`);
      return;
    }
    if (sub === 'erase') {
      const traceId = requirePositional(args, 2, 'trace-id');
      const res = eraseTraceEvidence(root, traceId, { privacy: true, rewriteHistory: optBool(options, 'rewrite-history') });
      if (asJson) outJson(res); else {
        out(`privacy erase ${traceId}: ok=${res.ok} history_residual=${res.history_residual} pages_marked=${res.pages_marked.length} blobs_deleted=${res.blobs_deleted} shared_affected=${res.shared_affected_traces.length}`);
        if (res.history_residual) out(`HISTORY_RESIDUAL commits: ${res.history_residual_commits.join(', ')}`);
      }
      if (res.history_residual) process.exitCode = 4;
      return;
    }
    throw new TraceWikiError('USAGE', `unknown privacy subcommand: ${sub}`);
  }
  if (cmd === 'trace') {
    const sub = args.positionals[1];
    if (sub === 'erase') {
      const traceId = requirePositional(args, 2, 'trace-id');
      const res = eraseTraceEvidence(root, traceId, { privacy: false, rewriteHistory: false });
      if (asJson) outJson(res); else out(`trace erase ${traceId}: deleted=${JSON.stringify(res.deleted)} pages_marked=${res.pages_marked.length} blobs_retained_shared=${res.blobs_retained_shared}`);
      return;
    }
    if (sub === 'retention') {
      const apply = optBool(options, 'apply');
      const res = applyRetention(root, { dryRun: !apply });
      if (asJson) outJson(res); else out(`retention ${apply ? 'applied' : 'dry-run'}: expired_traces=${res.expired_trace_ids.length} erased=${res.erased.length} pruned_proposals=${res.pruned_rejected_proposals.length}`);
      return;
    }
    throw new TraceWikiError('USAGE', `unknown trace subcommand: ${sub}`);
  }
  if (cmd === 'source' || cmd === 'evidence') {
    const sub = args.positionals[1];
    if (sub !== 'show') throw new TraceWikiError('USAGE', `${cmd} requires 'show <ref>'`);
    const ref = requirePositional(args, 2, 'source-ref');
    const res = sourceShow(root, ref, { maxChars: optInt(options, 'max-chars', 4000) });
    if (asJson) { outJson(res); return; }
    out(`${res.kind} ${res.event_id} trace=${res.trace_id} occurred_at=${res.occurred_at} redactions=${res.privacy.redactions.join(',') || 'none'}`);
    out(res.content);
    return;
  }
  if (cmd === 'budget') {
    const sub = args.positionals[1] || 'show';
    const cfg = loadConfig(root);
    if (sub === 'show') {
      const res = budgetStatus(root, cfg);
      if (asJson) outJson(res); else out(`budget: day=${res.daily_used}/${res.daily_limit} month=${res.monthly_used}/${res.monthly_limit} calls=${res.calls} unsettled=${res.unsettled_reservations} hard_limit_paused=${res.hard_limit_paused}`);
      return;
    }
    if (sub === 'reconcile') {
      const n = reconcileUnsettledReservations(root, cfg);
      if (asJson) outJson({ settled_unsettled: n }); else out(`settled ${n} unsettled reservation(s) at reserved upper bound`);
      return;
    }
    throw new TraceWikiError('USAGE', `unknown budget subcommand: ${sub}`);
  }
  if (cmd === 'report') {
    const sub = args.positionals[1] || 'show';
    if (sub !== 'show') throw new TraceWikiError('USAGE', 'report show <jobdir-or-candidate-id>');
    const id = requirePositional(args, 2, 'candidate-or-job');
    const reportsDir = path.join(root, '.tracewiki', 'reports');
    const files = fs.existsSync(reportsDir) ? fs.readdirSync(reportsDir).filter((f) => f.includes(id)) : [];
    if (files.length === 0) throw new TraceWikiError('NOT_FOUND', `report not found for ${id}`);
    const text = fs.readFileSync(path.join(reportsDir, files[0]), 'utf8');
    if (asJson) outJson({ file: files[0], content: text }); else out(text);
    return;
  }
  throw new TraceWikiError('USAGE', `unknown command: ${cmd}; run tracewiki help`);
}

function finishProcess(code: number): void {
  // Flush any queued stdout before forcing a clean exit; this avoids lingering
  // runtime handles (e.g. sqlite/native internals) keeping a short-lived CLI alive.
  const exitNow = () => process.exit(code);
  try {
    if (process.stdout.writableLength === 0 && process.stderr.writableLength === 0) {
      exitNow();
      return;
    }
    let done = false;
    const once = () => {
      if (done) return;
      done = true;
      exitNow();
    };
    const timer = setTimeout(once, 1000);
    process.stdout.once('drain', once);
    process.stderr.once('drain', once);
    // Do not keep the process alive solely for the fallback timer if a drain already fired.
    void timer;
  } catch {
    exitNow();
  }
}

main().then(() => {
  finishProcess(process.exitCode ?? 0);
}).catch((err: unknown) => {
  const e = asTraceWikiError(err);
  const rawArgs = process.argv.slice(2);
  const json = rawArgs.includes('--json');
  if (json) {
    process.stderr.write(JSON.stringify({ error: { code: e.code, message: e.message, details: e.details ?? undefined } }) + '\n');
  } else {
    process.stderr.write(`error [${e.code}]: ${e.message}\n`);
  }
  process.exit(e.exitCode || 1);
});

export { main };
