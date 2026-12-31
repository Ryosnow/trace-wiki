import fs from 'node:fs';
import path from 'node:path';
import { TraceWikiError } from '../util/errors.ts';
import { ensureDirSafe, safeResolve } from '../util/paths.ts';
import { writeFileAtomic, writeJsonAtomic, appendFileDurable, readJsonIfExists, ensurePrivateDir } from '../util/fs.ts';
import { sha256Hex, uuidV5, canonicalHash, hmacHex, newBatchId, stableStringify } from '../util/ids.ts';
import { nowIso, nowIsoMs } from '../util/time.ts';
import { loadConfig, expandHome } from '../config/config.ts';
import type { TraceWikiConfig } from '../config/schema.ts';
import { getInstallId } from '../config/install.ts';
import { openState, closeState, metaSet } from '../state/db.ts';
import { redactString, redactValue } from './redactor.ts';
import { ADAPTERS, getAdapter, inferAgentFromPath } from './adapters/index.ts';
import type { DraftEvent } from './adapters/types.ts';
import { tracesDir, blobsDir, loadManifests } from '../trace/store.ts';

const KNOWN_KINDS = new Set([
  'session.start', 'session.end', 'user.message', 'assistant.message', 'tool.call',
  'tool.result', 'file.change', 'error', 'usage', 'marker',
]);

export interface CaptureSummary {
  file?: string;
  agent?: string;
  trace_id?: string | null;
  source_id?: string | null;
  generation?: number | null;
  batch_id?: string | null;
  record_count: number;
  event_count: number;
  new_events: number;
  status: string;
  offset?: number;
  malformed_lines?: number;
}

export function ensureTraceDirs(root: string): void {
  ensurePrivateDir(tracesDir(root));
  for (const sub of ['raw', 'events', 'manifests', 'blobs', 'blobs/sha256']) {
    ensurePrivateDir(path.join(tracesDir(root), sub));
  }
}

function traceIdFromSource(sourceId: string): string {
  return 'tr_' + sha256Hex('trace:' + sourceId).slice(0, 26).toUpperCase();
}

function hmacSession(installId: string, value: string | null, fallback: string): string {
  const raw = value || fallback;
  return 'ns_' + hmacHex(installId, raw).slice(0, 16);
}

function epochFolder(iso: string): { y: string; m: string } {
  const d = new Date(iso);
  const y = String(d.getUTCFullYear());
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return { y, m };
}

function sourceProjectIds(installId: string, cwd: string | null): { project_id: string; project_alias: string | null; repo_id: string; worktree_id: string } {
  const key = cwd || 'unknown';
  const alias = cwd ? path.basename(cwd) || cwd : null;
  return {
    project_id: 'prj_' + sha256Hex('project:' + key).slice(0, 8),
    project_alias: alias,
    repo_id: 'repo_' + sha256Hex('repo:' + key).slice(0, 8),
    worktree_id: 'wt_' + sha256Hex('worktree:' + key).slice(0, 8),
  };
}

function normalizeOccurredAt(value: any, fallback: string): string {
  if (typeof value === 'string') {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  return fallback;
}

function externalizeString(value: string, root: string, limit: number, blobRefs: string[]): { value: string; injected: boolean } {
  if (Buffer.byteLength(value, 'utf8') <= limit) return { value, injected: false };
  const hash = sha256Hex(value);
  const aa = hash.slice(0, 2);
  const blobAbs = path.join(blobsDir(root), aa, hash);
  if (!fs.existsSync(blobAbs)) {
    ensurePrivateDir(path.dirname(blobAbs));
    writeFileAtomic(blobAbs, value, 0o600);
  }
  const ref = `blobs/sha256/${aa}/${hash}`;
  if (!blobRefs.includes(ref)) blobRefs.push(ref);
  const head = Buffer.from(value, 'utf8').subarray(0, 8192).toString('utf8');
  const tailBuf = Buffer.from(value, 'utf8');
  const tail = tailBuf.subarray(Math.max(0, tailBuf.length - 8192)).toString('utf8');
  const preview = `${head}\n...[TRUNCATED ${Buffer.byteLength(value, 'utf8')} bytes; sha256=${hash}]...\n${tail}`;
  return { value: preview, injected: true };
}

function externalizePayload(value: any, root: string, limit: number, blobRefs: string[]): { payload: any; truncated: boolean } {
  let truncated = false;
  const walk = (v: any, key?: string): any => {
    if (typeof v === 'string') {
      const r = externalizeString(v, root, limit, blobRefs);
      if (r.injected) truncated = true;
      return r.value;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') {
      const out: Record<string, any> = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val, k);
      return out;
    }
    return v;
  };
  const payload = walk(value);
  if (truncated) {
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      payload.truncated = true;
      payload.blob_refs = blobRefs.slice();
      payload.blob_sha256 = blobRefs.length === 1 ? blobRefs[0].split('/').pop() : blobRefs.map((r) => r.split('/').pop());
    }
  }
  return { payload, truncated };
}

export function rebuildStateFromManifests(root: string): { manifests: number; events: number; sources: number } {
  const manifests = loadManifests(root);
  const db = openState(root);
  let eventCount = 0;
  let sourceCount = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const m of manifests) {
        if (!m.source_id || !m.trace_id) continue;
        const now = m.sealed_at || nowIso();
        // Upsert source cursor without ever moving it backwards.
        const existing = db.prepare('SELECT offset, generation FROM sources WHERE source_id = ? AND generation = ?').get(m.source_id, m.source_generation) as any;
        if (!existing) {
          db.prepare(`INSERT INTO sources(source_id, generation, agent, native_session_id, trace_id, path, inode, offset, updated_at)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            m.source_id, m.source_generation, m.agent || 'unknown', m.native_session_id ?? null, m.trace_id,
            m.source_path || '', m.inode || null, m.end_offset ?? 0, now,
          );
          sourceCount++;
        } else if ((m.end_offset ?? 0) > (existing.offset ?? 0)) {
          db.prepare('UPDATE sources SET offset = ?, updated_at = ?, path = COALESCE(?, path) WHERE source_id = ? AND generation = ?')
            .run(m.end_offset, now, m.source_path || null, m.source_id, m.source_generation);
        }
        if (m.events_path) {
          let abs: string;
          try { abs = safeResolve(tracesDir(root), m.events_path); } catch { continue; }
          if (fs.existsSync(abs)) {
            for (const line of fs.readFileSync(abs, 'utf8').split('\n')) {
              if (!line.trim()) continue;
              let ev: any;
              try { ev = JSON.parse(line); } catch { continue; }
              if (!ev.event_id) continue;
              const res = db.prepare(`INSERT OR IGNORE INTO events(event_id, source_id, generation, trace_id, seq, kind, completion, occurred_at, content_sha256, event_json, batch_id, created_at)
                VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
                ev.event_id, ev.source_id, ev.source_generation, ev.trace_id, ev.seq, ev.kind, ev.completion,
                ev.occurred_at, ev.content_sha256, JSON.stringify(ev), m.batch_id || null, ev.recorded_at || now,
              );
              if (res.changes > 0) eventCount++;
            }
          }
        }
      }
      metaSet(db, 'manifests_rebuilt_at', nowIso());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    closeState(db);
  }
  return { manifests: manifests.length, events: eventCount, sources: sourceCount };
}

interface CompleteLine {
  text: string;
  startOffset: number;
  rawLength: number; // including newline
  rawSha: string;
}

function readCompleteLines(root: string, filePath: string, offset: number, maxBytes: number): { lines: CompleteLine[]; consumedBytes: number } {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (offset >= stat.size) return { lines: [], consumedBytes: 0 };
    const toRead = Math.min(maxBytes, stat.size - offset);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
    const data = buf.subarray(0, bytesRead);
    let lastNl = -1;
    for (let i = data.length - 1; i >= 0; i--) {
      if (data[i] === 0x0a) { lastNl = i; break; }
    }
    if (lastNl < 0) return { lines: [], consumedBytes: 0 };
    const consumedBytes = lastNl + 1;
    const lines: CompleteLine[] = [];
    let cursor = 0;
    while (cursor < consumedBytes) {
      let nl = cursor;
      while (nl < consumedBytes && data[nl] !== 0x0a) nl++;
      let end = nl;
      if (end > cursor && data[end - 1] === 0x0d) end--;
      const rawLineBuf = data.subarray(cursor, end);
      const rawFull = data.subarray(cursor, nl + 1);
      lines.push({
        text: rawLineBuf.toString('utf8'),
        startOffset: offset + cursor,
        rawLength: nl + 1 - cursor,
        rawSha: sha256Hex(rawFull),
      });
      cursor = nl + 1;
    }
    return { lines, consumedBytes };
  } finally {
    fs.closeSync(fd);
  }
}

export function discoverSourceFiles(root: string, cfg: TraceWikiConfig): { agent: string; file: string }[] {
  const out: { agent: string; file: string }[] = [];
  const groups: [string, string[]][] = [
    ['claude-code', cfg.capture.claude_code_paths],
    ['codex', cfg.capture.codex_paths],
    ['opencode', cfg.capture.opencode_paths],
  ];
  for (const [agent, paths] of groups) {
    for (const rawPath of paths || []) {
      const p = path.resolve(expandHome(rawPath));
      let stat: fs.Stats;
      try { stat = fs.statSync(p); } catch { continue; }
      if (stat.isFile()) {
        if (p.endsWith('.jsonl')) out.push({ agent, file: p });
        continue;
      }
      if (stat.isDirectory()) {
        const stack = [p];
        while (stack.length) {
          const cur = stack.pop()!;
          let entries: fs.Dirent[];
          try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
          for (const ent of entries) {
            const full = path.join(cur, ent.name);
            if (ent.isDirectory()) stack.push(full);
            else if (ent.isFile() && ent.name.endsWith('.jsonl')) out.push({ agent, file: full });
          }
        }
      }
    }
  }
  const seen = new Set<string>();
  const dedup: { agent: string; file: string }[] = [];
  for (const item of out) {
    let key: string;
    try { key = fs.realpathSync(item.file); } catch { key = path.resolve(item.file); }
    if (seen.has(key)) continue;
    seen.add(key);
    dedup.push({ agent: item.agent, file: key });
  }
  dedup.sort((a, b) => a.agent.localeCompare(b.agent) || a.file.localeCompare(b.file));
  return dedup;
}

export function captureImportFile(root: string, filePath: string, agent: string, opts: { now?: string; maxEvents?: number } = {}): CaptureSummary {
  const cfg = loadConfig(root);
  if (!ADAPTERS[agent]) throw new TraceWikiError('USAGE', `unknown agent for capture: ${agent}`);
  const adapter = getAdapter(agent);
  const abs = path.resolve(expandHome(filePath));
  let stat: fs.Stats;
  try { stat = fs.statSync(abs); } catch (err: any) {
    throw new TraceWikiError('CAPTURE_SOURCE_MISSING', `capture source file not found: ${abs}`);
  }
  if (!stat.isFile()) throw new TraceWikiError('USAGE', `capture source is not a file: ${abs}`);
  let canonical = abs;
  try { canonical = fs.realpathSync(abs); } catch { /* ignore */ }
  const inode = `${stat.dev}:${stat.ino}`;
  ensureTraceDirs(root);
  rebuildStateFromManifests(root);
  const installId = getInstallId(root);
  const recordedAt = opts.now ? new Date(opts.now).toISOString() : nowIsoMs();
  const nowIsoSec = nowIso();
  const db = openState(root);
  try {
    // Locate existing source row for this file path.
    const existing = db.prepare('SELECT * FROM sources WHERE path = ? AND agent = ? ORDER BY generation DESC LIMIT 1').get(canonical, agent) as any;
    let readOffset = existing ? Number(existing.offset) : 0;
    let generation = existing ? Number(existing.generation) : 1;
    let sourceId: string | null = existing ? existing.source_id : null;
    let traceId: string | null = existing ? existing.trace_id : null;
    const previousSession = existing ? existing.native_session_id : null;
    let reset = false;
    if (existing) {
      if (stat.size < readOffset) {
        reset = true;
      } else if (existing.inode && existing.inode !== inode && stat.size > 0) {
        reset = true;
      }
      if (reset) {
        readOffset = 0;
        generation = Number(existing.generation) + 1;
      }
    }
    if (!reset && readOffset >= stat.size) {
      return { file: canonical, agent, trace_id: traceId, source_id: sourceId, generation, record_count: 0, event_count: 0, new_events: 0, status: 'noop', offset: readOffset };
    }
    const maxEvents = opts.maxEvents ?? cfg.capture.max_batch_events ?? 256;
    const maxBytes = cfg.capture.max_batch_bytes ?? 4194304;
    const rawChunkInfo = readCompleteLines(root, abs, readOffset, maxBytes);
    if (rawChunkInfo.lines.length === 0) {
      return { file: canonical, agent, trace_id: traceId, source_id: sourceId, generation, record_count: 0, event_count: 0, new_events: 0, status: 'noop', offset: readOffset };
    }
    const extraDeny = cfg.privacy.denylist_patterns || [];
    const collected: { draft: DraftEvent; line: CompleteLine; subIndex: number; nativeEventId: string | null }[] = [];
    let discoveredSession: string | null = null;
    let discoveredCwd: string | null = null;
    let discoveredVersion: string | null = null;
    let malformed = 0;
    let consumedLines = 0;
    let consumedBytes = 0;
    for (let li = 0; li < rawChunkInfo.lines.length; li++) {
      const line = rawChunkInfo.lines[li];
      if (line.text.trim() === '') {
        consumedLines++;
        consumedBytes += line.rawLength;
        continue;
      }
      let obj: any;
      try {
        obj = JSON.parse(line.text);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not an object');
      } catch {
        malformed++;
        consumedLines++;
        consumedBytes += line.rawLength;
        continue;
      }
      let parsed;
      try {
        parsed = adapter.parseLine(obj, {
          lineNumber: li + 1,
          byteOffset: line.startOffset,
          recordedAt,
          filePath: canonical,
        });
      } catch {
        malformed++;
        consumedLines++;
        consumedBytes += line.rawLength;
        continue;
      }
      if (parsed.session_id && !discoveredSession) discoveredSession = parsed.session_id;
      if (parsed.cwd && !discoveredCwd) discoveredCwd = parsed.cwd;
      if (parsed.agent_version && !discoveredVersion) discoveredVersion = parsed.agent_version;
      const drafts = parsed.events || [];
      if (collected.length > 0 && collected.length + drafts.length > maxEvents) break;
      const lineSha = sha256Hex(line.text);
      drafts.forEach((draft, idx) => {
        const nativeId = draft.native_event_id ? `${draft.native_event_id}` : null;
        collected.push({ draft, line, subIndex: idx, nativeEventId: nativeId });
      });
      consumedLines++;
      consumedBytes += line.rawLength;
      if (collected.length >= maxEvents) break;
    }
    if (consumedBytes === 0) {
      return { file: canonical, agent, trace_id: traceId, source_id: sourceId, generation, record_count: 0, event_count: 0, new_events: 0, status: 'noop', offset: readOffset };
    }
    const endOffset = readOffset + consumedBytes;
    const nativeSession = discoveredSession ?? previousSession ?? null;
    if (reset && discoveredSession && previousSession && discoveredSession !== previousSession) {
      sourceId = uuidV5(installId, `source:${agent}:${discoveredSession}`);
      traceId = traceIdFromSource(sourceId);
      generation = 1;
    } else if (!sourceId) {
      sourceId = uuidV5(installId, nativeSession ? `source:${agent}:${nativeSession}` : `source-path:${agent}:${canonical}`);
      traceId = traceIdFromSource(sourceId);
    }
    const traceIdFinal = traceId!;
    const sourceIdFinal = sourceId!;
    const seqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE source_id = ? AND generation = ?').get(sourceIdFinal, generation) as any;
    let seq = Number(seqRow?.max_seq ?? 0);
    const batchId = newBatchId();
    const dateF = epochFolder(recordedAt);
    const rawMode = cfg.privacy.raw_mode || 'original';
      // Build raw chunks precisely from line texts + newline (preserves normal JSONL records).
    const rawConsumedLines = rawChunkInfo.lines.slice(0, consumedLines);
    const rawTextOriginal = rawConsumedLines.map((l) => l.text).join('\n') + '\n';
    let rawFileText: string | null = null;
    if (rawMode === 'original') rawFileText = rawTextOriginal;
    else if (rawMode === 'redacted') rawFileText = redactString(rawTextOriginal, extraDeny).text;
    else rawFileText = null;
    const rawSha = sha256Hex(rawTextOriginal);
    let rawRel: string | null = null;
    if (rawFileText !== null) {
      rawRel = `raw/${agent}/${dateF.y}/${dateF.m}/${traceIdFinal}/gen-${generation}-${batchId}.jsonl`;
      writeFileAtomic(path.join(tracesDir(root), rawRel), rawFileText, 0o600);
    }
    const projectIds = sourceProjectIds(installId, discoveredCwd || (existing && existing.cwd) || null);
    const nativeSessionToken = nativeSession
      ? (String(nativeSession).startsWith('ns_') ? String(nativeSession) : hmacSession(installId, String(nativeSession), canonical))
      : hmacSession(installId, null, canonical);
    const eventsOut: any[] = [];
    const blobRefsAll: string[] = [];
    const eventIds: string[] = [];
    let lastRawLineByLineOffset = new Map<number, string>();
    const adapterInfo = { name: adapter.name, version: adapter.version, fixture_sha256: sha256Hex(`${adapter.name}@${adapter.version}`).slice(0, 12) };
    for (const item of collected) {
      const { draft, line, subIndex } = item;
      seq++;
      let kind = draft.kind;
      let payloadRaw: Record<string, any> = draft.payload && typeof draft.payload === 'object' ? { ...draft.payload } : {};
      if (!KNOWN_KINDS.has(kind)) {
        payloadRaw = { name: `adapter.${kind}`, data: null };
        kind = 'marker';
      }
      // Local deterministic redaction before blob externalization.
      const red = redactValue(payloadRaw, extraDeny);
      const redactions = new Set<string>(red.redactions || []);
      let payload = red.value;
      const eventBlobRefs: string[] = [];
      const ext = externalizePayload(payload, root, cfg.capture.inline_content_limit ?? 65536, eventBlobRefs);
      payload = ext.payload;
      for (const ref of eventBlobRefs) if (!blobRefsAll.includes(ref)) blobRefsAll.push(ref);
      // Redact free-form text fields again if blob preview brought something back; preview is redacted source.
      const locator = `offset=${line.startOffset},length=${line.rawLength}${subIndex > 0 ? `,sub=${subIndex}` : ''}`;
      const nativeIdForKey = draft.native_event_id ? String(draft.native_event_id) : '';
      const revision = draft.revision ?? 1;
      const eventId = 'evt_' + uuidV5(installId, `event:${sourceIdFinal}:${generation}:${nativeIdForKey}:${locator}:${revision}`).replace(/-/g, '');
      const occurredAt = normalizeOccurredAt(draft.occurred_at, recordedAt);
      const workspace = {
        project_id: projectIds.project_id,
        project_alias: projectIds.project_alias,
        repo_id: projectIds.repo_id,
        worktree_id: projectIds.worktree_id,
        relative_path: draft.workspace_relative_path ?? (payload && typeof payload.path === 'string' ? payload.path : null),
      };
      const actor = draft.actor ?? defaultActor(kind);
      const completion = draft.completion ?? 'complete';
      const event: any = {
        schema_version: '1.1',
        event_id: eventId,
        trace_id: traceIdFinal,
        parent_trace_id: null,
        resume_of: null,
        turn_id: draft.turn_id ?? null,
        actor,
        agent,
        agent_version: discoveredVersion ?? adapter.version,
        source_id: sourceIdFinal,
        source_generation: generation,
        native_session_id: nativeSessionToken,
        seq,
        native_seq: draft.native_seq ?? null,
        kind,
        completion,
        revision,
        supersedes_event_id: null,
        occurred_at: occurredAt,
        recorded_at: recordedAt,
        workspace,
        payload,
        source: {
          native_event_id: draft.native_event_id ?? null,
          native_record_locator: locator,
          raw_ref: rawRel ? `${rawRel}#offset=${line.startOffset}` : null,
          raw_sha256: line.rawSha,
        },
        origin: { kind: 'native', wiki_influenced: false, derived_from_page_id: null },
        privacy: { redactions: [...redactions].sort(), level: 'normalized' },
        adapter: adapterInfo,
        content_sha256: canonicalHash({ kind, payload }),
      };
      eventsOut.push(event);
      eventIds.push(eventId);
    }
    // If no drafts were produced (e.g. reasoning-only lines), still seal a raw-only batch to advance the cursor.
    const eventsText = eventsOut.length ? eventsOut.map((e) => JSON.stringify(e)).join('\n') + '\n' : '';
    const eventsRel = `events/${dateF.y}/${dateF.m}/${traceIdFinal}/${generation}/${batchId}.jsonl`;
    const eventsAbs = path.join(tracesDir(root), eventsRel);
    ensurePrivateDir(path.dirname(eventsAbs));
    writeFileAtomic(eventsAbs, eventsText, 0o600);
    const manifest = {
      manifest_version: 1,
      batch_id: batchId,
      sealed: true,
      sealed_at: nowIsoSec,
      source_id: sourceIdFinal,
      source_generation: generation,
      trace_id: traceIdFinal,
      agent,
      adapter: adapterInfo,
      native_session_id: nativeSessionToken,
      source_path: canonical,
      inode,
      cwd_alias: projectIds.project_alias,
      start_offset: readOffset,
      end_offset: endOffset,
      record_count: consumedLines,
      event_count: eventsOut.length,
      seq_start: eventsOut.length ? eventsOut[0].seq : seq,
      seq_end: eventsOut.length ? eventsOut[eventsOut.length - 1].seq : seq,
      event_ids: eventIds,
      event_ids_sha256: sha256Hex(eventIds.join('\n')),
      raw_path: rawRel,
      raw_sha256: rawSha,
      raw_retained: rawRel !== null,
      raw_mode: rawMode,
      events_path: eventsRel,
      events_sha256: sha256Hex(eventsText),
      blobs: blobRefsAll,
      malformed_lines: malformed,
    };
    const manifestRel = `manifests/${sourceIdFinal}/${generation}/${batchId}.json`;
    const manifestAbs = path.join(tracesDir(root), manifestRel);
    ensurePrivateDir(path.dirname(manifestAbs));
    writeJsonAtomic(manifestAbs, manifest, 0o600);
    // SQLite projection update after sealed manifest.
    db.exec('BEGIN IMMEDIATE');
    let newEvents = 0;
    try {
      for (const ev of eventsOut) {
        const res = db.prepare(`INSERT OR IGNORE INTO events(event_id, source_id, generation, trace_id, seq, kind, completion, occurred_at, content_sha256, event_json, batch_id, created_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          ev.event_id, ev.source_id, ev.source_generation, ev.trace_id, ev.seq, ev.kind, ev.completion,
          ev.occurred_at, ev.content_sha256, JSON.stringify(ev), batchId, recordedAt,
        );
        if (res.changes > 0) newEvents++;
      }
      const srcExisting = db.prepare('SELECT 1 FROM sources WHERE source_id = ? AND generation = ?').get(sourceIdFinal, generation);
      if (srcExisting) {
        db.prepare('UPDATE sources SET agent = ?, native_session_id = ?, trace_id = ?, path = ?, inode = ?, offset = ?, updated_at = ? WHERE source_id = ? AND generation = ?')
          .run(agent, nativeSession ?? nativeSessionToken, traceIdFinal, canonical, inode, endOffset, nowIsoSec, sourceIdFinal, generation);
      } else {
        db.prepare(`INSERT INTO sources(source_id, generation, agent, native_session_id, trace_id, path, inode, offset, updated_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(sourceIdFinal, generation, agent, nativeSession ?? nativeSessionToken, traceIdFinal, canonical, inode, endOffset, nowIsoSec);
      }
      if (malformed > 0) {
        db.prepare('INSERT INTO capture_gaps(agent, path, gap_start, gap_end, reason, created_at) VALUES(?, ?, ?, ?, ?, ?)')
          .run(agent, canonical, readOffset, endOffset, `malformed_lines:${malformed}`, nowIsoSec);
      }
      db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('last_event_at', nowIsoSec);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return {
      file: canonical,
      agent,
      trace_id: traceIdFinal,
      source_id: sourceIdFinal,
      generation,
      batch_id: batchId,
      record_count: consumedLines,
      event_count: eventsOut.length,
      new_events: newEvents,
      status: malformed > 0 ? 'captured_with_malformed_lines' : 'captured',
      offset: endOffset,
      malformed_lines: malformed,
    };
  } finally {
    closeState(db);
  }
}

function defaultActor(kind: string): { kind: string; id: string } {
  if (kind === 'user.message') return { kind: 'user', id: 'user' };
  if (kind === 'assistant.message') return { kind: 'assistant', id: 'assistant' };
  if (kind === 'tool.call') return { kind: 'assistant', id: 'assistant' };
  if (kind === 'tool.result' || kind === 'file.change') return { kind: 'tool', id: 'tool' };
  if (kind === 'error' || kind === 'usage' || kind === 'marker' || kind.startsWith('session.')) return { kind: 'system', id: kind };
  return { kind: 'system', id: 'tracewiki' };
}

export function captureCollect(root: string, opts: { agent?: string } = {}): { files: number; captured: CaptureSummary[]; errors: any[] } {
  const cfg = loadConfig(root);
  const discovered = discoverSourceFiles(root, cfg).filter((d) => !opts.agent || d.agent === opts.agent);
  const captured: CaptureSummary[] = [];
  const errors: any[] = [];
  for (const item of discovered) {
    try {
      const sum = captureImportFile(root, item.file, item.agent);
      if (sum.status !== 'noop') captured.push(sum);
      else captured.push(sum);
    } catch (err: any) {
      errors.push({ file: item.file, agent: item.agent, error: err.message, code: err.code ?? 'CAPTURE_ERROR' });
      try {
        const db = openState(root);
        db.prepare('INSERT INTO capture_gaps(agent, path, reason, created_at) VALUES(?, ?, ?, ?)').run(item.agent, item.file, err.message, nowIso());
        closeState(db);
      } catch { /* ignore */ }
    }
  }
  return { files: discovered.length, captured, errors };
}

export function captureStatus(root: string): any {
  rebuildStateFromManifests(root);
  const db = openState(root);
  let sources: any[] = [];
  let events = 0;
  let traces = 0;
  let gaps: any[] = [];
  try {
    sources = db.prepare('SELECT source_id, generation, agent, trace_id, path, offset, updated_at FROM sources ORDER BY agent, path, generation').all() as any[];
    events = Number((db.prepare('SELECT COUNT(*) AS n FROM events').get() as any)?.n ?? 0);
    traces = Number((db.prepare('SELECT COUNT(DISTINCT trace_id) AS n FROM events').get() as any)?.n ?? 0);
    gaps = db.prepare('SELECT * FROM capture_gaps ORDER BY id DESC LIMIT 50').all() as any[];
  } finally {
    closeState(db);
  }
  const manifests = loadManifests(root);
  const blobRefs = new Set<string>();
  for (const m of manifests) for (const b of m.blobs || []) blobRefs.add(b);
  return {
    raw_mode: loadConfig(root).privacy.raw_mode,
    manifests: manifests.length,
    events,
    traces,
    sources: sources.length,
    blobs: blobRefs.size,
    capture_gap_count: gaps.length,
    source_list: sources,
    gaps,
    last_manifest_at: manifests.length ? manifests[manifests.length - 1].sealed_at : null,
  };
}
