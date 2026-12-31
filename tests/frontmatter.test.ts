import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFrontmatter, stringifyFrontmatter } from '../src/wiki/frontmatter.ts';
import { validatePageData, validatePagePath, pagePathForId, slugify, SLUG_RE } from '../src/wiki/schema.ts';
import { sha256Hex } from '../src/util/ids.ts';
import { evaluateFreshness, computeReviewAfter } from '../src/wiki/lifecycle.ts';

function basePage(overrides: Record<string, any> = {}): any {
  return {
    schema_version: 2,
    id: 'pitfall:sqlite-busy-retry',
    title: 'SQLite BUSY：指定快照的重试验证观察',
    type: 'pitfall',
    layer: 'memory',
    scope: 'project',
    source_type: 'trace',
    created_by_operation: 'op_8b41a3f2',
    aliases: ['SQLITE_BUSY', 'database is locked'],
    tags: ['sqlite', 'retry'],
    entities: ['sqlite'],
    project_id: 'prj_5f76b43c',
    project: 'tracewiki',
    sources: [{ kind: 'trace', ref: 'trace:tr_1#evt_1', sha256: 'a8129c0', role: 'observation' }],
    claim_type: 'hypothesis',
    verified_at: null,
    verified_by: null,
    verified_against: null,
    approved_by: null,
    approval_id: null,
    review_after: '2027-03-01T08:35:00Z',
    status: 'active',
    review_reasons: [],
    conflict_with: [],
    superseded_by: null,
    deprecation_reason: null,
    promoted_from: null,
    confidence: 0.93,
    created_at: '2026-12-20T03:10:00Z',
    updated_at: '2026-12-31T08:40:00Z',
    semantic_updated_at: '2026-12-31T08:35:00Z',
    last_reviewed_at: '2026-12-31T08:35:00Z',
    ...overrides,
  };
}

test('frontmatter parser and serializer roundtrip complex page', () => {
  const data = basePage({
    verified_against: {
      repo_id: 'repo_5ab731e2',
      worktree_id: 'wt_91c20a4d',
      commit: 'git:8c12fa9',
      snapshot_sha256: 'c84ab91',
      dirty: false,
      environment: { os: 'macos-15', arch: 'arm64', runtime: 'python-3.14' },
      paths: [{ path: 'src/db.py', sha256: 'e01ac77' }, { path: 'tests/test_db.py', sha256: 'f9b210c' }],
      exit_code: 0,
    },
    conflict_with: ['guide:other-page'],
    review_reasons: ['ttl_expired'],
    verified_at: '2026-12-31T08:35:00Z',
    verified_by: 'agent:trace-verifier:v1',
  });
  const body = '# Title\n\n## 结论\ntext with --- dashes\n';
  const text = stringifyFrontmatter(data, body);
  const parsed = parseFrontmatter(text);
  assert.equal(parsed.data.id, data.id);
  assert.equal(parsed.data.title, data.title);
  assert.deepEqual(parsed.data.aliases, data.aliases);
  assert.deepEqual(parsed.data.tags, data.tags);
  assert.equal(parsed.data.verified_against.environment.runtime, 'python-3.14');
  assert.equal(parsed.data.verified_against.paths[1].path, 'tests/test_db.py');
  assert.equal(parsed.data.verified_against.dirty, false);
  assert.deepEqual(parsed.data.conflict_with, ['guide:other-page']);
  assert.equal(parsed.data.confidence, 0.93);
  assert.equal(parsed.body.trim(), body.trim());
  assert.equal(validatePageData(parsed.data).length, 0);
});

test('frontmatter accepts inline arrays, quoted strings, block scalars and comments', () => {
  const text = `---
id: concept:sqlite-transactions
type: concept
layer: knowledge
aliases: ["a", 'b c']
tags: [sqlite, transactions]
note: |
  line one
  line two
count: 3
enabled: true
nothing: null
---
Body
`;
  const parsed = parseFrontmatter(text);
  assert.deepEqual(parsed.data.aliases, ['a', 'b c']);
  assert.deepEqual(parsed.data.tags, ['sqlite', 'transactions']);
  assert.equal(parsed.data.note, 'line one\nline two');
  assert.equal(parsed.data.count, 3);
  assert.equal(parsed.data.enabled, true);
  assert.equal(parsed.data.nothing, null);
});

test('schema rejects layer/type/path/source/auth violations', () => {
  const now = '2026-12-31T08:00:00Z';
  const wrongLayer = basePage({ layer: 'knowledge' });
  assert.ok(validatePageData(wrongLayer).some((e) => e.includes('layer')));
  const traceKnowledge = basePage({
    id: 'concept:sqlite-transactions', type: 'concept', layer: 'knowledge', source_type: 'trace',
    scope: 'global', project_id: null, project: null, claim_type: 'hypothesis',
  });
  assert.ok(validatePageData(traceKnowledge).some((e) => e.includes('promoted_from')));
  const docMemory = basePage({ source_type: 'doc' });
  assert.ok(validatePageData(docMemory).some((e) => e.includes('doc')));
  const noSources = basePage({ sources: [] });
  assert.ok(validatePageData(noSources).some((e) => e.includes('sources')));
  const partialVerified = basePage({ verified_at: now });
  assert.ok(validatePageData(partialVerified).some((e) => e.includes('verified_at/verified_by/verified_against')));
  const factUnverified = basePage({ claim_type: 'fact' });
  assert.ok(validatePageData(factUnverified).some((e) => e.includes('claim_type=fact')));
  const knowledgeFactNoHuman = basePage({
    id: 'guide:sqlite-write-retries', type: 'guide', layer: 'knowledge', scope: 'global',
    project_id: null, project: null, source_type: 'doc', claim_type: 'fact',
    verified_at: now, verified_by: 'agent:trace-verifier:v1', verified_against: { file: 'abc' },
    approved_by: null, approval_id: null,
  });
  const errs = validatePageData(knowledgeFactNoHuman);
  assert.ok(errs.some((e) => e.includes('user:*')));
  const halfApproved = basePage({ approved_by: 'user:local', approval_id: null });
  assert.ok(validatePageData(halfApproved).some((e) => e.includes('approved_by and approval_id')));
  const bothApproved = basePage({ approved_by: 'user:local', approval_id: 'appr_1234' });
  assert.deepEqual(validatePageData(bothApproved), []);
  const badPath = validatePagePath(basePage(), 'wiki/knowledge/pitfalls/sqlite-busy-retry.md');
  assert.ok(badPath.length > 0);
  const goodPath = pagePathForId('pitfall:sqlite-busy-retry');
  assert.equal(goodPath, 'wiki/memory/pitfalls/sqlite-busy-retry.md');
  assert.deepEqual(validatePagePath(basePage(), goodPath), []);
  assert.equal(slugify('选择 SQLite WAL 与 锁'), 'sqlite-wal');
  assert.equal(slugify('SQLite WAL'), 'sqlite-wal');
  assert.equal(slugify('!!!'), `note-${sha256Hex('!!!').slice(0, 8)}`);
});

test('slugify keeps ASCII page ids and hashes non-ASCII titles', () => {
  assert.equal(slugify('选择 SQLite WAL 与 锁'), 'sqlite-wal');
  assert.equal(slugify('SQLite'), 'sqlite-note');
  const danxia = slugify('丹霞山一日游', 'guide');
  const nanao = slugify('南澳岛骑行', 'guide');
  assert.equal(danxia, slugify('丹霞山一日游', 'guide'));
  assert.notEqual(danxia, nanao);
  assert.notEqual(danxia, 'guide-item');
  assert.match(danxia, /^guide-[a-f0-9]{8}$/);
  assert.match(slugify('丹霞山', 'session-handoff'), /^session-handoff-[a-f0-9]{8}$/);
  for (const slug of [danxia, nanao, slugify('!!!'), slugify('选择 SQLite WAL 与 锁')]) {
    assert.ok(SLUG_RE.test(slug));
    assert.ok(slug.length <= 80);
  }
});

test('frontmatter rejects malformed or unterminated documents', () => {
  assert.throws(() => parseFrontmatter('no frontmatter'), /frontmatter/);
  assert.throws(() => parseFrontmatter('---\nid: a\n'), /unterminated/);
});

test('lifecycle computes freshness and warnings without mutating page', () => {
  const page = { data: basePage({ review_after: '2026-01-01T00:00:00Z', conflict_with: ['guide:x'], claim_type: 'hypothesis' }) };
  const st = evaluateFreshness(page, Date.parse('2026-12-31T00:00:00Z'));
  assert.equal(st.stale, true);
  assert.equal(st.expired, true);
  assert.equal(st.needsReview, true);
  assert.equal(st.disputed, true);
  assert.ok(st.warnings.includes('REVIEW_OVERDUE'));
  assert.ok(st.warnings.includes('DISPUTED_CONFLICT'));
  assert.ok(st.warnings.includes('HYPOTHESIS_UNVERIFIED'));
  assert.equal(page.data.status, 'active');
  const deprecated = evaluateFreshness({ data: basePage({ status: 'deprecated', review_after: '2020-01-01T00:00:00Z' }) }, Date.parse('2026-12-31T00:00:00Z'));
  assert.equal(deprecated.deprecated, true);
  assert.equal(deprecated.status, 'deprecated');
  assert.equal(deprecated.needsReview, false);
  const ttl = computeReviewAfter('memory', 'session-handoff', '2026-12-31T00:00:00Z', { handoff: '7d', memory: '60d', knowledge: '180d' });
  assert.equal(ttl, '2027-01-07T00:00:00Z');
});
