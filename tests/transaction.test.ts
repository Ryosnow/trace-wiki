import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { initHome, mustCli, runCli, readJson, rememberApplied, REPO_ROOT } from './harness.ts';
import { acquireWriterLock, withReadLock } from '../src/util/lock.ts';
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

test('base hashes are re-validated inside the writer lock after waiting and no files publish on mismatch', async (t) => {
  const home = initHome(t);
  const p = mustCli(home, ['remember', 'base lock race content', '--type', 'pitfall', '--project', 'demo', '--json']).json();
  const propPath = path.join(home, '.tracewiki/proposals', `${p.proposal_id}.json`);
  const prop = readJson(propPath);
  const logPath = path.join(home, 'wiki/log.md');
  const manual = fs.readFileSync(logPath, 'utf8') + 'manual edit while child waits for lock\n';
  const lock = acquireWriterLock(home, 2000);
  let child: any = null;
  try {
    const txUrl = pathToFileURL(path.join(REPO_ROOT, 'src/wiki/transaction.ts')).href;
    const script = `
      import { commitFileSet } from ${JSON.stringify(txUrl)};
      import fs from 'node:fs';
      const prop = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
      try {
        commitFileSet({
          root: process.argv[2], operationId: prop.operation_id, kind: prop.kind, actor: 'user:local', mode: prop.mode,
          approvalId: 'appr_test', proposalId: prop.proposal_id, proposalRevision: prop.revision,
          proposalSha256: prop.proposal_sha256, targetPageId: prop.target_page_id,
          files: prop.files.map((f) => ({ path: f.path, after: f.after, mode: f.mode })),
          expectedBaseFiles: prop.base_files,
        });
        console.log('COMMITTED');
      } catch (err) {
        console.log('ERROR:' + err.code + ':' + err.message);
        process.exitCode = 2;
      }
    `;
    const stdoutChunks: string[] = [];
    child = spawn(process.execPath, ['--input-type=module', '-e', script, propPath, home], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d: Buffer) => stdoutChunks.push(String(d)));
    await new Promise((r) => setTimeout(r, 150));
    fs.writeFileSync(logPath, manual);
    lock.release();
    const exitCode: number = await new Promise((resolve) => child.on('exit', (code: number | null) => resolve(code ?? 1)));
    const stdout = stdoutChunks.join('');
    assert.equal(exitCode, 2, stdout);
    assert.match(stdout, /ERROR:BASE_CONTENT_CHANGED/);
    assert.equal(fs.readFileSync(logPath, 'utf8'), manual);
    assert.equal(fs.existsSync(path.join(home, '.tracewiki/state/journal', p.operation_id, '1', 'journal.json')), false);
    assert.equal(fs.existsSync(pagePathForId(home, p.target_page_id)), false);
  } finally {
    lock.release();
    try { child?.kill('SIGKILL'); } catch { /* ignore */ }
  }
});

test('reader/writer lock coordinates shared readers, writer drain waits and timeouts, and stale markers', async (t) => {
  const home = initHome(t);
  rememberApplied(home, 'reader lock visibility content', { type: 'pitfall', project: 'demo', title: 'Reader lock note' });
  const lockDir = path.join(home, '.tracewiki/locks');
  const readersDir = path.join(lockDir, 'readers');
  const lockPath = path.join(lockDir, 'wiki.lock');
  fs.mkdirSync(readersDir, { recursive: true });
  const marker = path.join(readersDir, `${process.pid}-external.reader`);
  fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, at: Date.now() }));
  // Existing active reader marker does not block other shared reads (search/get/context).
  assert.equal(mustCli(home, ['search', 'reader lock', '--json']).json().results.length, 1);
  assert.equal(mustCli(home, ['get', 'pitfall:reader-lock-note', '--json']).json().page_id, 'pitfall:reader-lock-note');
  assert.ok(mustCli(home, ['context', 'reader lock', '--include-hypothesis', '--json']).json().text.includes('citation:'));
  assert.ok(fs.existsSync(marker));
  // Active reader blocks writer until timeout and writer removes its own lock file on timeout.
  assert.throws(() => acquireWriterLock(home, 120), (err: any) => err instanceof TraceWikiError && err.code === 'WIKI_BUSY');
  assert.equal(fs.existsSync(lockPath), false);
  // Writer waits for active reader to drain and then succeeds.
  const child = spawn(process.execPath, ['-e', `setTimeout(() => { try { require('fs').unlinkSync(${JSON.stringify(marker)}); } catch {} }, 250)`], { stdio: 'ignore' });
  const start = Date.now();
  const writer = acquireWriterLock(home, 3000);
  const elapsed = Date.now() - start;
  writer.release();
  await new Promise((resolve) => child.on('exit', resolve));
  assert.ok(elapsed >= 150, `writer should have waited for reader, elapsed=${elapsed}`);
  assert.equal(fs.existsSync(marker), false);
  // Stale reader markers from dead pids are cleaned by writer.
  const stale = path.join(readersDir, `${process.pid}-stale.reader`);
  fs.writeFileSync(stale, JSON.stringify({ pid: 999999, at: Date.now() }));
  const writer2 = acquireWriterLock(home, 500);
  writer2.release();
  assert.equal(fs.existsSync(stale), false);
  // Writer lock blocks new readers with WIKI_BUSY timeout.
  const writer3 = acquireWriterLock(home, 500);
  try {
    assert.throws(() => withReadLock(home, () => 'nope', 80), (err: any) => err instanceof TraceWikiError && err.code === 'WIKI_BUSY');
  } finally {
    writer3.release();
  }
  assert.equal(withReadLock(home, () => 'ok'), 'ok');
  assert.equal(withReadLock(home, () => withReadLock(home, () => 42)), 42);
  assert.deepEqual(fs.existsSync(readersDir) ? fs.readdirSync(readersDir) : [], []);
  // A stale writer lock left by a dead pid is reclaimed before shared reads.
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: 'stale', acquired_at: new Date().toISOString() }));
  assert.equal(mustCli(home, ['search', 'reader lock', '--json']).json().results.length, 1);
  assert.equal(fs.existsSync(lockPath), false);
});

test('git commit is scoped to transaction pathspec and keeps unrelated staged files untouched', (t) => {
  const home = initHome(t);
  const unrelated = path.join(home, 'unrelated.txt');
  fs.writeFileSync(unrelated, 'keep me uncommitted\n');
  execFileSync('git', ['-C', home, 'add', 'unrelated.txt']);
  const p = mustCli(home, ['remember', 'git pathspec scope content', '--type', 'pitfall', '--project', 'demo', '--json']).json();
  const appr = mustCli(home, ['review', 'approve', p.proposal_id, '--yes', '--json']).json();
  const applied = mustCli(home, ['review', 'apply', p.proposal_id, '--approval', appr.approval_id, '--json']).json();
  assert.ok(applied.git_revision);
  const committed = execFileSync('git', ['-C', home, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).sort();
  assert.ok(committed.length >= 3);
  assert.ok(committed.every((f) => f.startsWith('wiki/')));
  assert.equal(committed.includes('unrelated.txt'), false);
  assert.match(execFileSync('git', ['-C', home, 'status', '--porcelain', '--', 'unrelated.txt'], { encoding: 'utf8' }), /A\s+unrelated\.txt/);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep me uncommitted\n');
});

test('git commit failure keeps journal committed and doctor reports error until retry succeeds', (t) => {
  const home = initHome(t);
  const hooksDir = path.join(home, '.git', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const hook = path.join(hooksDir, 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\necho "simulated hook failure" >&2\nexit 1\n', { mode: 0o755 });
  fs.chmodSync(hook, 0o755);
  const p = mustCli(home, ['remember', 'git failure keeps committed content', '--type', 'pitfall', '--project', 'demo', '--json']).json();
  const appr = mustCli(home, ['review', 'approve', p.proposal_id, '--yes', '--json']).json();
  const apply = runCli(home, ['review', 'apply', p.proposal_id, '--approval', appr.approval_id, '--json']);
  assert.equal(apply.status, 0, apply.stderr + apply.stdout);
  const body = apply.json();
  assert.equal(body.applied, true);
  assert.equal(body.git_revision, null);
  assert.ok(body.git_error);
  assert.ok(fs.existsSync(pagePathForId(home, p.target_page_id)));
  const journalPath = path.join(home, '.tracewiki/state/journal', p.operation_id, '1', 'journal.json');
  const journal = readJson(journalPath);
  assert.equal(journal.state, 'committed');
  assert.ok(journal.git_error);
  // Doctor fails non-zero and reports GIT_COMMIT_FAILED while journal remains committed.
  const doc = runCli(home, ['doctor', '--json']);
  assert.equal(doc.status, 1);
  const docBody = doc.json();
  assert.equal(docBody.ok, false);
  const journalCheck = docBody.checks.find((c: any) => c.name === 'journal');
  assert.equal(journalCheck.status, 'error');
  assert.equal(journalCheck.code, 'GIT_COMMIT_FAILED');
  assert.equal(readJson(journalPath).state, 'committed');
  // Fix the hook: doctor recovery retries Git, finalizes journal, and doctor becomes ok.
  fs.unlinkSync(hook);
  const doc2 = runCli(home, ['doctor', '--json']);
  assert.equal(doc2.status, 0, doc2.stderr + doc2.stdout);
  assert.equal(readJson(journalPath).state, 'finalized');
  const allMessages = execFileSync('git', ['-C', home, 'log', '--all', '--format=%B'], { encoding: 'utf8' });
  assert.equal(countOccurrences(allMessages, `TraceWiki-Operation: ${p.operation_id}`), 1);
});
