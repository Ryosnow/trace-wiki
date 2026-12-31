export interface TraceWikiConfig {
  install: {
    version: string;
  };
  schedule: {
    enabled: boolean;
    interval: string;
    min_pending_episodes: number;
    max_batch_episodes: number;
    max_batch_input_tokens: number;
    max_candidates_per_run: number;
    max_candidate_chars: number;
    max_evidence_events_per_candidate: number;
    max_output_pages_per_run: number;
    session_quiet_for: string;
    episode_max_events: number;
    episode_max_age: string;
    force_after: string;
    agent_idle_for: string;
    max_llm_calls_per_run: number;
    run_on_battery: boolean;
    nice: number;
  };
  policy: {
    mode: string;
    auto_threshold: number;
    review_threshold: number;
    min_auto_confidence: number;
    merge_requires_review: boolean;
    max_review_pending: number;
    max_new_reviews_per_day: number;
  };
  models: {
    provider: string;
    triage_model: string;
    distill_model: string;
    redaction_model: string;
    offline_only: boolean;
    local_provider: string;
    local_endpoint: string;
    local_model: string;
    endpoint: string;
    max_output_tokens: number;
    input_token_bound_divisor: number;
  };
  privacy: {
    raw_mode: string;
    allow_cloud: boolean;
    allowed_project_ids: string[];
    denylist_workspaces: string[];
    denylist_patterns: string[];
    allow_blob_egress: boolean;
  };
  retention: {
    raw_trace: string;
    normalized_trace: string;
    derived_jobs: string;
    max_trace_bytes: number;
    rejected_proposal: string;
  };
  layers: {
    knowledge: {
      default_review_ttl: string;
      default_claim_type: string;
      fact_requires_human: boolean;
    };
    memory: {
      default_review_ttl: string;
      handoff_review_ttl: string;
      default_claim_type: string;
      max_pages: number;
      trace_writer_target: string;
    };
  };
  promotion: {
    require_human: boolean;
    require_fresh_verification: boolean;
    allow_session_handoff: boolean;
  };
  freshness: {
    review_on_code_change: boolean;
    review_on_missing_trace: boolean;
    lint_interval: string;
  };
  budget: {
    per_run_input_tokens: number;
    per_run_output_tokens: number;
    daily_total_tokens: number;
    daily_cost_usd: number;
    monthly_total_tokens: number;
    monthly_cost_usd: number;
    cost_hard_limit: boolean;
    require_price_for_cost_limit: boolean;
    reserve_unknown_usage: boolean;
    timezone: string;
  };
  capture: {
    enabled: boolean;
    claude_code_paths: string[];
    codex_paths: string[];
    opencode_paths: string[];
    max_batch_events: number;
    max_batch_bytes: number;
    inline_content_limit: number;
  };
}

export function defaultConfig(): TraceWikiConfig {
  return {
    install: { version: '0.1.0' },
    schedule: {
      enabled: true,
      interval: '15m',
      min_pending_episodes: 3,
      max_batch_episodes: 8,
      max_batch_input_tokens: 18000,
      max_candidates_per_run: 8,
      max_candidate_chars: 16000,
      max_evidence_events_per_candidate: 12,
      max_output_pages_per_run: 4,
      session_quiet_for: '10m',
      episode_max_events: 256,
      episode_max_age: '15m',
      force_after: '6h',
      agent_idle_for: '10m',
      max_llm_calls_per_run: 3,
      run_on_battery: false,
      nice: 10,
    },
    policy: {
      mode: 'review',
      auto_threshold: 0.72,
      review_threshold: 0.45,
      min_auto_confidence: 0.8,
      merge_requires_review: true,
      max_review_pending: 50,
      max_new_reviews_per_day: 10,
    },
    models: {
      provider: 'opencode',
      triage_model: 'opencode-go/deepseek-v4.1-flash',
      distill_model: 'opencode-go/deepseek-v4.1-flash',
      redaction_model: 'opencode-go/deepseek-v4.1-flash',
      offline_only: false,
      local_provider: 'openai-compatible',
      local_endpoint: 'http://127.0.0.1:11434/v1',
      local_model: '',
      endpoint: 'https://opencode.ai/zen/go/v1',
      max_output_tokens: 2048,
      input_token_bound_divisor: 2,
    },
    privacy: {
      raw_mode: 'original',
      allow_cloud: true,
      allowed_project_ids: [],
      denylist_workspaces: [],
      denylist_patterns: [],
      allow_blob_egress: false,
    },
    retention: {
      raw_trace: '90d',
      normalized_trace: '90d',
      derived_jobs: '90d',
      max_trace_bytes: 10737418240,
      rejected_proposal: '30d',
    },
    layers: {
      knowledge: {
        default_review_ttl: '180d',
        default_claim_type: 'hypothesis',
        fact_requires_human: true,
      },
      memory: {
        default_review_ttl: '60d',
        handoff_review_ttl: '7d',
        default_claim_type: 'hypothesis',
        max_pages: 2000,
        trace_writer_target: 'memory',
      },
    },
    promotion: {
      require_human: true,
      require_fresh_verification: true,
      allow_session_handoff: false,
    },
    freshness: {
      review_on_code_change: true,
      review_on_missing_trace: true,
      lint_interval: '24h',
    },
    budget: {
      per_run_input_tokens: 30000,
      per_run_output_tokens: 6000,
      daily_total_tokens: 100000,
      daily_cost_usd: 2.0,
      monthly_total_tokens: 1000000,
      monthly_cost_usd: 20.0,
      cost_hard_limit: false,
      require_price_for_cost_limit: true,
      reserve_unknown_usage: true,
      timezone: 'UTC',
    },
    capture: {
      enabled: true,
      claude_code_paths: ['~/.claude/projects'],
      codex_paths: ['~/.codex/sessions'],
      opencode_paths: ['~/.local/share/opencode/sessions', '~/.local/share/opencode/projects'],
      max_batch_events: 256,
      max_batch_bytes: 4194304,
      inline_content_limit: 65536,
    },
  };
}

export function isPlainObject(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function deepMerge<T>(base: T, override: any): T {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return (override === undefined ? base : override) as T;
  }
  const out: Record<string, any> = { ...(base as Record<string, any>) };
  for (const key of Object.keys(override)) {
    const bv = (base as Record<string, any>)[key];
    const ov = override[key];
    if (isPlainObject(bv) && isPlainObject(ov)) out[key] = deepMerge(bv, ov);
    else out[key] = ov;
  }
  return out as T;
}
