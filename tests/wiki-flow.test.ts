import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  initHome, mustCli, runCli, tempDir, writeFixture, approveAndApply, rememberApplied, ingestApplied, readJson,
} from './harness.ts';
import { sha256Hex } from '../src/util/ids.ts';
import { SLUG_RE, slugify } from '../src/wiki/schema.ts';

test('M1: remember creates proposal; approve/apply writes memory; search/recall/get/context obey layer and freshness rules', (t) => {
  const home = initHome(t);
  const p = mustCli(home, ['remember', '选择 SQLite WAL；放弃共享全局锁，因为写压测未通过。', '--type', 'decision', '--project', 'tracewiki', '--json']).json();
  assert.equal(p.status, 'pending');
  assert.equal(p.target_page_id, 'decision:sqlite-wal');
  // Proposal is not visible in wiki before apply.
  assert.equal(mustCli(home, ['search', 'WAL', '--json']).json().results.length, 0);
  const appr = mustCli(home, ['review', 'approve', p.proposal_id, '--yes', '--json']).json();
  assert.ok(appr.approval_id.startsWith('appr_'));
  const applied = mustCli(home, ['review', 'apply', p.proposal_id, '--approval', appr.approval_id, '--json']).json();
  assert.equal(applied.applied, true);
  // Approval is single use; re-applying returns already applied and does not duplicate log.
  const again = mustCli(home, ['review', 'apply', p.proposal_id, '--approval', appr.approval_id, '--json']).json();
  assert.equal(again.already_applied, true);
  const log = fs.readFileSync(path.join(home, 'wiki/log.md'), 'utf8');
  assert.equal((log.match(new RegExp(p.operation_id, 'g')) || []).length, 1);
  // Page exists with proper frontmatter.
  const page = mustCli(home, ['get', 'decision:sqlite-wal', '--json']).json();
  assert.equal(page.layer, 'memory');
  assert.equal(page.claim_type, 'decision');
  assert.equal(page.freshness.state, 'fresh');
  assert.equal(page.metadata.approved_by, 'user:local');
  assert.equal(page.metadata.approval_id, appr.approval_id);
  assert.ok(page.metadata.sources[0].ref.startsWith('manual:op_'));
  assert.ok(fs.existsSync(path.join(home, '.tracewiki/manual', `${p.operation_id}.json`)));
  // search default both layers, recall memory only.
  const s = mustCli(home, ['search', 'WAL', '--json']).json();
  assert.equal(s.results.length, 1);
  assert.equal(s.results[0].layer, 'memory');
  assert.equal(s.results[0].citation.includes('#L'), true);
  assert.ok(s.results[0].page_sha256.length === 64);
  const r = mustCli(home, ['recall', 'WAL', '--project', 'tracewiki', '--json']).json();
  assert.equal(r.results.length, 1);
  // recall cannot switch to knowledge.
  const bad = runCli(home, ['recall', 'WAL', '--knowledge', '--json']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /LAYER_VIOLATION/);
  const badLayer = runCli(home, ['recall', 'WAL', '--layer', 'knowledge']);
  assert.notEqual(badLayer.status, 0);
  // get section + unknown section error.
  const sec = mustCli(home, ['get', 'decision:sqlite-wal', '--section', '决定', '--json']).json();
  assert.match(sec.excerpt, /## 决定/);
  assert.match(sec.citation, /#L\d+-L\d+/);
  assert.notEqual(runCli(home, ['get', 'decision:sqlite-wal', '--section', '不存在']).status, 0);
});

test('M1: ingest knowledge is hypothesis; default search excludes stale/disputed/deprecated and context excludes hypothesis', (t) => {
  const home = initHome(t);
  const docDir = tempDir(t, 'tracewiki-doc-');
  const doc = writeFixture(docDir, 'sqlite-notes.md', '# SQLite Notes\n\nSQLite transactions use a write-ahead log for concurrency. Busy timeout helps.\n\n## 步骤\n1. Enable WAL.\n2. Set busy_timeout.\n');
  const p = mustCli(home, ['ingest', doc, '--type', 'guide', '--tag', 'sqlite', '--tag', 'retry', '--json']).json();
  assert.equal(p.status, 'pending');
  approveAndApply(home, p.proposal_id);
  const pageFile = path.join(home, 'wiki/knowledge/guides/sqlite-notes.md');
  assert.ok(fs.existsSync(pageFile));
  // Document private copy exists.
  const docDirs = fs.readdirSync(path.join(home, '.tracewiki/documents'));
  assert.equal(docDirs.length, 1);
  assert.ok(fs.existsSync(path.join(home, '.tracewiki/documents', docDirs[0], 'content')));
  // Search default includes active hypothesis with warning.
  const s = mustCli(home, ['search', 'SQLite transactions', '--knowledge', '--json']).json();
  assert.equal(s.results.length, 1);
  assert.equal(s.results[0].layer, 'knowledge');
  assert.equal(s.results[0].claim_type, 'hypothesis');
  assert.ok(s.results[0].warnings.includes('HYPOTHESIS_UNVERIFIED'));
  assert.equal(s.layer_counts.knowledge, 1);
  assert.equal(s.layer_counts.memory, 0);
  // Context default excludes active hypothesis.
  const ctx0 = mustCli(home, ['context', 'SQLite transactions', '--knowledge', '--json']).json();
  assert.equal(ctx0.results.length, 0);
  const ctx1 = mustCli(home, ['context', 'SQLite transactions', '--knowledge', '--include-hypothesis', '--json']).json();
  assert.equal(ctx1.results.length, 1);
  assert.match(ctx1.text, /citation:/);
  // Quoted phrase vs AND semantics.
  const phrase = mustCli(home, ['search', '"write-ahead log"', '--knowledge', '--json']).json();
  assert.equal(phrase.results.length, 1);
  const missingPhrase = mustCli(home, ['search', '"log write-ahead"', '--knowledge', '--json']).json();
  assert.equal(missingPhrase.results.length, 0);
  const andMatch = mustCli(home, ['search', 'SQLite timeout', '--knowledge', '--json']).json();
  assert.equal(andMatch.results.length, 1);
  const andMiss = mustCli(home, ['search', 'SQLite nonexistentword', '--knowledge', '--json']).json();
  assert.equal(andMiss.results.length, 0);
  // OR (--any).
  const orMatch = mustCli(home, ['search', 'nonexistentword timeout', '--any', '--knowledge', '--json']).json();
  assert.equal(orMatch.results.length, 1);
  // Regex.
  const re = mustCli(home, ['search', 'SQLite (transactions|WAL)', '--regex', '--knowledge', '--json']).json();
  assert.equal(re.results.length, 1);
  // metadata filters type/tag/source-type.
  assert.equal(mustCli(home, ['search', 'SQLite', '--knowledge', '--type', 'guide', '--tag', 'sqlite', '--json']).json().results.length, 1);
  assert.equal(mustCli(home, ['search', 'SQLite', '--knowledge', '--type', 'concept', '--json']).json().results.length, 0);
  assert.equal(mustCli(home, ['search', 'SQLite', '--knowledge', '--tag', 'missing', '--json']).json().results.length, 0);
  // Empty query error unless --all with metadata filter.
  assert.notEqual(runCli(home, ['search', '']).status, 0);
  const all = mustCli(home, ['search', '', '--all', '--knowledge', '--type', 'guide', '--json']).json();
  assert.equal(all.results.length, 1);
  // recall never returns knowledge.
  const rec = mustCli(home, ['recall', 'SQLite', '--include-hypothesis', '--json']).json();
  assert.equal(rec.results.length, 0);
  const recAll = mustCli(home, ['recall', 'SQLite', '--all', '--type', 'guide', '--json']).json();
  assert.equal(recAll.results.length, 0);
  // get includes knowledge hypothesis with warning.
  const got = mustCli(home, ['get', 'guide:sqlite-notes', '--json']).json();
  assert.equal(got.layer, 'knowledge');
  assert.ok(got.warnings.includes('HYPOTHESIS_UNVERIFIED'));
});

test('review reject leaves wiki unchanged; base hash conflict preserves human edit', (t) => {
  const home = initHome(t);
  const p1 = mustCli(home, ['remember', '尝试方案 A，因为测试失败。', '--type', 'pitfall', '--project', 'demo', '--json']).json();
  const rej = mustCli(home, ['review', 'reject', p1.proposal_id, '--reason', 'not useful', '--json']).json();
  assert.equal(rej.status, 'rejected');
  assert.equal(fs.existsSync(path.join(home, 'wiki/memory/pitfalls')), true);
  assert.equal(mustCli(home, ['review', 'list', '--status', 'pending', '--json']).json().length, 0);
  // No page created.
  assert.notEqual(runCli(home, ['get', p1.target_page_id]).status, 0);
  // Base change after approval -> BASE_CONTENT_CHANGED, manual edit preserved.
  const p2 = mustCli(home, ['remember', '尝试方案 B，因为测试失败。', '--type', 'pitfall', '--project', 'demo', '--json']).json();
  const appr = mustCli(home, ['review', 'approve', p2.proposal_id, '--yes', '--json']).json();
  const logPath = path.join(home, 'wiki/log.md');
  const manualEdit = fs.readFileSync(logPath, 'utf8') + 'manual-note-line\n';
  fs.writeFileSync(logPath, manualEdit);
  const res = runCli(home, ['review', 'apply', p2.proposal_id, '--approval', appr.approval_id, '--json']);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /BASE_CONTENT_CHANGED/);
  assert.equal(fs.readFileSync(logPath, 'utf8'), manualEdit);
  assert.equal(fs.existsSync(path.join(home, 'wiki/memory/pitfalls')), true);
  // Proposal still pending after conflict.
  assert.ok(mustCli(home, ['review', 'show', p2.proposal_id, '--json']).json().status === 'pending');
});

test('review list/show/diff and lint/reindex basics', (t) => {
  const home = initHome(t);
  const p = mustCli(home, ['remember', '选择方案 C，因为性能更好。', '--type', 'decision', '--project', 'demo', '--json']).json();
  const list = mustCli(home, ['review', 'list', '--json']).json();
  assert.equal(list.length, 1);
  const show = mustCli(home, ['review', 'show', p.proposal_id, '--json']).json();
  assert.equal(show.proposal_id, p.proposal_id);
  assert.ok(show.base_files.length >= 3);
  const diff = mustCli(home, ['review', 'diff', p.proposal_id]).stdout;
  assert.match(diff, /--- a\/wiki\/memory\/decisions/);
  assert.match(diff, /\+\+\+ b\/wiki\/memory\/decisions/);
  approveAndApply(home, p.proposal_id);
  const lint = mustCli(home, ['wiki', 'lint', '--json']).json();
  assert.equal(lint.error_count, 0);
  assert.ok(lint.pages >= 1);
  const reindex = mustCli(home, ['wiki', 'reindex', '--json']).json();
  assert.equal(typeof reindex.changed, 'number');
  const idx = fs.readFileSync(path.join(home, 'wiki/memory/index.md'), 'utf8');
  assert.match(idx, /layer=memory \| source_type=manual \| scope=project/);
  const log = mustCli(home, ['wiki', 'log', '--json']).json();
  assert.ok(log.lines.some((l: string) => l.includes(p.operation_id)));
});

test('apply synchronizes wiki/log.md after_sha256 with the attributed page content', (t) => {
  const home = initHome(t);
  const p = mustCli(home, ['remember', 'log after hash 应与实际落盘页面一致。', '--type', 'pitfall', '--project', 'demo', '--title', 'Log hash sync', '--json']).json();
  const prop = readJson(path.join(home, '.tracewiki/proposals', `${p.proposal_id}.json`));
  const pageEntry = prop.files.find((f: any) => f.path.startsWith('wiki/memory/pitfalls/'));
  assert.ok(pageEntry);
  const originalLogEntry = prop.files.find((f: any) => f.path === 'wiki/log.md');
  const originalAfterHash = /after_sha256=([0-9a-f]{12})/.exec(originalLogEntry.after)![1];
  const appr = mustCli(home, ['review', 'approve', p.proposal_id, '--yes', '--json']).json();
  mustCli(home, ['review', 'apply', p.proposal_id, '--approval', appr.approval_id, '--json']);
  const pageText = fs.readFileSync(path.join(home, pageEntry.path), 'utf8');
  assert.match(pageText, /^approved_by: user:local$/m);
  assert.match(pageText, new RegExp(`^approval_id: ${appr.approval_id}$`, 'm'));
  const actualHash = sha256Hex(pageText).slice(0, 12);
  assert.notEqual(actualHash, originalAfterHash, 'attribution should change the page hash');
  const log = fs.readFileSync(path.join(home, 'wiki/log.md'), 'utf8');
  const line = log.split('\n').find((l) => l.split(' | ').includes(`operation=${p.operation_id}`));
  assert.ok(line, 'log line for operation should exist');
  const token = line.split(' | ').find((part) => part.startsWith('after_sha256='));
  assert.equal(token, `after_sha256=${actualHash}`);
});

test('ingest Chinese titles get distinct stable page ids and do not overwrite different documents', (t) => {
  const home = initHome(t);
  const docDir = tempDir(t, 'tracewiki-zh-');
  const guideFile = (pageId: string) => path.join(home, 'wiki/knowledge/guides', `${pageId.slice(pageId.indexOf(':') + 1)}.md`);
  const danxia = writeFixture(docDir, 'danxia.md', '# 丹霞山一日游\n\nDANXIA_BODY 红砂岩。\n');
  const nanao = writeFixture(docDir, 'nanao.md', '# 南澳岛骑行\n\nNANAO_BODY 海岸。\n');
  const other = writeFixture(docDir, 'danxia-other.md', '# 丹霞山一日游\n\nDANXIA_OTHER 另一篇正文。\n');
  const english = writeFixture(docDir, 'sqlite.md', '# SQLite WAL\n\nASCII slug stays sqlite-wal.\n');
  const named = writeFixture(docDir, '惠州西湖.md', '只有正文，没有一级标题。\nHUIZHOU_BODY\n');

  const pDanxia = ingestApplied(home, danxia, 'guide');
  const pNanao = ingestApplied(home, nanao, 'guide');
  assert.equal(pDanxia.target_page_id, `guide:${slugify('丹霞山一日游', 'guide')}`);
  assert.equal(pNanao.target_page_id, `guide:${slugify('南澳岛骑行', 'guide')}`);
  assert.notEqual(pDanxia.target_page_id, pNanao.target_page_id);
  assert.notEqual(pDanxia.target_page_id, 'guide:guide-item');
  assert.ok(SLUG_RE.test(pDanxia.target_page_id.slice(6)));
  assert.match(fs.readFileSync(guideFile(pDanxia.target_page_id), 'utf8'), /DANXIA_BODY/);
  assert.match(fs.readFileSync(guideFile(pNanao.target_page_id), 'utf8'), /NANAO_BODY/);

  const replay = mustCli(home, ['ingest', danxia, '--type', 'guide', '--json']).json();
  assert.equal(replay.target_page_id, pDanxia.target_page_id);
  approveAndApply(home, replay.proposal_id);
  assert.match(fs.readFileSync(guideFile(pDanxia.target_page_id), 'utf8'), /DANXIA_BODY/);
  assert.equal(fs.readdirSync(path.join(home, 'wiki/knowledge/guides')).filter((name) => name.endsWith('.md')).length, 2);

  const pOther = ingestApplied(home, other, 'guide');
  assert.notEqual(pOther.target_page_id, pDanxia.target_page_id);
  assert.match(pOther.target_page_id, new RegExp(`^${pDanxia.target_page_id}-[a-f0-9]{6}$`));
  assert.match(fs.readFileSync(guideFile(pDanxia.target_page_id), 'utf8'), /DANXIA_BODY/);
  assert.doesNotMatch(fs.readFileSync(guideFile(pDanxia.target_page_id), 'utf8'), /DANXIA_OTHER/);
  assert.match(fs.readFileSync(guideFile(pOther.target_page_id), 'utf8'), /DANXIA_OTHER/);
  const replayOther = mustCli(home, ['ingest', other, '--type', 'guide', '--json']).json();
  assert.equal(replayOther.target_page_id, pOther.target_page_id);
  const replayDanxia = mustCli(home, ['ingest', danxia, '--type', 'guide', '--json']).json();
  assert.equal(replayDanxia.target_page_id, pDanxia.target_page_id);

  const pEn = ingestApplied(home, english, 'guide');
  assert.equal(pEn.target_page_id, 'guide:sqlite-wal');
  const titled = mustCli(home, ['ingest', named, '--type', 'guide', '--title', '丹霞山', '--slug', 'danxia-ridge', '--json']).json();
  assert.equal(titled.title, '丹霞山');
  assert.equal(titled.target_page_id, 'guide:danxia-ridge');
  approveAndApply(home, titled.proposal_id);
  assert.match(fs.readFileSync(guideFile('guide:danxia-ridge'), 'utf8'), /HUIZHOU_BODY/);
  const autoName = ingestApplied(home, named, 'concept');
  assert.equal(autoName.target_page_id, `concept:${slugify('惠州西湖', 'concept')}`);
  assert.notEqual(autoName.target_page_id, 'concept:concept-item');
});
