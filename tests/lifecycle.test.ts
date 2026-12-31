import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initHome, mustCli, runCli, tempDir, rememberApplied, approveAndApply, writeFixture } from './harness.ts';

function editFrontmatter(file: string, mutate: (text: string) => string): void {
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, mutate(text));
}

test('TTL expiry is enforced at query time, lint --fix migrates active -> needs_review once', (t) => {
  const home = initHome(t);
  const p = rememberApplied(home, 'SQLite busy timeout avoids lock failures because retry storms were observed.', { type: 'pitfall', project: 'demo', title: 'SQLite busy timeout' });
  const file = path.join(home, 'wiki/memory/pitfalls/sqlite-busy-timeout.md');
  editFrontmatter(file, (text) => text.replace(/^review_after: .*$/m, 'review_after: "2020-01-01T00:00:00Z"'));
  // Default search excludes expired page even though lint has not run.
  assert.equal(mustCli(home, ['search', 'busy timeout', '--json']).json().results.length, 0);
  const staleSearch = mustCli(home, ['search', 'busy timeout', '--include-stale', '--json']).json();
  assert.equal(staleSearch.results.length, 1);
  assert.equal(staleSearch.results[0].freshness.state, 'stale');
  assert.ok(staleSearch.results[0].warnings.includes('REVIEW_OVERDUE'));
  const got = mustCli(home, ['get', 'pitfall:sqlite-busy-timeout', '--json']).json();
  assert.equal(got.stale, true);
  assert.ok(got.warnings.includes('REVIEW_OVERDUE'));
  const lint1 = mustCli(home, ['wiki', 'lint', '--json']).json();
  assert.ok(lint1.findings.some((f: any) => f.code === 'TTL_EXPIRED'));
  const fix = mustCli(home, ['wiki', 'lint', '--fix', '--json']).json();
  assert.equal(fix.fixed, 1);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /^status: needs_review$/m);
  assert.match(text, /^review_reasons:$/m);
  assert.match(text, /- ttl_expired/);
  // Second fix does not duplicate reason or create a new operation.
  const fix2 = mustCli(home, ['wiki', 'lint', '--fix', '--json']).json();
  assert.equal(fix2.fixed, 0);
  const reasons = fs.readFileSync(file, 'utf8').match(/ttl_expired/g) || [];
  assert.equal(reasons.length, 1);
  // Deferring unique ttl_expired extends review_after and reactivates page.
  const deferred = mustCli(home, ['review', 'defer', 'pitfall:sqlite-busy-timeout', '--until', '30d', '--reason', 'still relevant', '--json']).json();
  assert.equal(deferred.applied, true);
  const afterDefer = mustCli(home, ['get', 'pitfall:sqlite-busy-timeout', '--json']).json();
  assert.equal(afterDefer.freshness.state, 'fresh');
  assert.equal(afterDefer.metadata.status, 'active');
  assert.ok(afterDefer.metadata.last_deferral);
  assert.ok(Date.parse(afterDefer.metadata.review_after) > Date.now());
});

test('review defer requires current ttl_expired state with only ttl_expired reason', (t) => {
  const home = initHome(t);
  const p1 = rememberApplied(home, '需要人工复核但没有 TTL 到期的页面。', { type: 'pitfall', project: 'demo', title: 'Needs review without reason' });
  const slug1 = p1.target_page_id.split(':')[1];
  const f1 = path.join(home, 'wiki/memory/pitfalls', `${slug1}.md`);
  fs.writeFileSync(f1, fs.readFileSync(f1, 'utf8').replace(/^status: active$/m, 'status: needs_review'));
  const bad1 = runCli(home, ['review', 'defer', p1.target_page_id, '--until', '10d', '--reason', 'should fail']);
  assert.notEqual(bad1.status, 0);
  assert.match(bad1.stderr, /CANNOT_DEFER/);
  const got1 = mustCli(home, ['get', p1.target_page_id, '--json']).json();
  assert.equal(got1.metadata.status, 'needs_review');

  const p2 = rememberApplied(home, '有 ttl_expired reason 但当前尚未到期的页面。', { type: 'pitfall', project: 'demo', title: 'Not currently expired' });
  const slug2 = p2.target_page_id.split(':')[1];
  const f2 = path.join(home, 'wiki/memory/pitfalls', `${slug2}.md`);
  fs.writeFileSync(f2, fs.readFileSync(f2, 'utf8').replace(/^review_reasons: .*$/m, 'review_reasons:\n  - ttl_expired'));
  const bad2 = runCli(home, ['review', 'defer', p2.target_page_id, '--until', '10d', '--reason', 'should fail']);
  assert.notEqual(bad2.status, 0);
  assert.match(bad2.stderr, /CANNOT_DEFER/);
  const got2 = mustCli(home, ['get', p2.target_page_id, '--json']).json();
  assert.ok(got2.metadata.review_reasons.includes('ttl_expired'));
});

test('disputed + expired warnings coexist; symmetric conflict resolution clears both', (t) => {
  const home = initHome(t);
  rememberApplied(home, '采用方案 A，因为吞吐更高。', { type: 'decision', project: 'demo', title: 'Use approach alpha' });
  rememberApplied(home, '放弃方案 A，因为锁冲突太多。', { type: 'decision', project: 'demo', title: 'Reject approach alpha' });
  const f1 = path.join(home, 'wiki/memory/decisions/use-approach-alpha-note.md');
  // Find actual files (slugify may produce different names).
  const files = fs.readdirSync(path.join(home, 'wiki/memory/decisions')).filter((f) => f.endsWith('.md'));
  assert.equal(files.length, 2);
  const aFile = path.join(home, 'wiki/memory/decisions', files[0]);
  const bFile = path.join(home, 'wiki/memory/decisions', files[1]);
  const idOf = (f: string) => /^id: (.+)$/m.exec(fs.readFileSync(f, 'utf8'))![1].trim();
  const idA = idOf(aFile);
  const idB = idOf(bFile);
  // Edits mimicking a governance conflict marker plus expired TTL.
  for (const [f, other] of [[aFile, idB], [bFile, idA]] as [string, string][]) {
    const text = fs.readFileSync(f, 'utf8')
      .replace(/^conflict_with: .*$/m, `conflict_with:\n  - ${other}`)
      .replace(/^review_reasons: .*$/m, 'review_reasons:\n  - contradiction')
      .replace(/^review_after: .*$/m, 'review_after: "2020-01-01T00:00:00Z"');
    fs.writeFileSync(f, text);
  }
  // Default search excludes both.
  assert.equal(mustCli(home, ['search', 'approach', '--json']).json().results.length, 0);
  const withBoth = mustCli(home, ['search', 'approach', '--include-stale', '--include-disputed', '--json']).json();
  assert.equal(withBoth.results.length, 2);
  for (const r of withBoth.results) {
    assert.equal(r.stale, true);
    assert.equal(r.disputed, true);
    assert.ok(r.warnings.includes('DISPUTED_CONFLICT'));
    assert.ok(r.warnings.includes('REVIEW_OVERDUE'));
  }
  // --include-disputed alone still excludes stale pages.
  assert.equal(mustCli(home, ['search', 'approach', '--include-disputed', '--json']).json().results.length, 0);
  // Lint detects expiration but does not clear conflict.
  const lint = mustCli(home, ['wiki', 'lint', '--json']).json();
  assert.ok(lint.findings.some((f: any) => f.code === 'ASYMMETRIC_CONFLICT') === false);
  // Resolve conflict explicitly; status returns active but TTL is still expired, so default remains excluded until defer.
  const resolved = mustCli(home, ['review', 'resolve', idA, '--with', idB, '--note', 'kept alpha for small workload', '--json']).json();
  assert.equal(resolved.applied, true);
  const gotA = mustCli(home, ['get', idA, '--json']).json();
  assert.deepEqual(gotA.metadata.conflict_with, []);
  assert.equal(gotA.disputed, false);
  assert.ok(!gotA.metadata.review_reasons.includes('contradiction'));
  // Defer manually to clear ttl_expired after an explicit review.
  mustCli(home, ['wiki', 'lint', '--fix', '--json']);
  mustCli(home, ['review', 'defer', idA, '--until', '10d', '--reason', 'reviewed', '--json']);
  mustCli(home, ['review', 'defer', idB, '--until', '10d', '--reason', 'reviewed', '--json']);
  assert.equal(mustCli(home, ['search', 'approach', '--json']).json().results.length, 2);
});

test('retract, supersede, supersede cycle rejection, override persistence', (t) => {
  const home = initHome(t);
  rememberApplied(home, '旧方案内容。', { type: 'playbook', project: 'demo', title: 'Old workflow' });
  rememberApplied(home, '新方案内容。', { type: 'playbook', project: 'demo', title: 'New workflow' });
  const dir = path.join(home, 'wiki/memory/playbooks');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  const ids = files.map((f) => /^id: (.+)$/m.exec(fs.readFileSync(path.join(dir, f), 'utf8'))![1].trim());
  // Non-deferrable reason cannot be deferred.
  rememberApplied(home, '带证据失效的方案。', { type: 'pitfall', project: 'demo', title: 'Erased evidence note' });
  const pitDir = path.join(home, 'wiki/memory/pitfalls');
  const pitFile = path.join(pitDir, fs.readdirSync(pitDir).find((f) => f.endsWith('.md'))!);
  editFrontmatter(pitFile, (txt) => txt.replace(/^review_reasons: .*$/m, 'review_reasons:\n  - source_erased'));
  const deferBad = runCli(home, ['review', 'defer', /^id: (.+)$/m.exec(fs.readFileSync(pitFile, 'utf8'))![1].trim(), '--until', '10d', '--reason', 'x']);
  assert.notEqual(deferBad.status, 0);
  assert.match(deferBad.stderr, /CANNOT_DEFER/);
  // Supersede chain and cycle rejection.
  const oldId = ids.find((id) => id.includes('old'))!;
  const newId = ids.find((id) => id.includes('new'))!;
  mustCli(home, ['wiki', 'supersede', oldId, '--by', newId, '--reason', 'replaced by new workflow', '--json']);
  const gotOld = mustCli(home, ['get', oldId, '--json']).json();
  assert.equal(gotOld.metadata.status, 'deprecated');
  assert.equal(gotOld.metadata.superseded_by, newId);
  assert.ok(gotOld.warnings.includes('DEPRECATED_PAGE'));
  const cycle = runCli(home, ['wiki', 'supersede', newId, '--by', oldId, '--reason', 'cycle']);
  assert.notEqual(cycle.status, 0);
  // Default search excludes deprecated, include-deprecated shows it with warning.
  assert.equal(mustCli(home, ['search', '旧方案', '--json']).json().results.length, 0);
  const dep = mustCli(home, ['search', '旧方案', '--include-deprecated', '--include-stale', '--json']).json();
  assert.equal(dep.results.length, 1);
  assert.ok(dep.results[0].warnings.includes('DEPRECATED_PAGE'));
  // Retract.
  mustCli(home, ['wiki', 'retract', newId, '--reason', 'obsolete', '--json']);
  assert.equal(mustCli(home, ['get', newId, '--json']).json().metadata.status, 'deprecated');
  // Override persists in governance even if SQLite state is deleted.
  const ov = mustCli(home, ['wiki', 'override', newId, '--reason', 'manual protection', '--json']).json();
  assert.ok(ov.override_id.startsWith('ovr_'));
  const ovFile = path.join(home, 'wiki/governance/overrides', `${ov.override_id}.json`);
  assert.ok(fs.existsSync(ovFile));
  const ovData = JSON.parse(fs.readFileSync(ovFile, 'utf8'));
  assert.equal(ovData.page_id, newId);
  assert.equal(ovData.active, true);
  for (const suffix of ['', '-wal', '-shm']) {
    const f = path.join(home, '.tracewiki/state/state.sqlite' + suffix);
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
  const lint = mustCli(home, ['wiki', 'lint', '--json']).json();
  assert.ok(lint.findings.every((f: any) => f.code !== 'OVERRIDE_PAGE_MISSING'));
  assert.ok(fs.existsSync(ovFile));
});
