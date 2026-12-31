import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { TraceWikiError } from '../util/errors.ts';
import { ensureDirSafe, normalizeRelPath, safeResolve } from '../util/paths.ts';
import { fileSha256, fileMode, writeFileAtomic, writeJsonAtomic, readJsonIfExists, removeFileIfExists, fsyncDir } from '../util/fs.ts';
import { sha256Hex } from '../util/ids.ts';
import { acquireWriterLock } from '../util/lock.ts';
import { openState, closeState, metaSet } from '../state/db.ts';

export const NULL_HASH = null;

export interface FileChange {
  path: string;
  after: string | null;
  mode?: number;
}

export interface BaseFile {
  path: string;
  existed: boolean;
  sha256: string | null;
  mode?: number | null;
}

export interface JournalEntry {
  path: string;
  existed_before: boolean;
  before_sha256: string | null;
  after_sha256: string | null;
  before_file: string | null;
  after_file: string | null;
  mode: number;
  index: number;
}

export interface Journal {
  journal_version: 1;
  operation_id: string;
  proposal_id?: string | null;
  proposal_revision?: number;
  proposal_sha256?: string | null;
  kind: string;
  actor: string;
  mode: string;
  approval_id?: string | null;
  lock_generation: string;
  created_at: string;
  state: 'prepared' | 'committed' | 'finalized';
  files: JournalEntry[];
  target_page_id?: string | null;
  result?: any;
  committed_at?: string;
  git_revision?: string | null;
  git_error?: string | null;
  finalized_at?: string;
}

export function journalRoot(root: string): string {
  return path.join(root, '.tracewiki', 'state', 'journal');
}

export function journalDir(root: string, operationId: string, revision: number): string {
  return path.join(journalRoot(root), operationId, String(revision));
}

export function baseFileFor(root: string, relPath: string): BaseFile {
  const normalized = normalizeRelPath(relPath);
  const abs = safeResolve(root, normalized);
  const hash = fileSha256(abs);
  const mode = fileMode(abs);
  return {
    path: normalized,
    existed: hash !== null,
    sha256: hash,
    mode,
  };
}

export function failpoint(name: string): void {
  if (process.env.TRACEWIKI_FAILPOINT === name) {
    try {
      process.kill(process.pid, 'SIGKILL');
    } catch {
      process.exit(137);
    }
  }
}

function writeJournalFile(dir: string, journal: Journal): void {
  writeJsonAtomic(path.join(dir, 'journal.json'), journal, 0o600);
}

function withJournalLock<T>(root: string, fn: () => T): T {
  const lock = acquireWriterLock(root, 5000);
  try {
    return fn();
  } finally {
    lock.release();
  }
}

function publishEntry(root: string, entry: JournalEntry, afterDir: string): void {
  const abs = safeResolve(root, entry.path);
  if (entry.after_sha256 === null) {
    removeFileIfExists(abs);
    fsyncDir(path.dirname(abs));
    return;
  }
  const afterPath = path.join(afterDir, entry.after_file!);
  const content = fs.readFileSync(afterPath);
  ensureDirSafe(path.dirname(abs), 0o755);
  const mode = entry.mode || 0o644;
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.tw-tmp-${process.pid}-${Date.now()}`);
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(tmp, mode); } catch { /* ignore */ }
  fs.renameSync(tmp, abs);
  fsyncDir(path.dirname(abs));
}

function verifyAfterContent(root: string, entry: JournalEntry): void {
  const abs = safeResolve(root, entry.path);
  const hash = fileSha256(abs);
  if (hash !== entry.after_sha256) {
    throw new TraceWikiError('POST_COMMIT_HASH_MISMATCH', `after hash mismatch for ${entry.path}`);
  }
}

function gitRepo(root: string): boolean {
  try {
    const out = execFileSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out === 'true';
  } catch {
    return false;
  }
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'TraceWiki',
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'tracewiki@localhost',
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'TraceWiki',
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'tracewiki@localhost',
  };
}

type GitCommitResult =
  | { status: 'committed'; revision: string }
  | { status: 'skipped' }
  | { status: 'failed'; error: string };

function gitCommitOperation(root: string, journal: Journal): GitCommitResult {
  if (!gitRepo(root)) return { status: 'skipped' };
  const trailer = `TraceWiki-Operation: ${journal.operation_id}`;
  try {
    const existing = execFileSync('git', ['-C', root, 'log', '--all', '--format=%H', '--fixed-strings', `--grep=${trailer}`, '-1'], {
      encoding: 'utf8',
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (existing) return { status: 'committed', revision: existing.split('\n')[0] };
  } catch {
    // fallthrough
  }
  const paths = journal.files.map((f) => f.path);
  if (paths.length === 0) return { status: 'skipped' };
  try {
    execFileSync('git', ['-C', root, 'add', '-A', '--', ...paths], { env: gitEnv(), stdio: ['ignore', 'ignore', 'pipe'] });
    const status = execFileSync('git', ['-C', root, 'status', '--porcelain', '--', ...paths], { encoding: 'utf8', env: gitEnv() }).trim();
    if (!status) return { status: 'skipped' };
    const message = `tracewiki: ${journal.kind} ${journal.operation_id}\n\n${trailer}\n`;
    // Limit the commit to this transaction's pathspec so unrelated staged/working tree files are never included.
    execFileSync('git', ['-C', root, 'commit', '-m', message, '--', ...paths], { env: gitEnv(), stdio: ['ignore', 'ignore', 'pipe'] });
    return { status: 'committed', revision: execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', env: gitEnv() }).trim() };
  } catch (err: any) {
    const stderr = err && err.stderr ? String(err.stderr) : '';
    const error = (stderr || String(err?.message || err || 'git commit failed')).trim().slice(0, 500);
    return { status: 'failed', error };
  }
}

function reconcileSqlite(root: string, journal: Journal): void {
  const db = openState(root);
  try {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const createdAt = journal.created_at || now;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        INSERT INTO operations(operation_id, proposal_id, kind, status, proposal_revision, proposal_sha256, target_page_id, mode, base_files_json, approval_id, created_at, applied_at, result_json)
        VALUES(?, ?, ?, 'applied', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(operation_id) DO UPDATE SET
          proposal_id = excluded.proposal_id,
          kind = excluded.kind,
          status = 'applied',
          proposal_revision = excluded.proposal_revision,
          proposal_sha256 = excluded.proposal_sha256,
          target_page_id = excluded.target_page_id,
          mode = excluded.mode,
          approval_id = excluded.approval_id,
          applied_at = COALESCE(operations.applied_at, excluded.applied_at),
          result_json = excluded.result_json
      `).run(
        journal.operation_id,
        journal.proposal_id ?? null,
        journal.kind,
        journal.proposal_revision ?? null,
        journal.proposal_sha256 ?? null,
        journal.target_page_id ?? null,
        journal.mode,
        JSON.stringify(journal.files.map((f) => ({ path: f.path, existed: f.existed_before, sha256: f.before_sha256 }))),
        journal.approval_id ?? null,
        createdAt,
        now,
        JSON.stringify({ ...(journal.result || {}), git_revision: journal.git_revision ?? null }),
      );
      if (journal.proposal_id) {
        db.prepare(`UPDATE proposals SET status = 'applied', updated_at = ? WHERE proposal_id = ?`).run(now, journal.proposal_id);
      }
      metaSet(db, 'last_operation_id', journal.operation_id);
      if (journal.git_revision) metaSet(db, 'last_wiki_revision', `git:${journal.git_revision.slice(0, 7)}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    closeState(db);
  }
  // Keep private proposal/approval records in sync so recovery is idempotent.
  if (journal.proposal_id) {
    const propPath = path.join(root, '.tracewiki', 'proposals', `${journal.proposal_id}.json`);
    const prop = readJsonIfExists<any>(propPath);
    if (prop && prop.status !== 'applied') {
      prop.status = 'applied';
      prop.applied_at = prop.applied_at || journal.committed_at || new Date().toISOString();
      prop.updated_at = new Date().toISOString();
      if (journal.approval_id) prop.approval_id = journal.approval_id;
      writeJsonAtomic(propPath, prop, 0o600);
    }
  }
  if (journal.approval_id) {
    const apprPath = path.join(root, '.tracewiki', 'approvals', `${journal.approval_id}.json`);
    const appr = readJsonIfExists<any>(apprPath);
    if (appr && !appr.consumed) {
      appr.consumed = true;
      appr.consumed_at = new Date().toISOString();
      appr.consumed_operation_id = journal.operation_id;
      writeJsonAtomic(apprPath, appr, 0o600);
    }
  }
}

function quarantineJournal(root: string, dir: string, reason: string): void {
  const base = path.join(root, '.tracewiki', 'quarantine', 'journal', `${path.basename(path.dirname(dir))}-${path.basename(dir)}-${Date.now()}`);
  ensureDirSafe(path.dirname(base), 0o700);
  fs.renameSync(dir, base);
  writeJsonAtomic(path.join(base, 'quarantine-reason.json'), { reason, quarantined_at: new Date().toISOString() }, 0o600);
}

function verifyJournalFiles(dir: string, journal: Journal): void {
  const beforeDir = path.join(dir, 'before');
  const afterDir = path.join(dir, 'after');
  for (const entry of journal.files) {
    if (entry.existed_before) {
      if (!entry.before_file) throw new TraceWikiError('JOURNAL_CORRUPT', `journal missing before file entry for ${entry.path}`);
      const bp = path.join(beforeDir, entry.before_file);
      if (!fs.existsSync(bp)) throw new TraceWikiError('JOURNAL_CORRUPT', `journal before file missing: ${entry.path}`);
      if (sha256Hex(fs.readFileSync(bp)) !== entry.before_sha256) throw new TraceWikiError('JOURNAL_CORRUPT', `journal before file hash mismatch: ${entry.path}`);
    }
    if (entry.after_sha256 !== null) {
      if (!entry.after_file) throw new TraceWikiError('JOURNAL_CORRUPT', `journal missing after file entry for ${entry.path}`);
      const ap = path.join(afterDir, entry.after_file);
      if (!fs.existsSync(ap)) throw new TraceWikiError('JOURNAL_CORRUPT', `journal after file missing: ${entry.path}`);
      if (sha256Hex(fs.readFileSync(ap)) !== entry.after_sha256) throw new TraceWikiError('JOURNAL_CORRUPT', `journal after file hash mismatch: ${entry.path}`);
    }
  }
}

function finalizeJournal(root: string, dir: string, journal: Journal): void {
  // Verify pages match after hashes; reconcile git and sqlite, then mark finalized.
  for (const entry of journal.files) {
    if (journal.state === 'prepared') continue;
    const abs = safeResolve(root, entry.path);
    const hash = fileSha256(abs);
    if (hash !== entry.after_sha256) {
      // For committed journals do not overwrite external edits after commit; record warning.
      journal.result = { ...(journal.result || {}), external_edit_after_commit: entry.path };
    }
  }
  if (journal.state === 'prepared') {
    const committedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    journal.state = 'committed';
    journal.committed_at = committedAt;
    writeJournalFile(dir, journal);
  }
  if (journal.state === 'committed') {
    const gitRes = gitCommitOperation(root, journal);
    if (gitRes.status === 'failed') {
      // Keep the journal in committed state so recovery/doctor can retry Git and report the failure.
      journal.git_error = gitRes.error;
      writeJournalFile(dir, journal);
      return;
    }
    if (gitRes.status === 'committed') {
      journal.git_revision = gitRes.revision;
      journal.git_error = null;
    }
    failpoint('after_git');
    reconcileSqlite(root, journal);
    failpoint('before_finalize');
    journal.state = 'finalized';
    journal.finalized_at = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    writeJournalFile(dir, journal);
    return;
  }
  if (journal.state === 'finalized') {
    reconcileSqlite(root, journal);
  }
}

function recoverAllLocked(root: string): string[] {
  const base = journalRoot(root);
  if (!fs.existsSync(base)) return [];
  const recovered: string[] = [];
  const opDirs = fs.readdirSync(base).sort();
  for (const opId of opDirs) {
    const opPath = path.join(base, opId);
    if (!fs.statSync(opPath).isDirectory()) continue;
    for (const rev of fs.readdirSync(opPath).sort()) {
      const dir = path.join(opPath, rev);
      const jpath = path.join(dir, 'journal.json');
      if (!fs.existsSync(jpath)) continue;
      let journal = readJsonIfExists<Journal>(jpath);
      if (!journal || !Array.isArray(journal.files)) {
        quarantineJournal(root, dir, 'invalid journal json');
        throw new TraceWikiError('JOURNAL_CORRUPT', `corrupt journal: ${jpath}`);
      }
      try {
        verifyJournalFiles(dir, journal);
      } catch (err) {
        quarantineJournal(root, dir, err instanceof Error ? err.message : String(err));
        throw err;
      }
      const afterDir = path.join(dir, 'after');
      if (journal.state === 'prepared') {
        for (const entry of journal.files) {
          const abs = safeResolve(root, entry.path);
          const cur = fileSha256(abs);
          const isBefore = cur === entry.before_sha256;
          const isAfter = cur === entry.after_sha256;
          if (!isBefore && !isAfter) {
            quarantineJournal(root, dir, `external edit conflict on ${entry.path}`);
            throw new TraceWikiError('EXTERNAL_EDIT_CONFLICT', `file changed outside TraceWiki journal: ${entry.path}`, { operation_id: journal.operation_id, path: entry.path });
          }
        }
        // Roll forward all after files using the journal's after copies.
        for (const entry of journal.files) {
          publishEntry(root, entry, afterDir);
        }
        for (const entry of journal.files) verifyAfterContent(root, entry);
        journal.state = 'committed';
        journal.committed_at = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
        writeJournalFile(dir, journal);
        finalizeJournal(root, dir, journal);
        recovered.push(journal.operation_id);
      } else if (journal.state === 'committed') {
        finalizeJournal(root, dir, journal);
        recovered.push(journal.operation_id);
      } else {
        finalizeJournal(root, dir, journal);
      }
    }
  }
  return recovered;
}

export function listUnfinalizedJournals(root: string): { dir: string; journal: Journal }[] {
  const base = journalRoot(root);
  const out: { dir: string; journal: Journal }[] = [];
  if (!fs.existsSync(base)) return out;
  for (const opId of fs.readdirSync(base).sort()) {
    const opPath = path.join(base, opId);
    if (!fs.statSync(opPath).isDirectory()) continue;
    for (const rev of fs.readdirSync(opPath).sort()) {
      const dir = path.join(opPath, rev);
      const jpath = path.join(dir, 'journal.json');
      if (!fs.existsSync(jpath)) continue;
      try {
        const journal = JSON.parse(fs.readFileSync(jpath, 'utf8'));
        if (journal && journal.state !== 'finalized') out.push({ dir, journal });
      } catch {
        // Corrupt journals are reported by recovery; surface as pending here too.
        out.push({ dir, journal: { operation_id: opId, state: 'prepared' } as any });
      }
    }
  }
  return out;
}

function hasPendingJournals(root: string): boolean {
  const base = journalRoot(root);
  if (!fs.existsSync(base)) return false;
  for (const opId of fs.readdirSync(base).sort()) {
    const opPath = path.join(base, opId);
    let st: fs.Stats;
    try { st = fs.statSync(opPath); } catch { continue; }
    if (!st.isDirectory()) continue;
    for (const rev of fs.readdirSync(opPath).sort()) {
      const jpath = path.join(opPath, rev, 'journal.json');
      if (!fs.existsSync(jpath)) continue;
      try {
        const journal = JSON.parse(fs.readFileSync(jpath, 'utf8'));
        if (!journal || journal.state !== 'finalized') return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

function hasStaleWriterLock(root: string): boolean {
  const lockPath = path.join(root, '.tracewiki', 'locks', 'wiki.lock');
  if (!fs.existsSync(lockPath)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!data || typeof data.pid !== 'number' || data.pid <= 0) return false;
    try {
      process.kill(data.pid, 0);
      return false;
    } catch (err: any) {
      return !!err && err.code === 'ESRCH';
    }
  } catch {
    return false;
  }
}

export function recoverJournals(root: string): { recovered: string[] } {
  // Fast path for read-heavy calls: no pending journal and no stale writer lock means no exclusive lock is needed.
  if (!hasPendingJournals(root) && !hasStaleWriterLock(root)) return { recovered: [] };
  return withJournalLock(root, () => ({ recovered: recoverAllLocked(root) }));
}

function recoverJournalsLocked(root: string): { recovered: string[] } {
  return { recovered: recoverAllLocked(root) };
}

export interface CommitRequest {
  root: string;
  operationId: string;
  kind: string;
  actor: string;
  mode?: string;
  approvalId?: string | null;
  proposalId?: string | null;
  proposalRevision?: number;
  proposalSha256?: string | null;
  targetPageId?: string | null;
  files: FileChange[];
  expectedBaseFiles?: BaseFile[];
  result?: any;
}

function journalIsFinalized(root: string, operationId: string, revision: number): boolean {
  const dir = journalDir(root, operationId, revision);
  const j = readJsonIfExists<Journal>(path.join(dir, 'journal.json'));
  return !!j && j.state === 'finalized';
}

export function commitFileSet(req: CommitRequest): { operation_id: string; applied: boolean; already_applied: boolean; files: JournalEntry[]; git_revision: string | null; git_error?: string | null } {
  const { root, operationId, kind, actor, files } = req;
  const revision = req.proposalRevision ?? 1;
  if (journalIsFinalized(root, operationId, revision)) {
    const lock = acquireWriterLock(root, 5000);
    try {
      recoverAllLocked(root);
    } finally {
      lock.release();
    }
    const dir = journalDir(root, operationId, revision);
    const j = readJsonIfExists<Journal>(path.join(dir, 'journal.json'))!;
    return { operation_id: operationId, applied: false, already_applied: true, files: j.files, git_revision: j.git_revision ?? null, git_error: j.git_error ?? null };
  }
  const lock = acquireWriterLock(root, 5000);
  try {
    recoverAllLocked(root);
    const existingJournalDir = journalDir(root, operationId, revision);
    if (fs.existsSync(path.join(existingJournalDir, 'journal.json'))) {
      const existing = readJsonIfExists<Journal>(path.join(existingJournalDir, 'journal.json'));
      if (existing && (existing.state === 'finalized' || existing.state === 'committed')) {
        // Committed-but-unfinalized journals (e.g. Git failure) already published their after files.
        return {
          operation_id: operationId,
          applied: false,
          already_applied: true,
          files: existing.files,
          git_revision: existing.git_revision ?? null,
          git_error: existing.git_error ?? null,
        };
      }
    }
    // Re-validate base hashes inside the writer lock, after recovery and before any write.
    if (req.expectedBaseFiles && req.expectedBaseFiles.length > 0) {
      const changed: BaseFile[] = [];
      for (const bf of req.expectedBaseFiles) {
        const cur = baseFileFor(root, bf.path);
        if (cur.existed !== bf.existed || cur.sha256 !== bf.sha256) changed.push(bf);
      }
      if (changed.length > 0) {
        throw new TraceWikiError('BASE_CONTENT_CHANGED', `base content changed for: ${changed.map((c) => c.path).join(', ')}`, {
          changed,
          operation_id: operationId,
        });
      }
    }
    // Validate all paths before touching disk.
    const seen = new Set<string>();
    const normalizedFiles: { path: string; after: string | null; mode: number }[] = [];
    for (const f of files) {
      const normalized = normalizeRelPath(f.path);
      if (seen.has(normalized)) throw new TraceWikiError('USAGE', `duplicate path in transaction: ${normalized}`);
      seen.add(normalized);
      // Guard against writing outside expected wiki tree for wiki transactions.
      if (!normalized.startsWith('wiki/')) {
        throw new TraceWikiError('PATH_ESCAPE', `transaction path must stay under wiki/: ${normalized}`);
      }
      const abs = safeResolve(root, normalized);
      const existingMode = fileMode(abs);
      normalizedFiles.push({ path: normalized, after: f.after, mode: f.mode ?? existingMode ?? 0o644 });
    }

    const dir = journalDir(root, operationId, revision);
    if (fs.existsSync(path.join(dir, 'journal.json'))) {
      const existing = readJsonIfExists<Journal>(path.join(dir, 'journal.json'));
      if (existing && existing.state !== 'finalized') {
        throw new TraceWikiError('JOURNAL_CONFLICT', `journal already exists for ${operationId}/${revision} in state ${existing.state}`);
      }
    }
    ensureDirSafe(path.join(dir, 'before'), 0o700);
    ensureDirSafe(path.join(dir, 'after'), 0o700);

    const entries: JournalEntry[] = [];
    let idx = 0;
    for (const f of normalizedFiles) {
      const abs = safeResolve(root, f.path);
      const beforeHash = fileSha256(abs);
      const beforeMode = fileMode(abs);
      let beforeFile: string | null = null;
      if (beforeHash !== null) {
        beforeFile = `${idx}.content`;
        const content = fs.readFileSync(abs);
        writeFileAtomic(path.join(dir, 'before', beforeFile), content, 0o600);
      }
      let afterHash: string | null = null;
      let afterFile: string | null = null;
      if (f.after !== null) {
        afterHash = sha256Hex(f.after);
        afterFile = `${idx}.content`;
        writeFileAtomic(path.join(dir, 'after', afterFile), f.after, 0o600);
      }
      entries.push({
        path: f.path,
        existed_before: beforeHash !== null,
        before_sha256: beforeHash,
        after_sha256: afterHash,
        before_file: beforeFile,
        after_file: afterFile,
        mode: f.mode ?? beforeMode ?? 0o644,
        index: idx,
      });
      idx++;
    }
    fsyncDir(path.join(dir, 'before'));
    fsyncDir(path.join(dir, 'after'));

    const journal: Journal = {
      journal_version: 1,
      operation_id: operationId,
      proposal_id: req.proposalId ?? null,
      proposal_revision: req.proposalRevision ?? 1,
      proposal_sha256: req.proposalSha256 ?? null,
      kind,
      actor,
      mode: req.mode ?? 'review',
      approval_id: req.approvalId ?? null,
      lock_generation: `${process.pid}-${Date.now()}`,
      created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      state: 'prepared',
      files: entries,
      target_page_id: req.targetPageId ?? null,
      result: req.result ?? null,
    };
    writeJournalFile(dir, journal);
    fsyncDir(dir);
    failpoint('after_prepared');

    const afterDir = path.join(dir, 'after');
    let published = 0;
    for (const entry of entries) {
      publishEntry(root, entry, afterDir);
      published++;
      if (published === 1) failpoint('mid_publish');
    }
    for (const entry of entries) verifyAfterContent(root, entry);
    journal.state = 'committed';
    journal.committed_at = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    writeJournalFile(dir, journal);
    failpoint('after_committed');

    finalizeJournal(root, dir, journal);
    return {
      operation_id: operationId,
      applied: true,
      already_applied: false,
      files: entries,
      git_revision: journal.git_revision ?? null,
      git_error: journal.git_error ?? null,
    };
  } finally {
    lock.release();
  }
}
