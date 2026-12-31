import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  initHome, mustCli, runCli, tempDir, writeFixture, openCodeFixture, fakeResponseFile, approveAndApply, readJson,
} from './harness.ts';

function allFiles(home: string, sub: string): string[] {
  const base = path.join(home, sub);
  const out: string[] = [];
  if (!fs.existsSync(base)) return out;
  const walk = (d: string) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(base);
  return out;
}

function captureFixture(home: string, t: any, content: string, name = 'trace.jsonl'): any {
  const src = tempDir(t, 'tracewiki-src-');
  const file = writeFixture(src, name, content);
  return mustCli(home, ['capture', 'import', file, '--agent', 'opencode', '--json']).json();
}

function findEventsForTrace(home: string, traceId: string): any[] {
  const out: any[] = [];
  for (const f of allFiles(home, '.tracewiki/traces/events')) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const ev = JSON.parse(line);
      if (ev.trace_id === traceId) out.push(ev);
    }
  }
  return out;
}

function simpleTraceJsonl(session: string, text: string): string {
  return JSON.stringify({ type: 'user.message', session_id: session, timestamp: '2026-12-31T08:00:00Z', text: `remember this: ${text}` }) + '\n';
}

function distillAndApplyPage(home: string, t: any, traceId: string, title = 'Busy timeout trace observation'): any {
  const events = findEventsForTrace(home, traceId);
  const target = events.find((e) => e.kind === 'user.message' && e.payload.text.includes('remember this')) || events[0];
  const plan = {
    action: 'add', target_layer: 'memory', source_type: 'trace', page_type: 'pitfall',
    title, content: 'Observed busy timeout pattern in trace.',
    limits: 'single trace', claim_type: 'hypothesis', value: 0.8, confidence: 0.8,
    scores: { reusability: 0.8, novelty: 0.7, recurrence: 0.2, explicit_user_value: 0.8 },
    evidence: [{ ref: `trace:${traceId}#${target.event_id}`, quote: 'remember this', role: 'observation' }],
    aliases: [], tags: ['sqlite'], reason: 'trace evidence',
  };
  const resp = fakeResponseFile(t, plan);
  const res = mustCli(home, ['run', '--once', '--json'], { env: { TRACEWIKI_FAKE_PROVIDER: '1', TRACEWIKI_FAKE_RESPONSE: resp } }).json();
  assert.equal(res.proposals_created, 1, JSON.stringify(res));
  approveAndApply(home, res.proposals[0].proposal_id);
  return res.proposals[0];
}

test('privacy scan reports leaks without printing secret values, raw is classified as private', (t) => {
  const home = initHome(t);
  const secret = 'sk-leakcanary1234567890abcdef';
  captureFixture(home, t, openCodeFixture('ses_scan', true));
  // A manual unredacted file in wiki is a leak.
  fs.writeFileSync(path.join(home, 'wiki/memory/pitfalls/leak-page.md'), `api_key=${secret}\n`);
  const scan = mustCli(home, ['privacy', 'scan', '--json']).json();
  assert.ok(scan.leak_count >= 1);
  assert.equal(JSON.stringify(scan).includes(secret), false);
  const leak = scan.findings.find((f: any) => f.path === 'wiki/memory/pitfalls/leak-page.md');
  assert.ok(leak);
  assert.equal(leak.area, 'wiki');
  assert.ok(leak.hash.length >= 8);
  // Raw private findings are counted by area but not treated as leaks.
  const text = mustCli(home, ['privacy', 'scan']).stdout;
  assert.equal(text.includes(secret), false);
  assert.match(text, /privacy scan:/);
});

test('trace erase deletes evidence, preserves shared blobs, and marks dependent pages source_erased', (t) => {
  const home = initHome(t);
  const trace = captureFixture(home, t, simpleTraceJsonl('ses_erase_1', 'api_key=sk-supersecret1234567890 busy timeout works'));
  const proposal = distillAndApplyPage(home, t, trace.trace_id);
  const pageFile = path.join(home, 'wiki/memory/pitfalls/busy-timeout-trace-observation.md');
  assert.ok(fs.existsSync(pageFile));
  const rawBefore = allFiles(home, '.tracewiki/traces/raw');
  assert.equal(rawBefore.length, 1);
  const res = mustCli(home, ['trace', 'erase', trace.trace_id, '--json']).json();
  assert.equal(res.mode, 'trace_erase');
  assert.equal(res.deleted.raw, 1);
  assert.equal(res.deleted.events, 1);
  assert.equal(res.deleted.manifests, 1);
  assert.deepEqual(res.pages_marked, [proposal.target_page_id]);
  // Trace artifacts gone.
  assert.equal(allFiles(home, '.tracewiki/traces/raw').length, 0);
  assert.equal(allFiles(home, '.tracewiki/traces/events').length, 0);
  assert.equal(allFiles(home, '.tracewiki/traces/manifests').length, 0);
  // Page kept but needs_review + source_erased; trace id scrubbed from wiki page.
  const pageText = fs.readFileSync(pageFile, 'utf8');
  assert.ok(!pageText.includes(trace.trace_id));
  assert.match(pageText, /^status: needs_review$/m);
  assert.match(pageText, /- source_erased/);
  assert.match(pageText, /\[SOURCE_ERASED\]/);
  // Default search excludes it; include-stale shows warning.
  assert.equal(mustCli(home, ['search', 'Busy timeout', '--json']).json().results.length, 0);
  const stale = mustCli(home, ['search', 'Busy timeout', '--include-stale', '--json']).json();
  assert.equal(stale.results.length, 1);
  assert.ok(stale.results[0].warnings.includes('SOURCE_ERASED'));
  assert.equal(mustCli(home, ['capture', 'status', '--json']).json().events, 0);

  // Shared blob: two traces with identical long content share one blob; trace erase keeps it for the other trace.
  const home2 = initHome(t);
  const huge = 'X'.repeat(70000) + ' shared blob middle ' + 'Y'.repeat(1000);
  const jsonl = (session: string) => JSON.stringify({ type: 'user.message', session_id: session, timestamp: '2026-12-31T09:00:00Z', text: huge }) + '\n';
  const a = captureFixture(home2, t, jsonl('ses_shared_a'), 'a.jsonl');
  const b = captureFixture(home2, t, jsonl('ses_shared_b'), 'b.jsonl');
  assert.notEqual(a.trace_id, b.trace_id);
  assert.equal(allFiles(home2, '.tracewiki/traces/blobs').length, 1);
  const eraseA = mustCli(home2, ['trace', 'erase', a.trace_id, '--json']).json();
  assert.equal(eraseA.blobs_deleted, 0);
  assert.equal(eraseA.blobs_retained_shared, 1);
  assert.equal(allFiles(home2, '.tracewiki/traces/blobs').length, 1);
  const bManifests = allFiles(home2, '.tracewiki/traces/manifests').map((f) => readJson(f));
  assert.equal(bManifests.length, 1);
  assert.equal(bManifests[0].trace_id, b.trace_id);
  assert.equal(bManifests[0].blobs.length, 1);
  // Second trace erase now removes the unshared blob.
  const eraseB = mustCli(home2, ['trace', 'erase', b.trace_id, '--json']).json();
  assert.equal(eraseB.blobs_deleted, 1);
  assert.equal(allFiles(home2, '.tracewiki/traces/blobs').length, 0);
});

test('privacy erase removes trace, shared blobs, dependent page content and reports HISTORY_RESIDUAL unless rewritten', (t) => {
  const home = initHome(t);
  const secret = 'sk-privacycanary1234567890abcdef';
  // Include a secret in raw; normalized event is redacted.
  const content = simpleTraceJsonl('ses_priv_1', `api_key=${secret}`);
  const trace = captureFixture(home, t, content);
  const proposal = distillAndApplyPage(home, t, trace.trace_id);
  const pageFile = path.join(home, 'wiki/memory/pitfalls/busy-timeout-trace-observation.md');
  // Simulate copied sensitive value in page (as if a human quote included it).
  fs.writeFileSync(pageFile, fs.readFileSync(pageFile, 'utf8') + `\nleaked ${secret}\n`);
  const res = runCli(home, ['privacy', 'erase', trace.trace_id, '--json']);
  assert.equal(res.status, 4);
  const body = res.json();
  assert.equal(body.history_residual, true);
  assert.equal(body.ok, false);
  assert.equal(body.deleted.raw, 1);
  assert.equal(body.deleted.events, 1);
  assert.equal(body.deleted.manifests, 1);
  assert.equal(body.blobs_deleted, 0);
  assert.equal(allFiles(home, '.tracewiki/traces/raw').length, 0);
  assert.equal(allFiles(home, '.tracewiki/traces/blobs').length, 0);
  const pageText = fs.readFileSync(pageFile, 'utf8');
  assert.equal(pageText.includes(secret), false);
  assert.equal(pageText.includes(trace.trace_id), false);
  assert.match(pageText, /^status: needs_review$/m);
  assert.match(pageText, /- source_erased/);
  assert.match(pageText, /\[SOURCE_ERASED\]/);
  // Tombstone contains only a hash, not the trace id or secret.
  const tomb = readJson(path.join(home, '.tracewiki/tombstones', `${trace.trace_id}.json`));
  assert.equal(JSON.stringify(tomb).includes(secret), false);
  assert.equal(tomb.trace_hash.length, 12);

  // Fresh home: rewrite-history clears residual commits.
  const home2 = initHome(t);
  const trace2 = captureFixture(home2, t, content.replace(/ses_priv_1/g, 'ses_priv_2'));
  distillAndApplyPage(home2, t, trace2.trace_id);
  // Note: no blob in this fixture; history rewrite covers trace id and raw secret tokens.
  const res2 = runCli(home2, ['privacy', 'erase', trace2.trace_id, '--rewrite-history', '--json']);
  assert.equal(res2.status, 0, res2.stderr + res2.stdout);
  const body2 = res2.json();
  assert.equal(body2.history_residual, false);
  assert.equal(body2.history_rewritten, true);
  // The old trace id should no longer be reachable in git log pickaxe.
  let logOut = '';
  try {
    logOut = execFileSync('git', ['-C', home2, 'log', '--all', '--format=%H', '-S', trace2.trace_id, '--', '.'], { encoding: 'utf8' });
  } catch { logOut = ''; }
  assert.equal(logOut.trim(), '');
});

test('privacy erase deletes shared blob even when referenced by another trace and flags affected pages', (t) => {
  const home = initHome(t);
  const huge = 'Z'.repeat(70000) + ' shared privacy blob ' + 'Q'.repeat(1000);
  const jsonl = (session: string) => [
    JSON.stringify({ type: 'user.message', session_id: session, timestamp: '2026-12-31T09:00:00Z', text: `remember this: ${huge}` }),
  ].join('\n') + '\n';
  const a = captureFixture(home, t, jsonl('ses_sha_a'), 'a.jsonl');
  const pageA = distillAndApplyPage(home, t, a.trace_id, 'Alpha trace note');
  const b = captureFixture(home, t, jsonl('ses_sha_b'), 'b.jsonl');
  const pageB = distillAndApplyPage(home, t, b.trace_id, 'Beta trace note');
  assert.equal(allFiles(home, '.tracewiki/traces/blobs').length, 1);
  const resA = runCli(home, ['privacy', 'erase', a.trace_id, '--json']).json();
  assert.equal(resA.blobs_deleted, 1);
  assert.ok(resA.shared_affected_traces.includes(b.trace_id));
  assert.equal(allFiles(home, '.tracewiki/traces/blobs').length, 0);
  assert.ok(resA.pages_marked.includes(pageA.target_page_id));
  assert.ok(resA.pages_marked.includes(pageB.target_page_id));
  // Both pages reviewed/scrubbed; B's manifest/events still exist but the shared blob is gone.
  for (const pid of [pageA.target_page_id, pageB.target_page_id]) {
    const got = mustCli(home, ['get', pid, '--json']).json();
    assert.equal(got.metadata.status, 'needs_review');
    assert.ok(got.metadata.review_reasons.includes('source_erased'));
  }
});
