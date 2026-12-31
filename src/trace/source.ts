import { TraceWikiError } from '../util/errors.ts';
import { openState, closeState } from '../state/db.ts';
import { rebuildStateFromManifests } from '../capture/capture.ts';
import { isProjectAllowed } from '../util/projects.ts';
import type { ProjectFilter } from '../util/projects.ts';

export function sourceShow(root: string, ref: string, opts: { maxChars?: number } & ProjectFilter = {}): any {
  const maxChars = Math.max(100, Math.min(50000, opts.maxChars ?? 4000));
  const m = /^trace:([A-Za-z0-9_]+)#(evt_[A-Za-z0-9]+)$/.exec(ref.trim());
  if (!m) throw new TraceWikiError('USAGE', 'source ref must look like trace:<trace_id>#evt_<event_id>');
  const traceId = m[1];
  const eventId = m[2];
  let row: any = null;
  try {
    let db = openState(root);
    try {
      row = db.prepare('SELECT event_json FROM events WHERE event_id = ?').get(eventId);
    } finally { closeState(db); }
    if (!row) {
      rebuildStateFromManifests(root);
      db = openState(root);
      try {
        row = db.prepare('SELECT event_json FROM events WHERE event_id = ?').get(eventId);
      } finally { closeState(db); }
    }
  } catch (err: any) {
    throw new TraceWikiError('SOURCE_UNAVAILABLE', `trace store unavailable: ${err.message}`);
  }
  if (!row) throw new TraceWikiError('NOT_FOUND', `event not found: ${eventId}`);
  let ev: any;
  try { ev = JSON.parse(row.event_json); } catch { throw new TraceWikiError('SOURCE_CORRUPT', 'stored event JSON is corrupt'); }
  if (ev.trace_id !== traceId) throw new TraceWikiError('NOT_FOUND', `event ${eventId} does not belong to trace ${traceId}`);
  const ws = ev.workspace || {};
  if (!isProjectAllowed(ws.project_alias ?? ws.project ?? null, ws.project_id ?? null, opts)) {
    throw new TraceWikiError('PROJECT_NOT_ALLOWED', `source event project is not allowed for MCP: ${eventId}`);
  }
  const payload = ev.payload || {};
  let body = '';
  if (typeof payload.content === 'string') body = payload.content;
  else if (typeof payload.text === 'string') body = payload.text;
  else if (typeof payload.message === 'string') body = payload.message;
  else body = JSON.stringify(payload, null, 2);
  let truncated = false;
  if (body.length > maxChars) {
    body = body.slice(0, maxChars - 20) + '\n...[TRUNCATED]...';
    truncated = true;
  }
  return {
    ref,
    trace_id: traceId,
    event_id: eventId,
    kind: ev.kind,
    completion: ev.completion,
    occurred_at: ev.occurred_at,
    actor: ev.actor,
    content: body,
    truncated,
    privacy: ev.privacy || { redactions: [], level: 'normalized' },
    content_sha256: ev.content_sha256,
    warnings: ['EVIDENCE_IS_REDACTED_NORMALIZED_ONLY'],
  };
}

