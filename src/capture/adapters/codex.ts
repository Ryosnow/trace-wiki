import type { CaptureAdapter, DraftEvent, AdapterContext, AdapterParseResult } from './types.ts';
import { normalizeTimestamp, tryParseJson, contentToText } from './util.ts';

export const codexAdapter: CaptureAdapter = {
  name: 'codex-rollout-jsonl',
  agent: 'codex',
  version: '1.0.0',
  parseLine(obj: Record<string, any>, ctx: AdapterContext): AdapterParseResult {
    const result: AdapterParseResult = { events: [] };
    const p = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};
    const occurredAt = normalizeTimestamp(obj.timestamp ?? p.timestamp, ctx.recordedAt);
    if (obj.type === 'session_meta' || p.id && (p.cwd || obj.type === 'session_meta')) {
      if (p.id && result.session_id === undefined) result.session_id = String(p.id);
      if (p.cwd) result.cwd = String(p.cwd);
      if (p.cli_version) result.agent_version = String(p.cli_version);
      if (obj.git?.commit_hash) result.turn_id = null;
    }
    const push = (ev: DraftEvent) => result.events.push(ev);
    const base = () => ({
      native_event_id: p.id ?? obj.id ?? null,
      native_seq: p.id ? String(p.id) : null,
      occurred_at: occurredAt,
    });
    if (obj.type === 'session_meta') {
      if (p.id && !result.session_id) result.session_id = String(p.id);
      push({ ...base(), kind: 'session.start', actor: { kind: 'system', id: 'session' }, payload: { reason: 'session_meta' }, completion: 'complete' });
      return result;
    }
    if (obj.type === 'response_item') {
      const ptype = p.type;
      if (ptype === 'message') {
        const role = p.role === 'user' ? 'user' : 'assistant';
        const text = contentToText(p.content);
        push({
          ...base(),
          kind: role === 'user' ? 'user.message' : 'assistant.message',
          actor: { kind: role, id: role },
          payload: role === 'user' ? { text } : { text, finish_reason: p.finish_reason ?? null },
          completion: 'complete',
        });
      } else if (ptype === 'function_call' || ptype === 'custom_tool_call' || ptype === 'local_shell_call') {
        const name = p.name ?? (ptype === 'local_shell_call' ? 'local_shell' : ptype);
        let args = p.arguments ?? p.input ?? p.action ?? {};
        if (typeof args === 'string') {
          const parsed = tryParseJson(args);
          args = parsed === null ? { input: args } : parsed;
        }
        push({
          ...base(),
          kind: 'tool.call',
          actor: { kind: 'assistant', id: 'assistant' },
          payload: { call_id: String(p.call_id ?? p.id ?? ''), tool: String(name), arguments: args },
          completion: 'complete',
        });
      } else if (ptype === 'function_call_output' || ptype === 'custom_tool_call_output' || ptype === 'local_shell_call_output') {
        let output: any = p.output ?? '';
        let exitCode: number | null = null;
        let status: string | null = null;
        let content = output;
        const parsed = tryParseJson(output);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (typeof parsed.exit_code === 'number') exitCode = parsed.exit_code;
          if (typeof parsed.status === 'string') status = parsed.status;
          if (typeof parsed.output === 'string') content = parsed.output;
          else if (typeof parsed.content === 'string') content = parsed.content;
          else if (parsed.output !== undefined) content = contentToText(parsed.output);
        }
        if (exitCode !== null) status = exitCode === 0 ? 'success' : 'error';
        if (!status) status = 'success';
        push({
          ...base(),
          kind: 'tool.result',
          actor: { kind: 'tool', id: 'tool' },
          payload: {
            call_id: String(p.call_id ?? p.id ?? ''),
            status,
            content: contentToText(content),
            result_complete: true,
            exit_code: exitCode,
            execution_kind: ptype.includes('shell') ? 'shell' : null,
            started_at: null,
            finished_at: occurredAt,
          },
          completion: status === 'error' ? 'failed' : 'complete',
        });
      } else if (ptype === 'reasoning' || ptype === 'reasoning_summary') {
        // Reasoning is deliberately excluded from normalized events.
      } else {
        push({ ...base(), kind: 'marker', payload: { name: `codex.response_item.${String(ptype ?? 'unknown')}`, data: null }, completion: 'complete' });
      }
      return result;
    }
    if (obj.type === 'event_msg') {
      const etype = p.type;
      if (etype === 'user_message') {
        push({ ...base(), kind: 'user.message', actor: { kind: 'user', id: 'user' }, payload: { text: String(p.message ?? p.text ?? '') }, completion: 'complete' });
      } else if (etype === 'agent_message') {
        push({ ...base(), kind: 'assistant.message', actor: { kind: 'assistant', id: 'assistant' }, payload: { text: String(p.message ?? p.text ?? ''), finish_reason: null }, completion: 'complete' });
      } else if (etype === 'token_count') {
        const info = p.info?.total_token_usage ?? p.info ?? {};
        push({ ...base(), kind: 'usage', actor: { kind: 'system', id: 'usage' }, payload: { input_tokens: info.input_tokens ?? null, output_tokens: info.output_tokens ?? null }, completion: 'complete' });
      } else if (etype !== 'task_started' && etype !== 'task_complete' && etype !== 'turn_started' && etype !== 'turn_complete') {
        push({ ...base(), kind: 'marker', payload: { name: `codex.event_msg.${String(etype ?? 'unknown')}`, data: null }, completion: 'complete' });
      }
      return result;
    }
    if (obj.type === 'turn_context') {
      if (p.cwd && !result.cwd) result.cwd = String(p.cwd);
      return result;
    }
    push({ ...base(), kind: 'marker', payload: { name: `codex.${String(obj.type ?? 'unknown')}`, data: null }, completion: 'complete' });
    return result;
  },
};
