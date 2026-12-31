export interface AdapterContext {
  lineNumber: number;
  byteOffset: number;
  recordedAt: string;
  filePath: string;
}

export interface DraftEvent {
  kind: string;
  payload: Record<string, any>;
  native_event_id?: string | null;
  native_seq?: string | null;
  occurred_at?: string | null;
  actor?: { kind: string; id: string } | null;
  turn_id?: string | null;
  completion?: 'complete' | 'partial' | 'failed' | 'cancelled' | 'unknown';
  revision?: number;
  supersedes_native_event_id?: string | null;
  workspace_relative_path?: string | null;
  turn_hint?: string | null;
}

export interface AdapterParseResult {
  session_id?: string | null;
  cwd?: string | null;
  agent_version?: string | null;
  turn_id?: string | null;
  events: DraftEvent[];
}

export interface CaptureAdapter {
  name: string;
  agent: 'claude-code' | 'codex' | 'opencode';
  version: string;
  parseLine(obj: Record<string, any>, ctx: AdapterContext): AdapterParseResult;
}
