import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');

export function tempDir(t: TestContext, prefix = 'tracewiki-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

export function makeEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith('TRACEWIKI_FAKE') || k === 'TRACEWIKI_FAILPOINT' || k === 'TRACEWIKI_RETRY_DELAYS_MS' || k === 'TRACEWIKI_ROOT' || k === 'TRACEWIKI_HOME') {
      delete env[k];
    }
  }
  delete env.OPENCODE_API_KEY;
  delete env.TRACEWIKI_API_KEY;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

export interface CliResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  json: () => any;
}

export function runCli(home: string, args: string[], opts: { env?: Record<string, string | undefined>; input?: string; timeout?: number; noRoot?: boolean } = {}): CliResult {
  const fullArgs = opts.noRoot ? [CLI, ...args] : [CLI, ...args, '--root', home];
  const res = spawnSync(process.execPath, fullArgs, {
    encoding: 'utf8',
    env: makeEnv(opts.env),
    input: opts.input,
    timeout: opts.timeout ?? 30000,
    killSignal: 'SIGKILL',
  });
  return {
    status: res.status,
    signal: res.signal,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    json: () => JSON.parse(res.stdout),
  };
}

export function mustCli(home: string, args: string[], opts: { env?: Record<string, string | undefined>; input?: string } = {}): CliResult {
  const res = runCli(home, args, opts);
  if (res.status !== 0) {
    throw new Error(`command failed (${res.status}): tracewiki ${args.join(' ')}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  }
  return res;
}

export function initHome(t: TestContext, opts: { mode?: string; root?: string } = {}): string {
  const home = opts.root || tempDir(t);
  const args = ['init', '--json'];
  if (opts.mode) args.push('--mode', opts.mode);
  mustCli(home, args);
  return home;
}

export function approveAndApply(home: string, proposalId: string): any {
  const appr = mustCli(home, ['review', 'approve', proposalId, '--yes', '--json']).json();
  const applied = mustCli(home, ['review', 'apply', proposalId, '--approval', appr.approval_id, '--json']).json();
  return { approval: appr, applied };
}

export function rememberApplied(home: string, text: string, opts: { type?: string; project?: string; title?: string; tags?: string[] } = {}): any {
  const args = ['remember', text, '--type', opts.type || 'pitfall', '--json'];
  if (opts.project) args.push('--project', opts.project);
  if (opts.title) args.push('--title', opts.title);
  for (const tag of opts.tags || []) args.push('--tag', tag);
  const p = mustCli(home, args).json();
  approveAndApply(home, p.proposal_id);
  return p;
}

export function ingestApplied(home: string, file: string, type: string, extra: string[] = []): any {
  const p = mustCli(home, ['ingest', file, '--type', type, '--json', ...extra]).json();
  approveAndApply(home, p.proposal_id);
  return p;
}

export function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function writeFixture(dir: string, name: string, content: string): string {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

export function openCodeFixture(sessionId = 'ses_test_1', withSecret = false): string {
  const lines: any[] = [
    { type: 'session.start', session_id: sessionId, timestamp: '2026-12-31T08:00:00Z', reason: 'start' },
    { type: 'user.message', session_id: sessionId, timestamp: '2026-12-31T08:00:01Z', text: withSecret ? 'remember this: api_key=sk-supersecret1234567890 user alice@example.com phone 13800138000' : 'remember this: busy_timeout works for sqlite lock' },
    { type: 'assistant.message', session_id: sessionId, timestamp: '2026-12-31T08:00:02Z', text: 'I will inspect the failing test.' },
    { type: 'tool.call', session_id: sessionId, timestamp: '2026-12-31T08:00:03Z', call_id: 'call_1', tool: 'bash', arguments: { command: 'pytest -q' } },
    { type: 'tool.result', session_id: sessionId, timestamp: '2026-12-31T08:00:04Z', call_id: 'call_1', content: 'FAILED tests/test_db.py database is locked', exit_code: 1, result_complete: true, execution_kind: 'shell' },
    { type: 'file.change', session_id: sessionId, timestamp: '2026-12-31T08:00:05Z', path: 'src/db.py', operation: 'modify' },
    { type: 'tool.call', session_id: sessionId, timestamp: '2026-12-31T08:00:06Z', call_id: 'call_2', tool: 'bash', arguments: { command: 'pytest -q' } },
    { type: 'tool.result', session_id: sessionId, timestamp: '2026-12-31T08:00:07Z', call_id: 'call_2', content: '2 passed in 0.18s', exit_code: 0, result_complete: true, execution_kind: 'shell' },
    { type: 'session.end', session_id: sessionId, timestamp: '2026-12-31T08:05:00Z', reason: 'done' },
  ];
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

export function fakeResponseFile(t: TestContext, response: any, name = 'fake-response.json'): string {
  const dir = tempDir(t, 'tracewiki-fixture-');
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(response), 'utf8');
  return '@' + file;
}
