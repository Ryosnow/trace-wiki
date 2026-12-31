import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CLI, initHome, mustCli, runCli, tempDir, writeFixture, readJson, approveAndApply, fakeResponseFile, makeEnv } from './harness.ts';

test('TRACEWIKI_HOME default root, config show/set, status and doctor basics', (t) => {
  const home = tempDir(t);
  const env = makeEnv({ TRACEWIKI_HOME: home });
  const init = spawnSync(process.execPath, [CLI, 'init', '--json'], { encoding: 'utf8', env });
  assert.equal(init.status, 0, init.stderr);
  assert.equal(JSON.parse(init.stdout).root, path.resolve(home));
  assert.ok(fs.existsSync(path.join(home, 'tracewiki.toml')));
  // config
  const cfgText = mustCli(home, ['config', 'show']).stdout;
  assert.match(cfgText, /\[policy\]/);
  assert.match(cfgText, /mode = "review"/);
  const set = mustCli(home, ['config', 'set', 'policy.mode', 'guarded-auto', '--json']).json();
  assert.equal(set.value, 'guarded-auto');
  assert.equal(mustCli(home, ['config', 'show', '--json']).json().policy.mode, 'guarded-auto');
  // MVP still enforces review proposals even if mode field differs; not silently auto-applied.
  const badMode = runCli(home, ['config', 'set', 'policy.mode', 'bogus']);
  assert.notEqual(badMode.status, 0);
  assert.match(badMode.stderr, /CONFIG_INVALID/);
  const badRaw = runCli(home, ['config', 'set', 'privacy.raw_mode', 'nonsense']);
  assert.notEqual(badRaw.status, 0);
  // status JSON shape.
  const status = mustCli(home, ['status', '--json']).json();
  for (const key of ['daemon', 'capture', 'paused', 'mode', 'model', 'pending_episodes', 'capture_gap_count', 'last_wiki_revision', 'pages', 'budget', 'review_pending', 'stale_pages', 'disputed_pages', 'quarantined']) {
    assert.ok(key in status, `missing status key ${key}`);
  }
  assert.equal(status.model, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(status.mode, 'guarded-auto');
  assert.deepEqual(status.pages, { knowledge: 0, memory: 0 });
  // pause/resume.
  mustCli(home, ['pause', '--reason', 'maintenance']);
  assert.equal(mustCli(home, ['status', '--json']).json().paused, true);
  mustCli(home, ['resume']);
  assert.equal(mustCli(home, ['status', '--json']).json().paused, false);
  // doctor.
  const doc = mustCli(home, ['doctor', '--json']).json();
  assert.equal(doc.ok, true, JSON.stringify(doc.checks));
  const names = doc.checks.map((c: any) => c.name);
  for (const n of ['node', 'ripgrep', 'config', 'state', 'journal', 'budget', 'privacy']) assert.ok(names.includes(n), `missing doctor check ${n}`);
  // doctor/status without init fail with config error.
  const empty = tempDir(t);
  const docMissing = runCli(empty, ['doctor', '--json']);
  assert.notEqual(docMissing.status, 0);
  assert.match(docMissing.stdout + docMissing.stderr, /CONFIG_MISSING/);
  const statusMissing = runCli(empty, ['status', '--json']);
  assert.notEqual(statusMissing.status, 0);
  // Unknown command.
  const unknown = runCli(home, ['no-such-command']);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /USAGE/);
});

test('source show returns redacted normalized evidence; missing event gives NOT_FOUND', (t) => {
  const home = initHome(t);
  const src = tempDir(t, 'tracewiki-src-');
  const file = writeFixture(src, 'secret.jsonl', JSON.stringify({
    type: 'user.message', session_id: 'ses_source_show', timestamp: '2026-12-31T08:00:00Z',
    text: 'remember this: api_key=sk-sourcecanary1234567890 email a@b.com',
  }) + '\n');
  const cap = mustCli(home, ['capture', 'import', file, '--agent', 'opencode', '--json']).json();
  let eventFile = '';
  const walk = (d: string) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (p.endsWith('.jsonl') && !eventFile) eventFile = p;
    }
  };
  walk(path.join(home, '.tracewiki/traces/events'));
  const ev = JSON.parse(fs.readFileSync(eventFile, 'utf8').trim());
  const ref = `trace:${cap.trace_id}#${ev.event_id}`;
  const source = mustCli(home, ['source', 'show', ref, '--json']).json();
  assert.equal(source.event_id, ev.event_id);
  assert.equal(source.kind, 'user.message');
  assert.equal(source.content.includes('sk-sourcecanary'), false);
  assert.equal(source.content.includes('a@b.com'), false);
  assert.match(source.content, /\[REDACTED:/);
  assert.ok(source.privacy.redactions.length >= 2);
  const badRef = runCli(home, ['source', 'show', `trace:${cap.trace_id}#evt_missing`, '--json']);
  assert.notEqual(badRef.status, 0);
  assert.match(badRef.stderr, /NOT_FOUND/);
  const badFormat = runCli(home, ['source', 'show', 'not-a-ref']);
  assert.notEqual(badFormat.status, 0);
  assert.match(badFormat.stderr, /USAGE/);
});

test('trace erase and retention command skeleton', (t) => {
  const home = initHome(t);
  const src = tempDir(t, 'tracewiki-src-');
  const file = writeFixture(src, 'old.jsonl', JSON.stringify({
    type: 'user.message', session_id: 'ses_retention', timestamp: '2020-01-01T00:00:00Z', text: 'remember this: old trace content',
  }) + '\n');
  const cap = mustCli(home, ['capture', 'import', file, '--agent', 'opencode', '--json']).json();
  // Apply a page depending on the trace.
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
    title: 'Old retention note', content: 'old content', limits: 'limits', claim_type: 'hypothesis',
    value: 0.8, confidence: 0.8, scores: { reusability: 0.8, novelty: 0.6, recurrence: 0.1, explicit_user_value: 0.8 },
    evidence: [{ ref: `trace:${cap.trace_id}#${ev.event_id}`, quote: 'remember this', role: 'observation' }],
    aliases: [], tags: [], reason: 'retention',
  });
  const run = mustCli(home, ['run', '--once', '--json'], { env: { TRACEWIKI_FAKE_PROVIDER: '1', TRACEWIKI_FAKE_RESPONSE: resp } }).json();
  approveAndApply(home, run.proposals[0].proposal_id);
  // Backdate manifest sealed_at to exceed 90d retention.
  const manifestDir = path.join(home, '.tracewiki/traces/manifests');
  const mfile = (() => {
    let found = '';
    const walk = (d: string) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (p.endsWith('.json') && !found) found = p;
      }
    };
    walk(manifestDir);
    return found;
  })();
  const manifest = readJson(mfile);
  manifest.sealed_at = '2020-01-01T00:00:00Z';
  fs.writeFileSync(mfile, JSON.stringify(manifest, null, 2));
  const dry = mustCli(home, ['trace', 'retention', '--json']).json();
  assert.equal(dry.dry_run, true);
  assert.ok(dry.expired_trace_ids.includes(cap.trace_id));
  assert.ok(fs.existsSync(mfile));
  const applied = mustCli(home, ['trace', 'retention', '--apply', '--json']).json();
  assert.equal(applied.dry_run, false);
  assert.ok(applied.erased.some((e: any) => e.trace_id === cap.trace_id));
  assert.equal(fs.existsSync(mfile), false);
  const page = mustCli(home, ['get', 'pitfall:old-retention-note', '--json']).json();
  assert.equal(page.metadata.status, 'needs_review');
  assert.ok(page.metadata.review_reasons.includes('source_erased'));
});
