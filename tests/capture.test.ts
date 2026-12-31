import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initHome, mustCli, runCli, tempDir, writeFixture, openCodeFixture, readJson } from './harness.ts';

function readEvents(home: string): any[] {
  const base = path.join(home, '.tracewiki/traces/events');
  const out: any[] = [];
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (p.endsWith('.jsonl')) {
        for (const line of fs.readFileSync(p, 'utf8').split('\n')) if (line.trim()) out.push(JSON.parse(line));
      }
    }
  };
  walk(base);
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

function allTextFiles(home: string, sub: string): string[] {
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

test('OpenCode JSONL adapter: normalize, redact, blob, permissions, idempotent incremental replay', (t) => {
  const home = initHome(t);
  const src = tempDir(t, 'tracewiki-src-');
  const file = writeFixture(src, 'opencode.jsonl', openCodeFixture('ses_oc_1', true));
  const sum = mustCli(home, ['capture', 'import', file, '--agent', 'opencode', '--json']).json();
  assert.equal(sum.status, 'captured');
  assert.equal(sum.event_count, 9);
  assert.equal(sum.new_events, 9);
  assert.equal(sum.generation, 1);
  const events = readEvents(home);
  assert.equal(events.length, 9);
  assert.deepEqual(events.map((e) => e.kind), [
    'session.start', 'user.message', 'assistant.message', 'tool.call', 'tool.result',
    'file.change', 'tool.call', 'tool.result', 'session.end',
  ]);
  const userMsg = events.find((e) => e.kind === 'user.message')!;
  assert.ok(userMsg.privacy.redactions.includes('EMAIL'));
  assert.ok(userMsg.privacy.redactions.includes('PHONE'));
  assert.ok(userMsg.privacy.redactions.some((r: string) => r === 'API_KEY_PREFIX' || r === 'GENERIC_API_KEY'));
  assert.ok(!JSON.stringify(events).includes('sk-supersecret1234567890'));
  assert.ok(!JSON.stringify(events).includes('alice@example.com'));
  assert.ok(!JSON.stringify(events).includes('13800138000'));
  assert.match(userMsg.payload.text, /\[REDACTED:/);
  assert.equal(userMsg.schema_version, '1.1');
  assert.ok(userMsg.event_id.startsWith('evt_'));
  assert.equal(userMsg.origin.kind, 'native');
  assert.equal(userMsg.native_session_id.startsWith('ns_'), true);
  const err = events.find((e) => e.kind === 'tool.result' && e.payload.exit_code === 1)!;
  assert.equal(err.payload.status, 'error');
  assert.equal(err.payload.result_complete, true);
  // Raw file retains original private data, 0600, inside 0700 dir.
  const rawFiles = allTextFiles(home, '.tracewiki/traces/raw');
  assert.equal(rawFiles.length, 1);
  const rawText = fs.readFileSync(rawFiles[0], 'utf8');
  assert.ok(rawText.includes('sk-supersecret1234567890'));
  assert.equal(fs.statSync(rawFiles[0]).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(home, '.tracewiki/traces')).mode & 0o777, 0o700);
  for (const f of allTextFiles(home, '.tracewiki/traces/events')) assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  for (const f of allTextFiles(home, '.tracewiki/traces/manifests')) assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  // Re-import same file -> no-op (no duplicate events / new manifest).
  const again = mustCli(home, ['capture', 'import', file, '--agent', 'opencode', '--json']).json();
  assert.equal(again.status, 'noop');
  assert.equal(again.event_count, 0);
  assert.equal(mustCli(home, ['capture', 'status', '--json']).json().manifests, 1);
  // Delete state.sqlite and rebuild from sealed manifests.
  for (const suffix of ['', '-wal', '-shm']) {
    const f = path.join(home, '.tracewiki/state/state.sqlite' + suffix);
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
  const replay = mustCli(home, ['capture', 'replay', '--json']).json();
  assert.equal(replay.manifests, 1);
  assert.equal(replay.events >= 9, true);
  const status = mustCli(home, ['capture', 'status', '--json']).json();
  assert.equal(status.events, 9);
  assert.equal(status.sources, 1);
  // After rebuild cursor is restored; re-import remains no-op.
  assert.equal(mustCli(home, ['capture', 'import', file, '--agent', 'opencode', '--json']).json().status, 'noop');
});

test('Claude Code and Codex adapters normalize common local JSONL shapes and exclude reasoning', (t) => {
  const home = initHome(t);
  const src = tempDir(t, 'tracewiki-src-');
  const claude = writeFixture(src, 'claude.jsonl', [
    JSON.stringify({ type: 'user', uuid: 'u1', sessionId: 'claude-ses-1', timestamp: '2026-12-31T09:00:00Z', message: { role: 'user', content: 'Please run the tests' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', sessionId: 'claude-ses-1', timestamp: '2026-12-31T09:00:01Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden reasoning canary' }, { type: 'text', text: 'Running tests now' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }], usage: { input_tokens: 12, output_tokens: 7 } } }),
    JSON.stringify({ type: 'user', uuid: 'u2', sessionId: 'claude-ses-1', timestamp: '2026-12-31T09:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '2 passed', is_error: false }] } }),
  ].join('\n') + '\n');
  const csum = mustCli(home, ['capture', 'import', claude, '--agent', 'claude-code', '--json']).json();
  assert.equal(csum.event_count, 5);
  const claudeEvents = readEvents(home).filter((e) => e.agent === 'claude-code');
  assert.deepEqual(claudeEvents.map((e) => e.kind), ['user.message', 'assistant.message', 'tool.call', 'usage', 'tool.result']);
  const call = claudeEvents.find((e) => e.kind === 'tool.call')!;
  assert.equal(call.payload.call_id, 'toolu_1');
  assert.equal(call.payload.tool, 'Bash');
  assert.equal(call.payload.arguments.command, 'npm test');
  const result = claudeEvents.find((e) => e.kind === 'tool.result')!;
  assert.equal(result.payload.call_id, 'toolu_1');
  assert.equal(result.payload.status, 'success');
  assert.equal(result.payload.content, '2 passed');
  assert.ok(!JSON.stringify(claudeEvents).includes('hidden reasoning canary'));
  assert.ok(fs.readFileSync(allTextFiles(home, '.tracewiki/traces/raw').find((f) => f.includes('claude-code'))!, 'utf8').includes('hidden reasoning canary'));

  const codex = writeFixture(src, 'codex.jsonl', [
    JSON.stringify({ timestamp: '2026-12-31T09:10:00Z', type: 'session_meta', payload: { id: 'codex-ses-1', cwd: '/tmp/demo', cli_version: '0.2.0' } }),
    JSON.stringify({ timestamp: '2026-12-31T09:10:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the bug' }] } }),
    JSON.stringify({ timestamp: '2026-12-31T09:10:02Z', type: 'response_item', payload: { type: 'function_call', call_id: 'call_c1', name: 'shell', arguments: '{"command":"pytest -q"}' } }),
    JSON.stringify({ timestamp: '2026-12-31T09:10:03Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_c1', output: '{"exit_code":1,"output":"FAILED"}' } }),
    JSON.stringify({ timestamp: '2026-12-31T09:10:04Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'hidden codex reasoning' }] } }),
    JSON.stringify({ timestamp: '2026-12-31T09:10:05Z', type: 'unknown_event', payload: { secret_payload_canary: 'should not enter events' } }),
  ].join('\n') + '\n');
  const xsum = mustCli(home, ['capture', 'import', codex, '--agent', 'codex', '--json']).json();
  assert.equal(xsum.event_count, 5);
  const codexEvents = readEvents(home).filter((e) => e.agent === 'codex');
  assert.deepEqual(codexEvents.map((e) => e.kind), ['session.start', 'user.message', 'tool.call', 'tool.result', 'marker']);
  const xres = codexEvents.find((e) => e.kind === 'tool.result')!;
  assert.equal(xres.payload.exit_code, 1);
  assert.equal(xres.payload.status, 'error');
  assert.equal(xres.payload.content, 'FAILED');
  assert.ok(!JSON.stringify(codexEvents).includes('hidden codex reasoning'));
  assert.ok(!JSON.stringify(codexEvents).includes('secret_payload_canary'));
  assert.equal(codexEvents.find((e) => e.kind === 'marker')!.payload.name, 'codex.unknown_event');
});

test('half-line tolerance, malformed line gaps, truncate generation, blob externalization and redacted raw mode', (t) => {
  const home = initHome(t);
  const src = tempDir(t, 'tracewiki-src-');
  const lines = openCodeFixture('ses_oc_2').trim().split('\n');
  const file = path.join(src, 'stream.jsonl');
  // Write first 3 complete lines plus an incomplete 4th line.
  fs.writeFileSync(file, lines.slice(0, 3).join('\n') + '\n' + lines[3].slice(0, 30));
  const first = mustCli(home, ['capture', 'import', file, '--agent', 'opencode', '--json']).json();
  assert.equal(first.record_count, 3);
  assert.equal(first.status, 'captured');
  // Complete the half line and append the rest; malformed complete line should be skipped with a gap.
  fs.appendFileSync(file, lines[3].slice(30) + '\n' + '{not valid json}\n' + lines.slice(4).join('\n') + '\n');
  const second = mustCli(home, ['capture', 'import', file, '--agent', 'opencode', '--json']).json();
  assert.equal(second.malformed_lines, 1);
  assert.equal(second.record_count, 7);
  assert.equal(second.event_count, 6);
  assert.equal(second.status, 'captured_with_malformed_lines');
  assert.equal(mustCli(home, ['capture', 'status', '--json']).json().capture_gap_count, 1);
  assert.equal(readEvents(home).length, 9);
  // Truncate same path and write a new session with same session_id -> new generation, not lost.
  const newLines = [
    JSON.stringify({ type: 'user.message', session_id: 'ses_oc_2', timestamp: '2026-12-31T10:00:00Z', text: 'new generation message' }),
  ].join('\n') + '\n';
  fs.writeFileSync(file, newLines);
  const third = mustCli(home, ['capture', 'import', file, '--agent', 'opencode', '--json']).json();
  assert.equal(third.generation, 2);
  assert.equal(third.event_count, 1);
  assert.equal(readEvents(home).length, 10);
  assert.equal(mustCli(home, ['capture', 'status', '--json']).json().source_list.length, 2);

  // Blob externalization: secret in the middle is redacted before blob persistence.
  const secret = 'sk-middlecanary1234567890abcdef';
  const huge = 'A'.repeat(40000) + `\napi_key=${secret}\n` + 'B'.repeat(40000);
  const blobFile = writeFixture(src, 'huge.jsonl', JSON.stringify({ type: 'user.message', session_id: 'ses_blob', timestamp: '2026-12-31T11:00:00Z', text: huge }) + '\n');
  const bsum = mustCli(home, ['capture', 'import', blobFile, '--agent', 'opencode', '--json']).json();
  assert.equal(bsum.event_count, 1);
  const blobEvents = readEvents(home).filter((e) => e.agent === 'opencode' && e.trace_id === bsum.trace_id);
  const ev = blobEvents[0];
  assert.equal(ev.payload.truncated, true);
  assert.ok(ev.payload.text.includes('TRUNCATED'));
  assert.ok(ev.payload.text.length < huge.length);
  assert.ok(!JSON.stringify(ev).includes(secret));
  const blobs = allTextFiles(home, '.tracewiki/traces/blobs');
  assert.equal(blobs.length, 1);
  assert.equal(fs.statSync(blobs[0]).mode & 0o777, 0o600);
  const blobText = fs.readFileSync(blobs[0], 'utf8');
  assert.ok(blobText.includes('[REDACTED:'));
  assert.ok(!blobText.includes(secret));
  assert.equal(blobs[0].endsWith(ev.payload.blob_sha256), true);

  // raw_mode=redacted keeps raw copy but redacts secrets before writing.
  mustCli(home, ['config', 'set', 'privacy.raw_mode', 'redacted']);
  const redFile = writeFixture(src, 'redraw.jsonl', JSON.stringify({ type: 'user.message', session_id: 'ses_red', timestamp: '2026-12-31T12:00:00Z', text: `email bob@example.com token=supersecrettoken123` }) + '\n');
  const rsum = mustCli(home, ['capture', 'import', redFile, '--agent', 'opencode', '--json']).json();
  const rawForRed = allTextFiles(home, '.tracewiki/traces/raw').find((f) => f.includes('opencode') && fs.readFileSync(f, 'utf8').includes('bob@example.com') === false && fs.readFileSync(f, 'utf8').includes('[REDACTED:'));
  assert.ok(rawForRed);
  const rawRedText = fs.readFileSync(rawForRed!, 'utf8');
  assert.ok(!rawRedText.includes('bob@example.com'));
  assert.ok(!rawRedText.includes('supersecrettoken123'));
  assert.ok(fs.existsSync(path.join(home, '.tracewiki/traces/manifests')));
});

test('capture collect discovers configured JSONL paths and reports missing/malformed safely', (t) => {
  const home = initHome(t);
  const src = tempDir(t, 'tracewiki-src-');
  const sessionDir = path.join(src, 'projects', 'demo');
  fs.mkdirSync(sessionDir, { recursive: true });
  const f = path.join(sessionDir, 'sess.jsonl');
  fs.writeFileSync(f, openCodeFixture('ses_collect_1'));
  mustCli(home, ['config', 'set', 'capture.opencode_paths', JSON.stringify([src])]);
  mustCli(home, ['config', 'set', 'capture.claude_code_paths', JSON.stringify([])]);
  mustCli(home, ['config', 'set', 'capture.codex_paths', JSON.stringify([])]);
  const res = mustCli(home, ['capture', 'collect', '--json']).json();
  assert.equal(res.files, 1);
  assert.equal(res.captured.length, 1);
  assert.equal(res.captured[0].agent, 'opencode');
  assert.equal(res.captured[0].event_count, 9);
  assert.equal(res.errors.length, 0);
  // Import of a missing file gives a readable error code, not a crash.
  const missing = runCli(home, ['capture', 'import', path.join(src, 'missing.jsonl'), '--agent', 'opencode', '--json']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /CAPTURE_SOURCE_MISSING/);
});
