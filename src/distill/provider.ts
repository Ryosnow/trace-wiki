import fs from 'node:fs';
import { TraceWikiError } from '../util/errors.ts';
import { loadConfig } from '../config/config.ts';

export interface ProviderRequest {
  model: string;
  system: string;
  prompt: string;
  max_output_tokens: number;
  json?: boolean;
}

export interface ProviderUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens?: number | null;
  cost_usd?: number | null;
}

export interface ProviderResponse {
  text: string;
  usage: ProviderUsage | null;
  model?: string;
  raw?: any;
}

export interface ModelProvider {
  name: string;
  call(req: ProviderRequest): Promise<ProviderResponse>;
}

export class ProviderCallError extends TraceWikiError {
  retryable: boolean;
  status: number | null;
  constructor(code: string, message: string, retryable = false, status: number | null = null) {
    super(code, message);
    this.retryable = retryable;
    this.status = status;
  }
}

export class FakeProvider implements ModelProvider {
  name = 'fake';
  responses: any[];
  index = 0;
  constructor(responses: any[]) {
    this.responses = responses.length ? responses : [{ action: 'skip', reason: 'fake default skip' }];
  }
  async call(req: ProviderRequest): Promise<ProviderResponse> {
    const item = this.responses[Math.min(this.index, this.responses.length - 1)];
    this.index++;
    let text: string;
    if (typeof item === 'string') text = item;
    else if (item && typeof item === 'object' && typeof item._raw_text === 'string') text = item._raw_text;
    else text = JSON.stringify(item);
    const usage = {
      input_tokens: Math.ceil(req.prompt.length / 4) + Math.ceil(req.system.length / 4),
      output_tokens: Math.ceil(text.length / 4),
      total_tokens: 0,
      cost_usd: 0,
    };
    usage.total_tokens = usage.input_tokens + usage.output_tokens;
    return { text, usage, model: req.model };
  }
}

export class OpenAiCompatibleProvider implements ModelProvider {
  name: string;
  endpoint: string;
  apiKey: string | null;
  timeoutMs: number;
  constructor(opts: { name: string; endpoint: string; apiKey: string | null; timeoutMs?: number }) {
    this.name = opts.name;
    this.endpoint = opts.endpoint.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 45000;
  }
  async call(req: ProviderRequest): Promise<ProviderResponse> {
    if (!this.apiKey) {
      throw new ProviderCallError('PROVIDER_AUTH_MISSING', 'OPENCODE_API_KEY is not set', false);
    }
    const url = this.endpoint.endsWith('/chat/completions') ? this.endpoint : `${this.endpoint}/chat/completions`;
    const body = {
      model: req.model,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.prompt },
      ],
      max_tokens: req.max_output_tokens,
      temperature: 0,
      stream: false,
    };
    let res: Response;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err: any) {
      clearTimeout(timer);
      const aborted = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
      throw new ProviderCallError(aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR', `provider request failed: ${err.message}`, true);
    } finally {
      clearTimeout(timer);
    }
    const rawText = await res.text();
    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500;
      throw new ProviderCallError('PROVIDER_HTTP_ERROR', `provider returned HTTP ${res.status}`, retryable, res.status);
    }
    let json: any;
    try {
      json = JSON.parse(rawText);
    } catch {
      throw new ProviderCallError('PROVIDER_BAD_RESPONSE', 'provider response was not JSON', true);
    }
    const content = json?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new ProviderCallError('PROVIDER_BAD_RESPONSE', 'provider response missing message content', true);
    }
    const u = json.usage || {};
    const usage: ProviderUsage = {
      input_tokens: typeof u.prompt_tokens === 'number' ? u.prompt_tokens : null,
      output_tokens: typeof u.completion_tokens === 'number' ? u.completion_tokens : null,
      total_tokens: typeof u.total_tokens === 'number' ? u.total_tokens : null,
      cost_usd: typeof u.cost === 'number' ? u.cost : null,
    };
    return { text: content, usage, model: json.model || req.model, raw: json };
  }
}

export function loadFakeResponses(): any[] {
  const raw = process.env.TRACEWIKI_FAKE_RESPONSE || process.env.TRACEWIKI_FAKE_PROVIDER_RESPONSE;
  if (!raw) return [];
  let data: any;
  if (raw.startsWith('@')) {
    const file = raw.slice(1);
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err: any) {
      throw new TraceWikiError('CONFIG_INVALID', `failed to read fake provider response ${file}: ${err.message}`);
    }
  } else if (fs.existsSync(raw) && raw.endsWith('.json')) {
    try { data = JSON.parse(fs.readFileSync(raw, 'utf8')); } catch { data = raw; }
  } else {
    try { data = JSON.parse(raw); } catch { data = raw; }
  }
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object' && Array.isArray(data.responses)) return data.responses;
  return [data];
}

export function createProvider(root: string, cfg: any): ModelProvider {
  const env = process.env;
  if (cfg.models.provider === 'fake' || env.TRACEWIKI_FAKE_PROVIDER === '1' || env.TRACEWIKI_FAKE_PROVIDER === 'true' || env.TRACEWIKI_FAKE_RESPONSE || env.TRACEWIKI_FAKE_PROVIDER_RESPONSE) {
    return new FakeProvider(loadFakeResponses());
  }
  if (cfg.models.offline_only) {
    if (cfg.privacy.allow_cloud) {
      throw new TraceWikiError('CONFIG_INVALID', 'offline_only=true requires privacy.allow_cloud=false', null, 3);
    }
    if (!cfg.models.local_model) {
      throw new TraceWikiError('CONFIG_INVALID', 'offline_only=true requires a non-empty models.local_model', null, 3);
    }
    return new OpenAiCompatibleProvider({
      name: 'local-openai-compatible',
      endpoint: cfg.models.local_endpoint,
      apiKey: process.env.TRACEWIKI_LOCAL_API_KEY || 'local',
    });
  }
  if (cfg.models.provider === 'opencode' || cfg.models.provider === 'openai-compatible') {
    if (!cfg.privacy.allow_cloud) {
      throw new TraceWikiError('CLOUD_EGRESS_DISABLED', 'privacy.allow_cloud=false blocks cloud provider calls');
    }
    const endpoint = process.env.TRACEWIKI_PROVIDER_ENDPOINT || cfg.models.endpoint || 'https://opencode.ai/zen/go/v1';
    return new OpenAiCompatibleProvider({
      name: cfg.models.provider,
      endpoint,
      apiKey: process.env.OPENCODE_API_KEY || process.env.TRACEWIKI_API_KEY || null,
    });
  }
  throw new TraceWikiError('CONFIG_INVALID', `unknown model provider: ${cfg.models.provider}`);
}

export function modelForProvider(cfg: any, task: 'triage' | 'distill' = 'triage'): string {
  if (cfg.models.provider === 'fake' || process.env.TRACEWIKI_FAKE_PROVIDER === '1' || process.env.TRACEWIKI_FAKE_RESPONSE || process.env.TRACEWIKI_FAKE_PROVIDER_RESPONSE) {
    return task === 'distill' ? cfg.models.distill_model : cfg.models.triage_model;
  }
  if (cfg.models.offline_only) return cfg.models.local_model;
  return task === 'distill' ? cfg.models.distill_model : cfg.models.triage_model;
}

export function isLocalOrFakeProvider(cfg: any): boolean {
  return cfg.models.provider === 'fake' || cfg.models.offline_only || !!process.env.TRACEWIKI_FAKE_PROVIDER || !!process.env.TRACEWIKI_FAKE_RESPONSE || !!process.env.TRACEWIKI_FAKE_PROVIDER_RESPONSE;
}
