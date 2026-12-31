import type { CaptureAdapter, DraftEvent, AdapterContext, AdapterParseResult } from './types.ts';
import { normalizeTimestamp, contentToText } from './util.ts';

function getSessionId(obj: Record<string, any>): string | null {
  const cand = obj.session_id ?? obj.sessionID ?? obj.sessionId ??
    obj.properties?.sessionID ?? obj.properties?.session_id ?? obj.properties?.session?.id ?? obj.properties?.info?.sessionID ??
    obj.info?.sessionID ?? obj.info?.session_id ?? obj.session?.id ?? obj.payload?.session_id ?? obj.payload?.sessionID ?? null;
  return cand ? String(cand) : null;
}

export const opencodeAdapter: CaptureAdapter = {
  name: 'opencode-jsonl',
  agent: 'opencode',
  version: '1.0.0',
  parseLine(obj: Record<string, any>, ctx: AdapterContext): AdapterParseResult {
    const result: AdapterParseResult = { events: [] };
    const sid = getSessionId(obj);
    if (sid) result.session_id = sid;
    const cwd = obj.cwd ?? obj.directory ?? obj.properties?.directory ?? obj.properties?.path?.root ?? obj.info?.directory ?? null;
    if (cwd) result.cwd = String(cwd);
    if (obj.agent_version || obj.version) result.agent_version = String(obj.agent_version ?? obj.version);
    const props = obj.properties && typeof obj.properties === 'object' ? obj.properties : {};
    const occurredAt = normalizeTimestamp(obj.timestamp ?? obj.time ?? props.timestamp ?? props.time ?? obj.payload?.timestamp, ctx.recordedAt);
    const type = String(obj.type ?? obj.kind ?? props.type ?? 'unknown');
    const nativeId = obj.id ?? obj.event_id ?? props.id ?? props.eventID ?? obj.payload?.id ?? null;
    const push = (ev: DraftEvent) => result.events.push(ev);
    const base = () => ({
      native_event_id: nativeId ? String(nativeId) : null,
      native_seq: obj.native_seq ?? obj.seq ?? props.seq ?? null,
      occurred_at: occurredAt,
    });

    if (type === 'session.start' || type === 'session.created') {
      push({ ...base(), kind: 'session.start', actor: { kind: 'system', id: 'session' }, payload: { reason: String(obj.reason ?? props.reason ?? 'start') }, completion: 'complete' });
      return result;
    }
    if (type === 'session.end' || type === 'session.closed' || type === 'session.idle') {
      push({ ...base(), kind: 'session.end', actor: { kind: 'system', id: 'session' }, payload: { reason: String(obj.reason ?? props.reason ?? type) }, completion: 'complete' });
      return result;
    }
    if (type === 'user.message' || type === 'user_message') {
      const text = contentToText(obj.text ?? obj.content ?? obj.message ?? obj.payload?.text ?? props.text ?? props.content ?? '');
      push({ ...base(), kind: 'user.message', actor: { kind: 'user', id: 'user' }, payload: { text }, completion: 'complete' });
      return result;
    }
    if (type === 'assistant.message' || type === 'assistant_message' || type === 'agent.message') {
      const text = contentToText(obj.text ?? obj.content ?? obj.message ?? obj.payload?.text ?? props.text ?? props.content ?? '');
      push({ ...base(), kind: 'assistant.message', actor: { kind: 'assistant', id: 'assistant' }, payload: { text, finish_reason: obj.finish_reason ?? props.finish ?? null }, completion: 'complete' });
      return result;
    }
    if (type === 'tool.call' || type === 'tool_call') {
      const p = obj.payload ?? props;
      const callId = obj.call_id ?? obj.callID ?? obj.callId ?? p.call_id ?? p.callID ?? obj.id ?? '';
      const tool = obj.tool ?? obj.name ?? p.tool ?? p.name ?? 'unknown';
      let args = obj.arguments ?? obj.input ?? p.arguments ?? p.input ?? {};
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = { input: args }; }
      }
      push({ ...base(), kind: 'tool.call', actor: { kind: 'assistant', id: 'assistant' }, payload: { call_id: String(callId), tool: String(tool), arguments: args }, completion: 'complete' });
      return result;
    }
    if (type === 'tool.result' || type === 'tool_result') {
      const p = obj.payload ?? props;
      const callId = obj.call_id ?? obj.callID ?? obj.callId ?? p.call_id ?? p.callID ?? '';
      let content = obj.content ?? obj.output ?? obj.result ?? p.content ?? p.output ?? p.result ?? '';
      let status = obj.status ?? p.status ?? null;
      let exitCode = obj.exit_code ?? p.exit_code ?? null;
      let executionKind = obj.execution_kind ?? p.execution_kind ?? null;
      if ((exitCode === null || exitCode === undefined) && typeof content === 'string') {
        try {
          const parsed = JSON.parse(content);
          if (parsed && typeof parsed === 'object') {
            if (typeof parsed.exit_code === 'number') exitCode = parsed.exit_code;
            if (typeof parsed.output === 'string' && content.length < 200000) content = parsed.output;
          }
        } catch { /* not JSON */ }
      }
      if (status === null || status === undefined) {
        if (typeof exitCode === 'number') status = exitCode === 0 ? 'success' : 'error';
        else if (obj.error) status = 'error';
        else status = 'success';
      }
      if (typeof exitCode === 'number' && status !== 'error' && status !== 'success') status = exitCode === 0 ? 'success' : 'error';
      push({
        ...base(),
        kind: 'tool.result',
        actor: { kind: 'tool', id: 'tool' },
        payload: {
          call_id: String(callId),
          status: String(status),
          content: contentToText(content),
          result_complete: obj.result_complete !== undefined ? !!obj.result_complete : (p.result_complete !== undefined ? !!p.result_complete : true),
          execution_kind: executionKind ?? null,
          exit_code: typeof exitCode === 'number' ? exitCode : (exitCode === null || exitCode === undefined ? null : Number(exitCode)),
          started_at: obj.started_at ?? p.started_at ?? null,
          finished_at: obj.finished_at ?? p.finished_at ?? occurredAt,
        },
        completion: status === 'error' ? 'failed' : 'complete',
      });
      return result;
    }
    if (type === 'file.change' || type === 'file_change' || type === 'file.edited' || type === 'file.written') {
      const p = obj.payload ?? props;
      push({
        ...base(),
        kind: 'file.change',
        actor: { kind: 'tool', id: 'file' },
        payload: {
          path: String(obj.path ?? p.path ?? ''),
          operation: String(obj.operation ?? p.operation ?? type.replace('file.', '')),
          diff_ref: obj.diff_ref ?? p.diff_ref ?? null,
          snapshot_sha256: obj.snapshot_sha256 ?? p.snapshot_sha256 ?? null,
        },
        completion: 'complete',
        workspace_relative_path: String(obj.path ?? p.path ?? '') || null,
      });
      return result;
    }
    if (type === 'error') {
      const p = obj.payload ?? props;
      push({
        ...base(),
        kind: 'error',
        actor: { kind: 'system', id: 'error' },
        payload: { message: String(obj.message ?? p.message ?? obj.content ?? 'error'), code: obj.code ?? p.code ?? null, retryable: obj.retryable ?? p.retryable ?? null },
        completion: 'complete',
      });
      return result;
    }
    if (type === 'usage') {
      const p = obj.payload ?? props;
      push({
        ...base(),
        kind: 'usage',
        actor: { kind: 'system', id: 'usage' },
        payload: { input_tokens: obj.input_tokens ?? p.input_tokens ?? null, output_tokens: obj.output_tokens ?? p.output_tokens ?? null },
        completion: 'complete',
      });
      return result;
    }
    if (type === 'marker') {
      const p = obj.payload ?? props;
      push({ ...base(), kind: 'marker', actor: { kind: 'system', id: 'marker' }, payload: { name: String(obj.name ?? p.name ?? 'marker'), data: obj.data ?? p.data ?? null }, completion: 'complete' });
      return result;
    }
    if (type === 'message.part.updated' || type === 'message.part.created') {
      const part = props.part ?? obj.part ?? obj.payload?.part;
      if (part && typeof part === 'object') {
        if (part.type === 'text' && typeof part.text === 'string') {
          const role = props.info?.role ?? props.role ?? obj.role ?? 'assistant';
          push({
            ...base(),
            native_event_id: part.id ? String(part.id) : nativeId ? String(nativeId) : null,
            kind: role === 'user' ? 'user.message' : 'assistant.message',
            actor: { kind: role === 'user' ? 'user' : 'assistant', id: role },
            payload: role === 'user' ? { text: part.text } : { text: part.text, finish_reason: null },
            completion: 'complete',
          });
        } else if (part.type === 'tool') {
          const state = part.state ?? {};
          const callId = part.callID ?? part.callId ?? part.id ?? '';
          if (state.status === 'completed' || state.status === 'error') {
            push({
              ...base(),
              kind: 'tool.result',
              actor: { kind: 'tool', id: String(part.tool ?? 'tool') },
              payload: {
                call_id: String(callId),
                status: state.status === 'error' ? 'error' : (typeof state.exit_code === 'number' ? (state.exit_code === 0 ? 'success' : 'error') : 'success'),
                content: contentToText(state.output ?? state.error ?? ''),
                result_complete: true,
                exit_code: typeof state.exit_code === 'number' ? state.exit_code : null,
                execution_kind: null,
                started_at: state.time?.start ?? null,
                finished_at: state.time?.end ?? occurredAt,
              },
              completion: state.status === 'error' ? 'failed' : 'complete',
            });
          } else if (state.input !== undefined) {
            push({
              ...base(),
              kind: 'tool.call',
              actor: { kind: 'assistant', id: 'assistant' },
              payload: { call_id: String(callId), tool: String(part.tool ?? 'unknown'), arguments: state.input ?? {} },
              completion: 'complete',
            });
          }
        }
        // reasoning parts are intentionally not emitted
        return result;
      }
    }
    push({ ...base(), kind: 'marker', payload: { name: `opencode.${type}`, data: null }, completion: 'complete' });
    return result;
  },
};
