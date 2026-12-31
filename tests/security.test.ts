import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initHome, mustCli, runCli, tempDir, writeFixture, readJson, approveAndApply, fakeResponseFile, rememberApplied } from './harness.ts';
import { normalizeRelPath, safeResolve } from '../src/util/paths.ts';
import { commitFileSet } from '../src/wiki/transaction.ts';
import { TraceWikiError } from '../src/util/errors.ts';

test('path traversal and absolute/escape paths are rejected everywhere', (t) => {
  const home = initHome(t);
  assert.throws(() => normalizeRelPath('/etc/passwd'), /PATH_ESCAPE|unsafe|escapes/);
  assert.throws(() => normalizeRelPath('wiki/../../escape.md'), /PATH_ESCAPE|traversal|unsafe/);
  assert.throws(() => safeResolve(home, '../escape.md'), /PATH_ESCAPE|traversal|unsafe/);
  assert.throws(() => commitFileSet({
    root: home, operationId: 'op_escape_1', kind: 'test', actor: 'test',
    files: [{ path: 'wiki/../../escape.md', after: 'bad', mode: 0o644 }],
  }), (err: any) => err instanceof TraceWikiError && err.code === 'PATH_ESCAPE');
  assert.equal(fs.existsSync(path.join(path.dirname(home), 'escape.md')), false);
  // Proposal target page id cannot escape slug grammar.
  const p = mustCli(home, ['remember', 'legit note', '--type', 'pitfall', '--json']).json();
  const propFile = path.join(home, '.tracewiki/proposals', `${p.proposal_id}.json`);
  const prop = readJson(propFile);
  prop.target_page_id = 'pitfall:../evil';
  fs.writeFileSync(propFile, JSON.stringify(prop, null, 2));
  const bad = runCli(home, ['review', 'approve', p.proposal_id, '--yes']);
  assert.notEqual(bad.status, 0);
  // Tampering a pending proposal path after approve is rejected at apply.
  const p2 = mustCli(home, ['remember', 'legit note two', '--type', 'pitfall', '--json']).json();
  const appr = mustCli(home, ['review', 'approve', p2.proposal_id, '--yes', '--json']).json();
  const prop2File = path.join(home, '.tracewiki/proposals', `${p2.proposal_id}.json`);
  const prop2 = readJson(prop2File);
  prop2.files[0].path = 'wiki/../../escaped-page.md';
  fs.writeFileSync(prop2File, JSON.stringify(prop2, null, 2));
  const apply = runCli(home, ['review', 'apply', p2.proposal_id, '--approval', appr.approval_id, '--json']);
  assert.notEqual(apply.status, 0);
  assert.match(apply.stderr, /PATH_ESCAPE/);
  assert.equal(fs.existsSync(path.join(path.dirname(home), 'escaped-page.md')), false);
});

test('layer/type/source violations are rejected at ingest and remember boundaries', (t) => {
  const home = initHome(t);
  const src = tempDir(t, 'tracewiki-src-');
  const md = writeFixture(src, 'notes.md', '# Notes\n');
  const pdf = writeFixture(src, 'paper.pdf', 'not really a pdf');
  const r1 = runCli(home, ['remember', 'should be rejected', '--type', 'concept', '--json']);
  assert.notEqual(r1.status, 0);
  assert.match(r1.stderr, /LAYER_VIOLATION/);
  const r2 = runCli(home, ['ingest', md, '--type', 'pitfall', '--json']);
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /LAYER_VIOLATION/);
  const r3 = runCli(home, ['ingest', pdf, '--type', 'guide', '--json']);
  assert.notEqual(r3.status, 0);
  assert.match(r3.stderr, /USAGE/);
  // Tampered page content that changes layer to knowledge is rejected on apply.
  const p = mustCli(home, ['remember', 'memory page with tampered frontmatter', '--type', 'pitfall', '--json']).json();
  const propFile = path.join(home, '.tracewiki/proposals', `${p.proposal_id}.json`);
  const prop = readJson(propFile);
  const idx = prop.files.findIndex((f: any) => f.path === prop.files[0].path && f.path.includes('/memory/'));
  prop.files[idx].after = prop.files[idx].after.replace(/^layer: memory$/m, 'layer: knowledge');
  fs.writeFileSync(propFile, JSON.stringify(prop, null, 2));
  const appr = mustCli(home, ['review', 'approve', p.proposal_id, '--yes', '--json']).json();
  const apply = runCli(home, ['review', 'apply', p.proposal_id, '--approval', appr.approval_id]);
  assert.notEqual(apply.status, 0);
  assert.match(apply.stderr, /SCHEMA_INVALID|layer/);
});

test('approval is bound to exact proposal hash/revision/base files, single-use, unexpired, and cannot be forged', (t) => {
  const home = initHome(t);
  const p1 = mustCli(home, ['remember', 'approval bound content one', '--type', 'pitfall', '--json']).json();
  const p2 = mustCli(home, ['remember', 'approval bound content two', '--type', 'pitfall', '--json']).json();
  // Forged approval id.
  const forged = runCli(home, ['review', 'apply', p1.proposal_id, '--approval', 'appr_forged', '--json']);
  assert.notEqual(forged.status, 0);
  assert.match(forged.stderr, /APPROVAL_NOT_FOUND/);
  // Missing approval flag.
  assert.notEqual(runCli(home, ['review', 'apply', p1.proposal_id]).status, 0);
  // Approval for proposal 1 cannot apply proposal 2.
  const a1 = mustCli(home, ['review', 'approve', p1.proposal_id, '--yes', '--json']).json();
  const wrong = runCli(home, ['review', 'apply', p2.proposal_id, '--approval', a1.approval_id, '--json']);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /APPROVAL_MISMATCH/);
  // Expired approval.
  const a2 = mustCli(home, ['review', 'approve', p2.proposal_id, '--yes', '--json']).json();
  const a2Path = path.join(home, '.tracewiki/approvals', `${a2.approval_id}.json`);
  const a2Data = readJson(a2Path);
  a2Data.expires_at = '2020-01-01T00:00:00Z';
  fs.writeFileSync(a2Path, JSON.stringify(a2Data, null, 2));
  const expired = runCli(home, ['review', 'apply', p2.proposal_id, '--approval', a2.approval_id]);
  assert.notEqual(expired.status, 0);
  assert.match(expired.stderr, /APPROVAL_EXPIRED/);
  // Restore expiry, consume approval flag manually -> rejected.
  a2Data.expires_at = new Date(Date.now() + 60000).toISOString();
  a2Data.consumed = true;
  fs.writeFileSync(a2Path, JSON.stringify(a2Data, null, 2));
  const consumed = runCli(home, ['review', 'apply', p2.proposal_id, '--approval', a2.approval_id]);
  assert.notEqual(consumed.status, 0);
  assert.match(consumed.stderr, /APPROVAL_CONSUMED/);
  // Change proposal revision/hash after approval -> mismatch.
  a2Data.consumed = false;
  fs.writeFileSync(a2Path, JSON.stringify(a2Data, null, 2));
  const p2File = path.join(home, '.tracewiki/proposals', `${p2.proposal_id}.json`);
  const prop2 = readJson(p2File);
  prop2.revision += 1;
  fs.writeFileSync(p2File, JSON.stringify(prop2, null, 2));
  const mismatch = runCli(home, ['review', 'apply', p2.proposal_id, '--approval', a2.approval_id]);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /APPROVAL_MISMATCH/);
  // Valid p1 apply works once; approval becomes consumed and cannot be reused on another operation.
  const applied = mustCli(home, ['review', 'apply', p1.proposal_id, '--approval', a1.approval_id, '--json']).json();
  assert.equal(applied.applied, true);
  const a1After = readJson(path.join(home, '.tracewiki/approvals', `${a1.approval_id}.json`));
  assert.equal(a1After.consumed, true);
  // Hidden Unicode control characters are rejected.
  const p3 = mustCli(home, ['remember', 'hidden unicode note', '--type', 'pitfall', '--json']).json();
  const p3File = path.join(home, '.tracewiki/proposals', `${p3.proposal_id}.json`);
  const prop3 = readJson(p3File);
  const pageFileEntry = prop3.files.find((f: any) => f.path.includes('/pitfalls/'));
  pageFileEntry.after = pageFileEntry.after.replace(/^title: .*$/m, 'title: "bad\u202Etitle"');
  fs.writeFileSync(p3File, JSON.stringify(prop3, null, 2));
  const appr3 = mustCli(home, ['review', 'approve', p3.proposal_id, '--yes', '--json']).json();
  const apply3 = runCli(home, ['review', 'apply', p3.proposal_id, '--approval', appr3.approval_id]);
  assert.notEqual(apply3.status, 0);
  assert.match(apply3.stderr, /SCHEMA_INVALID/);
});

test('state.sqlite deletion rebuilds runtime projections without losing pages, overrides, budget ledger, or dedup', (t) => {
  const home = initHome(t);
  // Apply a page and an override persisted in wiki/governance.
  rememberApplied(home, 'state rebuild test page content', { type: 'decision', project: 'demo', title: 'State rebuild decision' });
  const ov = mustCli(home, ['wiki', 'override', 'decision:state-rebuild-decision', '--reason', 'keep this', '--json']).json();
  const ovFile = path.join(home, 'wiki/governance/overrides', `${ov.override_id}.json`);
  // Capture a pin trace and run once to create a proposal + budget usage.
  const src = tempDir(t, 'tracewiki-src-');
  const file = writeFixture(src, 'pin.jsonl', JSON.stringify({ type: 'user.message', session_id: 'ses_state_rebuild', timestamp: '2026-12-31T08:00:00Z', text: 'remember this: state rebuild sqlite lock' }) + '\n');
  const cap = mustCli(home, ['capture', 'import', file, '--agent', 'opencode', '--json']).json();
  const eventsFile = (() => {
    let found = '';
    const walk = (d: string) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (p.endsWith('.jsonl') && !found) found = p;
      }
    };
    walk(path.join(home, '.tracewiki/traces/events'));
    return found;
  })();
  const ev = JSON.parse(fs.readFileSync(eventsFile, 'utf8').trim());
  const resp = fakeResponseFile(t, {
    action: 'add', target_layer: 'memory', source_type: 'trace', page_type: 'pitfall',
    title: 'State rebuild trace note', content: 'state rebuild', limits: 'limits', claim_type: 'hypothesis',
    value: 0.8, confidence: 0.8, scores: { reusability: 0.8, novelty: 0.6, recurrence: 0.1, explicit_user_value: 0.8 },
    evidence: [{ ref: `trace:${cap.trace_id}#${ev.event_id}`, quote: 'remember this', role: 'observation' }],
    aliases: [], tags: [], reason: 'state rebuild',
  });
  const run1 = mustCli(home, ['run', '--once', '--json'], { env: { TRACEWIKI_FAKE_PROVIDER: '1', TRACEWIKI_FAKE_RESPONSE: resp } }).json();
  assert.equal(run1.llm_calls, 1);
  const budgetBefore = mustCli(home, ['budget', 'show', '--json']).json();
  assert.ok(budgetBefore.daily_used > 0);
  // Delete SQLite state (and sidecars).
  for (const suffix of ['', '-wal', '-shm']) {
    const f = path.join(home, '.tracewiki/state/state.sqlite' + suffix);
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
  // Markdown remains searchable without state.
  assert.equal(mustCli(home, ['search', 'state rebuild', '--json']).json().results.length, 1);
  // Capture state rebuilds events/sources from sealed manifests.
  const replay = mustCli(home, ['capture', 'replay', '--json']).json();
  assert.equal(replay.manifests, 1);
  assert.equal(mustCli(home, ['capture', 'status', '--json']).json().events, 1);
  // Budget ledger remains authoritative.
  const budgetAfter = mustCli(home, ['budget', 'show', '--json']).json();
  assert.equal(budgetAfter.daily_used, budgetBefore.daily_used);
  // Override file persists; lint reads it after state rebuild.
  assert.ok(fs.existsSync(ovFile));
  const lint = mustCli(home, ['wiki', 'lint', '--json']).json();
  assert.equal(lint.error_count, 0);
  // Re-running distill after state loss does not re-call model or duplicate proposals (outcome file idempotency).
  const run2 = mustCli(home, ['run', '--once', '--json'], { env: { TRACEWIKI_FAKE_PROVIDER: '1', TRACEWIKI_FAKE_RESPONSE: resp } }).json();
  assert.equal(run2.llm_calls, 0);
  assert.equal(run2.proposals_created, 0);
  assert.equal(mustCli(home, ['review', 'list', '--status', 'all', '--json']).json().filter((p: any) => p.target_page_id === 'pitfall:state-rebuild-trace-note').length, 1);
  // Reindex idempotent from Markdown.
  mustCli(home, ['wiki', 'reindex', '--json']);
  const r2 = mustCli(home, ['wiki', 'reindex', '--json']).json();
  assert.equal(r2.changed, 0);
});
