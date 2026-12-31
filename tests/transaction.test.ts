import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { initHome, mustCli, runCli, readJson } from './harness.ts';
import { acquireWriterLock } from '../src/util/lock.ts';
import { TraceWikiError } from '../src/util/errors.ts';


const TYPE_DIR: Record<string, [string, string]> = {
  concept: ['knowledge', 'concepts'], guide: ['knowledge', 'guides'], entity: ['knowledge', 'entities'], synthesis: ['knowledge', 'syntheses'],
  decision: ['memory', 'decisions'], pitfall: ['memory', 'pitfalls'], playbook: ['memory', 'playbooks'], 'session-handoff': ['memory', 'session-handoffs'],
};
function pagePathForId(home: string, pageId: string): string {
  const [type, slug] = pageId.split(':');
  const [layer, dir] = TYPE_DIR[type];
  return path.join(home, 'wiki', layer, dir, `${slug}.md`);
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

for (const failpoint of ['after_prepared', 'mid_publish', 'after_committed', 'after_git', 'before_finalize']) {
  test(`crash recovery at ${failpoint} rolls forward exactly once`, (t) => {
    const home = initHome(t);
    const text = '选择 WAL 模式，因为并发读写测试通过。';
    const p = mustCli(home, ['remember', text, '--type', 'decision', '--project', 'demo', '--json']).json();
    const appr = mustCli(home, ['review', 'approve', p.proposal_id, '--yes', '--json']).json();
    const crashed = runCli(home, ['review', 'apply', p.proposal_id, '--approval', appr.approval_id, '--json'], { env: { TRACEWIKI_FAILPOINT: failpoint } });
    assert.equal(crashed.signal, 'SIGKILL', `expected SIGKILL at ${failpoint}; stderr=${crashed.stderr}`);
    // Recovery is triggered by doctor (or any controlled read/write path).
    const doctor = runCli(home, ['doctor', '--json']);
    assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
    const pageFile = pagePathForId(home, p.target_page_id);
    assert.ok(fs.existsSync(pageFile));
    const page = mustCli(home, ['get', p.target_page_id, '--json']).json();
    assert.equal(page.metadata.id, p.target_page_id);
    // Log and Git trailer contain the logical operation exactly once.
    const log = fs.readFileSync(path.join(home, 'wiki/log.md'), 'utf8');
    assert.equal(countOccurrences(log, `operation=${p.operation_id}`), 1);
    const trailer = execFileSync('git', ['-C', home, 'log', '--all', '--format=%B'], { encoding: 'utf8' });
    assert.equal(countOccurrences(trailer, `TraceWiki-Operation: ${p.operation_id}`), 1);
    // Proposal and approval are marked applied/consumed after recovery, and re-apply is idempotent.
    const prop = readJson(path.join(home, '.tracewiki/proposals', `${p.proposal_id}.json`));
    assert.equal(prop.status, 'applied');
    const approval = readJson(path.join(home, '.tracewiki/approvals', `${appr.approval_id}.json`));
    assert.equal(approval.consumed, true);
    const reapply = mustCli(home, ['review', 'apply', p.proposal_id, '--approval', appr.approval_id, '--json']).json();
    assert.equal(reapply.already_applied, true);
    const logAfter = fs.readFileSync(path.join(home, 'wiki/log.md'), 'utf8');
    assert.equal(countOccurrences(logAfter, `operation=${p.operation_id}`), 1);
  });
}

test('external edit conflict during recovery quarantines journal and preserves manual content', (t) => {
  const home = initHome(t);
  const p = mustCli(home, ['remember', '外部编辑冲突测试内容。', '--type', 'pitfall', '--project', 'demo', '--json']).json();
  const appr = mustCli(home, ['review', 'approve', p.proposal_id, '--yes', '--json']).json();
  const crashed = runCli(home, ['review', 'apply', p.proposal_id, '--approval', appr.approval_id, '--json'], { env: { TRACEWIKI_FAILPOINT: 'mid_publish' } });
  assert.equal(crashed.signal, 'SIGKILL');
  const pageFile = pagePathForId(home, p.target_page_id);
  // The first published file is the target page; edit it to an unknown hash.
  assert.ok(fs.existsSync(pageFile));
  const manual = '# manually edited content\n';
  fs.writeFileSync(pageFile, manual);
  const res = runCli(home, ['search', 'external', '--json']);
  assert.equal(res.status, 6);
  assert.match(res.stderr, /EXTERNAL_EDIT_CONFLICT/);
  assert.equal(fs.readFileSync(pageFile, 'utf8'), manual);
  const qdir = path.join(home, '.tracewiki/quarantine/journal');
  assert.ok(fs.existsSync(qdir));
  assert.ok(fs.readdirSync(qdir).length >= 1);
});

test('corrupt journal after-copy is detected and quarantined as JOURNAL_CORRUPT', (t) => {
  const home = initHome(t);
  const p = mustCli(home, ['remember', '损坏日志测试内容。', '--type', 'pitfall', '--project', 'demo', '--json']).json();
  const appr = mustCli(home, ['review', 'approve', p.proposal_id, '--yes', '--json']).json();
  const crashed = runCli(home, ['review', 'apply', p.proposal_id, '--approval', appr.approval_id, '--json'], { env: { TRACEWIKI_FAILPOINT: 'after_prepared' } });
  assert.equal(crashed.signal, 'SIGKILL');
  const jdir = path.join(home, '.tracewiki/state/journal', p.operation_id, '1');
  const journal = readJson(path.join(jdir, 'journal.json'));
  const targetAfter = journal.files.find((f: any) => f.after_file);
  fs.writeFileSync(path.join(jdir, 'after', targetAfter.after_file), 'tampered after content');
  const res = runCli(home, ['doctor', '--json']);
  assert.equal(res.status, 1);
  assert.match(res.stdout + res.stderr, /JOURNAL_CORRUPT/);
  assert.ok(fs.existsSync(path.join(home, '.tracewiki/quarantine/journal')));
});

test('writer lock times out with WIKI_BUSY and reclaims stale dead-pid locks', (t) => {
  const home = initHome(t);
  const lock = acquireWriterLock(home, 1000);
  try {
    assert.throws(() => acquireWriterLock(home, 60), (err: any) => err instanceof TraceWikiError && err.code === 'WIKI_BUSY');
  } finally {
    lock.release();
  }
  // Stale lock with dead pid should be reclaimed quickly.
  const lockPath = path.join(home, '.tracewiki/locks/wiki.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: 'stale', acquired_at: new Date().toISOString() }));
  const lock2 = acquireWriterLock(home, 500);
  lock2.release();
  assert.equal(fs.existsSync(lockPath), false);
});
