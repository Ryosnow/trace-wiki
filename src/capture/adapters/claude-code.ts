import type { CaptureAdapter, DraftEvent, AdapterContext, AdapterParseResult } from './types.ts';
import { normalizeTimestamp } from './util.ts';

function contentText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (typeof b === 'string') return b;
      if (b && b.type === 'text') return String(b.text ?? '');
      if (b && b.type === 'tool_result') return contentText(b.content);
      return '';
    }).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') return JSON.stringify(content);
  return '';
}

export const claudeCodeAdapter: CaptureAdapter = {
  name: 'claude-code-jsonl',
  agent: 'claude-code',
  version: '1.0.0',
  parseLine(obj: Record<string, any>, ctx: AdapterContext): AdapterParseResult {
    const result: AdapterParseResult = { events: [] };
    const sessionId = obj.sessionId ?? obj.session_id ?? obj.message?.sessionId ?? null;
    if (sessionId) result.session_id = String(sessionId);
    if (obj.cwd) result.cwd = String(obj.cwd);
    if (obj.version) result.agent_version = String(obj.version);
    const occurredAt = normalizeTimestamp(obj.timestamp ?? obj.created_at ?? obj.time, ctx.recordedAt);
    const uuid = obj.uuid ?? obj.id ?? null;
    const base = (): Partial<DraftEvent> => ({
      native_event_id: uuid ? String(uuid) : null,
      occurred_at: occurredAt,
      turn_id: obj.turnId ?? obj.turn_id ?? null,
    });

    const push = (ev: DraftEvent) => result.events.push(ev);
    const type = obj.type;
    if (type === 'user' || type === 'assistant') {
      const isUser = type === 'user';
      const content = obj.message?.content ?? obj.content;
      if (typeof content === 'string') {
        if (isUser) {
          push({ ...base(), kind: 'user.message', actor: { kind: 'user', id: 'user' }, payload: { text: content }, completion: 'complete' });
        } else {
          push({ ...base(), kind: 'assistant.message', actor: { kind: 'assistant', id: 'assistant' }, payload: { text: content, finish_reason: obj.message?.stop_reason ?? null }, completion: 'complete' });
        }
      } else if (Array.isArray(content)) {
        content.forEach((block: any) => {
          if (!block || typeof block !== 'object') return;
          if (block.type === 'text') {
            if (isUser) push({ ...base(), kind: 'user.message', actor: { kind: 'user', id: 'user' }, payload: { text: String(block.text ?? '') }, completion: 'complete' });
            else push({ ...base(), kind: 'assistant.message', actor: { kind: 'assistant', id: 'assistant' }, payload: { text: String(block.text ?? ''), finish_reason: obj.message?.stop_reason ?? null }, completion: 'complete' });
          } else if (block.type === 'tool_use') {
            push({
              ...base(),
              kind: 'tool.call',
              actor: { kind: 'assistant', id: 'assistant' },
              payload: { call_id: String(block.id ?? ''), tool: String(block.name ?? ''), arguments: block.input ?? {} },
              completion: 'complete',
            });
          } else if (block.type === 'tool_result') {
            const status = block.is_error ? 'error' : 'success';
            push({
              ...base(),
              kind: 'tool.result',
              actor: { kind: 'tool', id: 'tool' },
              payload: {
                call_id: String(block.tool_use_id ?? ''),
                status,
                content: contentText(block.content),
                result_complete: true,
                exit_code: typeof block.exit_code === 'number' ? block.exit_code : null,
                execution_kind: null,
                started_at: null,
                finished_at: null,
              },
              completion: status === 'error' ? 'failed' : 'complete',
            });
          } else if (block.type === 'thinking' || block.type === 'reasoning') {
            // Reasoning is excluded from normalized events; raw keeps it if raw_mode=original.
          } else {
            push({ ...base(), kind: 'marker', payload: { name: `claude.${block.type ?? 'unknown'}`, data: null }, completion: 'complete' });
          }
        });
      }
      const usage = obj.message?.usage;
      if (usage && typeof usage === 'object') {
        push({
          ...base(),
          kind: 'usage',
          actor: { kind: 'system', id: 'usage' },
          payload: { input_tokens: usage.input_tokens ?? null, output_tokens: usage.output_tokens ?? null },
          completion: 'complete',
        });
      }
      return result;
    }
    if (type === 'system') {
      if (obj.subtype === 'init') {
        push({ ...base(), kind: 'session.start', actor: { kind: 'system', id: 'session' }, payload: { reason: 'init' }, completion: 'complete' });
      }
      return result;
    }
    if (type === 'summary') return result;
    push({ ...base(), kind: 'marker', payload: { name: `claude.${String(type ?? 'unknown')}`, data: null }, completion: 'complete' });
    return result;
  },
};
