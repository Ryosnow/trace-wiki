import { sha256Hex, uuidV5 } from '../util/ids.ts';
import { nowIso } from '../util/time.ts';
import { openState, closeState } from '../state/db.ts';

export interface Candidate {
  candidate_id: string;
  revision: string;
  trace_id: string;
  rule_id: string;
  labels: string[];
  primary_anchor_event_id: string;
  event_ids: string[];
  title_hint: string;
  summary: string;
  workspace: any;
  created_at?: string;
}

export interface CandidateBuildOptions {
  installId: string;
  pinPattern?: RegExp;
  nowMs?: number;
}

const DEFAULT_PIN = /(记住|记下|别忘了|以后参考|以后都用|remember this|remember that|keep in mind|for future reference)/i;
const DECISION_HINT = /(决定|选择|采用|放弃|改用|换成|权衡|decided|chose|chosen|instead of|rather than|we will use|opted for)/i;
const REASON_HINT = /(因为|理由|由于|因为这是|because|since|due to|reason)/i;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\S+/gm;
const GREETING = /^(hi|hello|hey|thanks|thank you|ok|okay|你好|嗨|谢谢|好的|嗯)[\s!！。.?,，]*$/i;

export function textOfEvent(ev: any): string {
  const p = ev?.payload || {};
  if (typeof p.text === 'string') return p.text;
  if (typeof p.message === 'string') return p.message;
  if (typeof p.content === 'string') return p.content;
  if (typeof p.output === 'string') return p.output;
  return '';
}

function stringifyArgs(args: any): string {
  if (typeof args === 'string') return args;
  if (args && typeof args === 'object') {
    if (typeof args.command === 'string') return args.command;
    if (typeof args.cmd === 'string') return args.cmd;
    if (Array.isArray(args.argv)) return args.argv.join(' ');
    if (typeof args.input === 'string') return args.input;
    try { return JSON.stringify(args); } catch { return ''; }
  }
  return '';
}

function normalizeCommand(cmd: string): string {
  return cmd.trim().replace(/\s+/g, ' ');
}

function errorFingerprint(text: string): string {
  return text.toLowerCase()
    .replace(/[0-9a-f]{8,}/g, '<hex>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function eventTimeMs(ev: any): number {
  const t = Date.parse(ev?.occurred_at || ev?.recorded_at || '');
  return Number.isFinite(t) ? t : 0;
}

function makeCandidate(opts: {
  installId: string;
  traceId: string;
  ruleId: string;
  primaryAnchor: string;
  eventIds: string[];
  labels: string[];
  eventsById: Map<string, any>;
  titleHint: string;
  summary: string;
  now?: string;
}): Candidate | null {
  const uniq: string[] = [];
  for (const id of opts.eventIds) {
    if (id && !uniq.includes(id) && opts.eventsById.has(id)) uniq.push(id);
  }
  if (uniq.length === 0 || !opts.primaryAnchor) return null;
  const content = uniq.map((id) => `${id}:${opts.eventsById.get(id)?.content_sha256 || ''}`).join('|');
  const revision = sha256Hex(content);
  const candidateId = 'cand_' + uuidV5(opts.installId, `${opts.traceId}:${opts.primaryAnchor}:${opts.ruleId}`);
  const first = opts.eventsById.get(uniq[0]);
  return {
    candidate_id: candidateId,
    revision,
    trace_id: opts.traceId,
    rule_id: opts.ruleId,
    labels: opts.labels,
    primary_anchor_event_id: opts.primaryAnchor,
    event_ids: uniq,
    title_hint: opts.titleHint,
    summary: opts.summary,
    workspace: first?.workspace ?? null,
    created_at: opts.now || nowIso(),
  };
}

export function buildCandidates(events: any[], options: CandidateBuildOptions): Candidate[] {
  const installId = options.installId;
  const pinPattern = options.pinPattern ?? DEFAULT_PIN;
  const now = nowIso();
  const byTrace = new Map<string, any[]>();
  for (const ev of events || []) {
    if (!ev || !ev.trace_id || !ev.event_id) continue;
    if (ev.completion === 'partial') continue;
    if (ev.origin && ev.origin.kind && ev.origin.kind !== 'native') continue;
    const arr = byTrace.get(ev.trace_id) || [];
    arr.push(ev);
    byTrace.set(ev.trace_id, arr);
  }
  for (const arr of byTrace.values()) {
    arr.sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  }
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const add = (c: Candidate | null) => {
    if (!c) return;
    const key = `${c.candidate_id}:${c.revision}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(c);
  };

  for (const [traceId, traceEvents] of byTrace.entries()) {
    const eventsById = new Map<string, any>();
    for (const ev of traceEvents) eventsById.set(ev.event_id, ev);
    const callsByCallId = new Map<string, any>();
    for (const ev of traceEvents) {
      if (ev.kind === 'tool.call' && ev.payload?.call_id) callsByCallId.set(String(ev.payload.call_id), ev);
    }
    const commandForResult = (resultEv: any): string => {
      const callId = resultEv.payload?.call_id;
      const call = callId ? callsByCallId.get(String(callId)) : null;
      const cmd = call ? stringifyArgs(call.payload?.arguments) : '';
      return normalizeCommand(cmd || (typeof resultEv.payload?.command === 'string' ? resultEv.payload.command : ''));
    };

    // R2: explicit user pin.
    for (let i = 0; i < traceEvents.length; i++) {
      const ev = traceEvents[i];
      if (ev.kind !== 'user.message') continue;
      if (ev.actor?.kind && ev.actor.kind !== 'user') continue;
      const text = textOfEvent(ev);
      if (pinPattern.test(text)) {
        add(makeCandidate({
          installId, traceId, ruleId: 'R2', primaryAnchor: ev.event_id, eventIds: [ev.event_id],
          labels: ['user-pin'], eventsById, titleHint: text.slice(0, 80), summary: 'User explicitly asked to remember this.', now,
        }));
      }
    }

    // R1: verification loop (failed shell -> later successful same command).
    const results = traceEvents
      .map((ev, idx) => ({ ev, idx }))
      .filter(({ ev }) => ev.kind === 'tool.result' && typeof ev.payload?.exit_code === 'number' && ev.payload?.result_complete !== false);
    for (const fail of results) {
      if (fail.ev.payload.exit_code === 0) continue;
      const failCmd = commandForResult(fail.ev);
      if (!failCmd) continue;
      for (const succ of results) {
        if (succ.idx <= fail.idx) continue;
        if (succ.idx - fail.idx > 50) break;
        if (succ.ev.payload.exit_code !== 0) continue;
        const succCmd = commandForResult(succ.ev);
        if (!succCmd || succCmd !== failCmd) continue;
        const tFail = eventTimeMs(fail.ev);
        const tSucc = eventTimeMs(succ.ev);
        if (tFail && tSucc && tSucc - tFail > 30 * 60 * 1000) continue;
        const failWs = fail.ev.workspace || {};
        const succWs = succ.ev.workspace || {};
        if (failWs.repo_id && succWs.repo_id && failWs.repo_id !== succWs.repo_id) continue;
        if (failWs.worktree_id && succWs.worktree_id && failWs.worktree_id !== succWs.worktree_id) continue;
        const middleChanges = traceEvents.slice(fail.idx + 1, succ.idx).filter((e) => e.kind === 'file.change').map((e) => e.event_id);
        add(makeCandidate({
          installId, traceId, ruleId: 'R1', primaryAnchor: fail.ev.event_id,
          eventIds: [fail.ev.event_id, ...middleChanges.slice(0, 4), succ.ev.event_id],
          labels: ['verified-fix'], eventsById,
          titleHint: `Command failed then succeeded: ${failCmd.slice(0, 60)}`,
          summary: `Command "${failCmd.slice(0, 120)}" exited ${fail.ev.payload.exit_code} then exited 0 within the same trace.`,
          now,
        }));
        break;
      }
    }

    // R3: decision clue in native user/assistant text.
    for (let i = 0; i < traceEvents.length; i++) {
      const ev = traceEvents[i];
      if (ev.kind !== 'user.message' && ev.kind !== 'assistant.message') continue;
      if (ev.actor?.kind && ev.actor.kind !== 'user' && ev.actor.kind !== 'assistant') continue;
      const text = textOfEvent(ev);
      if (!text) continue;
      const decision = DECISION_HINT.test(text);
      const reason = REASON_HINT.test(text);
      const itemMatches = text.match(LIST_ITEM);
      if (decision && reason && itemMatches && itemMatches.length >= 2) {
        const start = Math.max(0, i - 5);
        const end = Math.min(traceEvents.length - 1, i + 5);
        const windowIds = traceEvents.slice(start, end + 1).map((e) => e.event_id);
        add(makeCandidate({
          installId, traceId, ruleId: 'R3', primaryAnchor: ev.event_id, eventIds: windowIds,
          labels: ['decision-candidate'], eventsById, titleHint: text.split('\n')[0].slice(0, 80),
          summary: 'Message contains decision keywords, enumerated alternatives, and a reason clue.', now,
        }));
      }
    }

    // R5: operation sequence (2-8 paired tool calls/results with successful end + file.change/test marker).
    const pairs: { call: any; result: any }[] = [];
    const callById = callsByCallId;
    for (const ev of traceEvents) {
      if (ev.kind !== 'tool.result') continue;
      const call = ev.payload?.call_id ? callById.get(String(ev.payload.call_id)) : null;
      if (call) pairs.push({ call, result: ev });
    }
    if (pairs.length >= 2) {
      const lastPair = pairs[Math.min(pairs.length, 8) - 1];
      const lastResult = lastPair.result;
      const hasSuccessEnd = lastResult.payload?.result_complete !== false && lastResult.payload?.exit_code === 0;
      const hasFileOrTest = traceEvents.some((e) => e.kind === 'file.change' || (e.kind === 'marker' && /test|pytest|jest|vitest/i.test(String(e.payload?.name || ''))));
      if (hasSuccessEnd && hasFileOrTest) {
        const usedPairs = pairs.slice(0, 8);
        const ids: string[] = [];
        for (const p of usedPairs) { ids.push(p.call.event_id, p.result.event_id); }
        add(makeCandidate({
          installId, traceId, ruleId: 'R5', primaryAnchor: usedPairs[0].call.event_id, eventIds: ids,
          labels: ['playbook-candidate'], eventsById, titleHint: `Tool sequence (${usedPairs.length} paired operations)`,
          summary: 'A bounded, paired tool sequence ended with a completed successful result and file/test change.', now,
        }));
      }
    }

    // R6: handoff at an episode boundary with unfinished work and a recent non-greeting user goal.
    const hasBoundary = traceEvents.some((e) => e.kind === 'session.end') || traceEvents.length >= 20;
    if (hasBoundary) {
      const recent = traceEvents.slice(-20);
      const userGoal = [...recent].reverse().find((e) => e.kind === 'user.message' && !GREETING.test(textOfEvent(e).trim()));
      const unmatchedCall = traceEvents.some((e) => {
        if (e.kind !== 'tool.call') return false;
        const cid = e.payload?.call_id;
        return cid && !traceEvents.some((r) => r.kind === 'tool.result' && r.payload?.call_id === cid);
      });
      const unfinishedText = traceEvents.some((e) => {
        if (e.kind === 'marker' && /unfinished|todo|pending|handoff/i.test(String(e.payload?.name || ''))) return true;
        if (e.kind === 'assistant.message' && /(todo|未完成|待续|待办|next step|follow[- ]?up)/i.test(textOfEvent(e))) return true;
        return false;
      });
      if (userGoal && (unmatchedCall || unfinishedText)) {
        const lastTurn = traceEvents.slice(-8).map((e) => e.event_id);
        add(makeCandidate({
          installId, traceId, ruleId: 'R6', primaryAnchor: userGoal.event_id, eventIds: lastTurn,
          labels: ['handoff'], eventsById, titleHint: textOfEvent(userGoal).slice(0, 80),
          summary: 'Episode reached a boundary with a clear user goal and unfinished work indicators.', now,
        }));
      }
    }
  }

  // R4: independent recurrence across distinct traces (native, non-wiki-influenced).
  const fpToTrace = new Map<string, { traceId: string; event: any }>();
  for (const [traceId, traceEvents] of byTrace.entries()) {
    for (const ev of traceEvents) {
      if (ev.origin && (ev.origin.kind !== 'native' || ev.origin.wiki_influenced)) continue;
      let errText = '';
      if (ev.kind === 'error') errText = String(ev.payload?.message ?? '');
      else if (ev.kind === 'tool.result' && (ev.payload?.status === 'error' || (typeof ev.payload?.exit_code === 'number' && ev.payload.exit_code !== 0))) {
        errText = String(ev.payload?.content ?? '').split('\n')[0] || `exit ${ev.payload?.exit_code}`;
      }
      if (!errText) continue;
      const fp = errorFingerprint(errText);
      if (!fp) continue;
      const existing = fpToTrace.get(fp);
      if (!existing) {
        fpToTrace.set(fp, { traceId, event: ev });
        // Track multiple traces by a compound key.
        fpToTrace.set(`${fp}\u0000trace\u0000${traceId}`, { traceId, event: ev });
      } else {
        fpToTrace.set(`${fp}\u0000trace\u0000${traceId}`, { traceId, event: ev });
      }
    }
  }
  const byFp = new Map<string, { traceId: string; event: any }[]>();
  for (const [key, val] of fpToTrace.entries()) {
    const parts = key.split('\u0000');
    if (parts.length === 3) {
      const fp = parts[0];
      const arr = byFp.get(fp) || [];
      arr.push(val);
      byFp.set(fp, arr);
    }
  }
  for (const [fp, entries] of byFp.entries()) {
    if (entries.length < 2) continue;
    const sorted = entries.sort((a, b) => a.traceId.localeCompare(b.traceId));
    const uniqueTrace = [...new Set(sorted.map((e) => e.traceId))];
    if (uniqueTrace.length < 2) continue;
    const anchors = sorted.slice(0, 5);
    const eventsById = new Map<string, any>();
    for (const a of anchors) eventsById.set(a.event.event_id, a.event);
    const candidate = makeCandidate({
      installId,
      traceId: anchors[0].traceId,
      ruleId: 'R4',
      primaryAnchor: anchors[0].event.event_id,
      eventIds: anchors.map((a) => a.event.event_id),
      labels: ['recurrence'],
      eventsById,
      titleHint: `Recurring error: ${fp.slice(0, 60)}`,
      summary: `Same normalized error fingerprint observed in ${uniqueTrace.length} independent traces.`,
      now,
    });
    if (candidate) {
      candidate.revision = sha256Hex(anchors.map((a) => `${a.event.event_id}:${a.event.content_sha256 || ''}`).join('|'));
      add(candidate);
    }
  }
  return candidates;
}

export function storeCandidates(root: string, candidates: Candidate[]): number {
  const db = openState(root);
  let inserted = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = nowIso();
      for (const c of candidates) {
        const res = db.prepare(`
          INSERT OR IGNORE INTO candidates(candidate_id, revision, trace_id, rule_id, primary_anchor_event_id, event_ids_json, labels_json, candidate_json, status, created_at, updated_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
        `).run(
          c.candidate_id, c.revision, c.trace_id, c.rule_id, c.primary_anchor_event_id,
          JSON.stringify(c.event_ids), JSON.stringify(c.labels), JSON.stringify(c), c.created_at || now, now,
        );
        if (res.changes > 0) inserted++;
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    closeState(db);
  }
  return inserted;
}

export function loadEvents(root: string): any[] {
  const db = openState(root);
  try {
    const rows = db.prepare('SELECT event_json FROM events ORDER BY trace_id, seq').all() as any[];
    const out: any[] = [];
    for (const row of rows) {
      try { out.push(JSON.parse(row.event_json)); } catch { /* ignore */ }
    }
    return out;
  } finally {
    closeState(db);
  }
}

export function loadEventsByIds(root: string, ids: string[]): any[] {
  if (ids.length === 0) return [];
  const db = openState(root);
  try {
    const out: any[] = [];
    for (const id of ids) {
      const row = db.prepare('SELECT event_json FROM events WHERE event_id = ?').get(id) as any;
      if (row) {
        try { out.push(JSON.parse(row.event_json)); } catch { /* ignore */ }
      }
    }
    return out;
  } finally {
    closeState(db);
  }
}

export function listPendingCandidates(root: string): any[] {
  const db = openState(root);
  try {
    const rows = db.prepare("SELECT candidate_json, status FROM candidates WHERE status = 'pending' ORDER BY created_at, candidate_id").all() as any[];
    const out: any[] = [];
    for (const row of rows) {
      try {
        const c = JSON.parse(row.candidate_json);
        c.status = row.status;
        out.push(c);
      } catch { /* ignore */ }
    }
    return out;
  } finally {
    closeState(db);
  }
}

export function setCandidateStatus(root: string, candidateId: string, revision: string, status: string): void {
  const db = openState(root);
  try {
    db.prepare('UPDATE candidates SET status = ?, updated_at = ? WHERE candidate_id = ? AND revision = ?')
      .run(status, nowIso(), candidateId, revision);
  } finally {
    closeState(db);
  }
}
