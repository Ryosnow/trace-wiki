import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initHome, mustCli, runCli, tempDir, writeFixture, rememberApplied, ingestApplied, readJson } from './harness.ts';

function runMcp(home: string, messages: any[], args: string[] = ['mcp', 'serve']): any[] {
  const input = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
  const res = runCli(home, args, { input });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.split('\n').filter((l) => l.trim());
  return lines.map((l) => JSON.parse(l));
}

test('MCP stdio server exposes read-only tools with protocol and shared search kernel', (t) => {
  const home = initHome(t);
  rememberApplied(home, '选择 SQLite WAL，因为并发读写测试通过。', { type: 'decision', project: 'tracewiki', title: 'SQLite WAL decision' });
  const docDir = tempDir(t, 'tracewiki-doc-');
  const doc = writeFixture(docDir, 'notes.md', '# SQLite Notes\n\nSQLite transactions use WAL. Busy timeout helps.\n');
  ingestApplied(home, doc, 'guide');
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1' }, capabilities: {} } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'wiki_search', arguments: { query: 'SQLite' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'wiki_recall', arguments: { query: 'SQLite' } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'wiki_get', arguments: { page_id: 'decision:sqlite-wal-decision' } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'wiki_context', arguments: { query: 'SQLite', max_chars: 2000 } } },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'wiki_status', arguments: {} } },
    { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'wiki_source', arguments: { ref: 'trace:nope#evt_nope' } } },
    { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'review_apply', arguments: { proposal_id: 'x' } } },
    { jsonrpc: '2.0', id: 10, method: 'ping', params: {} },
  ];
  const out = runMcp(home, messages);
  assert.equal(out.length, 10); // notification has no response
  const byId = new Map(out.map((m) => [m.id, m]));
  assert.equal(out[0].id, 1);
  assert.equal(byId.get(1).result.serverInfo.name, 'tracewiki');
  assert.ok(byId.get(1).result.capabilities.tools);
  const tools = byId.get(2).result.tools.map((x: any) => x.name).sort();
  assert.deepEqual(tools, ['wiki_context', 'wiki_get', 'wiki_recall', 'wiki_search', 'wiki_status']);
  assert.equal(tools.some((n: string) => /apply|write|raw|remember|approve|review/.test(n)), false);
  // wiki_search returns both layers.
  const search = byId.get(3).result.structuredContent;
  assert.equal(byId.get(3).result.isError, false);
  assert.equal(search.layer_counts.knowledge, 1);
  assert.equal(search.layer_counts.memory, 1);
  assert.ok(search.results.every((r: any) => r.path && r.page_sha256 && r.warnings));
  // wiki_recall only memory.
  const recall = byId.get(4).result.structuredContent;
  assert.equal(recall.results.length, 1);
  assert.equal(recall.results[0].layer, 'memory');
  // wiki_get includes metadata/warnings.
  const got = byId.get(5).result.structuredContent;
  assert.equal(got.page_id, 'decision:sqlite-wal-decision');
  assert.equal(got.layer, 'memory');
  assert.ok(got.citation.includes('#L'));
  // wiki_context excludes active hypothesis by default (knowledge guide is hypothesis), returns memory excerpt.
  const ctx = byId.get(6).result.structuredContent;
  assert.ok(ctx.results.some((r: any) => r.layer === 'memory'));
  assert.equal(ctx.results.some((r: any) => r.layer === 'knowledge'), false);
  assert.ok(ctx.text.includes('citation:'));
  assert.ok(ctx.snapshot_id.startsWith('sha256:'));
  // wiki_status.
  const status = byId.get(7).result.structuredContent;
  assert.equal(status.pages.memory, 1);
  assert.equal(status.pages.knowledge, 1);
  assert.equal(status.mode, 'review');
  // wiki_source disabled and write tool not found.
  assert.equal(byId.get(8).result.isError, true);
  assert.match(byId.get(8).result.content[0].text, /TOOL_DISABLED/);
  assert.equal(byId.get(9).result.isError, true);
  assert.match(byId.get(9).result.content[0].text, /TOOL_NOT_FOUND/);
  // ping.
  assert.deepEqual(byId.get(10).result, {});
});

test('MCP wiki_source when explicitly enabled returns only locally redacted normalized evidence', (t) => {
  const home = initHome(t);
  const src = tempDir(t, 'tracewiki-src-');
  const file = writeFixture(src, 'secret.jsonl', JSON.stringify({
    type: 'user.message', session_id: 'ses_mcp_secret', timestamp: '2026-12-31T08:00:00Z',
    text: 'remember this: api_key=sk-mcpcanary1234567890abcdef email secret@example.com',
  }) + '\n');
  const sum = mustCli(home, ['capture', 'import', file, '--agent', 'opencode', '--json']).json();
  const eventsDir = path.join(home, '.tracewiki/traces/events');
  let eventFile = '';
  const walk = (d: string) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (p.endsWith('.jsonl') && !eventFile) eventFile = p;
    }
  };
  walk(eventsDir);
  const ev = JSON.parse(fs.readFileSync(eventFile, 'utf8').trim());
  const ref = `trace:${sum.trace_id}#${ev.event_id}`;
  const out = runMcp(home, [
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wiki_source', arguments: { ref } } },
  ], ['mcp', 'serve', '--allow-source']);
  const tools = out[0].result.tools.map((x: any) => x.name);
  assert.ok(tools.includes('wiki_source'));
  const source = out[1].result.structuredContent;
  assert.equal(out[1].result.isError, false);
  assert.equal(source.event_id, ev.event_id);
  assert.ok(!JSON.stringify(source).includes('sk-mcpcanary1234567890abcdef'));
  assert.ok(!JSON.stringify(source).includes('secret@example.com'));
  assert.ok(source.privacy.redactions.length >= 2);
});

test('MCP rejects malformed JSON, unknown methods, and enforces allowed project filter', (t) => {
  const home = initHome(t);
  rememberApplied(home, '项目决策内容 alpha。', { type: 'decision', project: 'alpha', title: 'Alpha decision' });
  const res = runCli(home, ['mcp', 'serve', '--projects', 'beta'], {
    input: [
      'not json',
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'no/such/method', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'wiki_search', arguments: { query: 'alpha' } } }),
    ].join('\n') + '\n',
  });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  assert.equal(lines[0].error.code, -32700);
  assert.equal(lines[1].error.code, -32601);
  const search = lines[2].result.structuredContent;
  assert.equal(search.results.length, 0);
});
