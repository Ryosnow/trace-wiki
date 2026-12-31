import type { LoadedPage } from './schema.ts';

export interface EffectiveState {
  status: 'active' | 'needs_review' | 'deprecated';
  deprecated: boolean;
  disputed: boolean;
  stale: boolean;
  expired: boolean;
  needsReview: boolean;
  reviewDue: boolean;
  warnings: string[];
}

export function evaluateFreshness(page: LoadedPage | { data: Record<string, any> }, nowMs = Date.now()): EffectiveState {
  const d = page.data;
  const nowIso = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const reviewAfterMs = Date.parse(d.review_after);
  const expired = Number.isFinite(reviewAfterMs) && nowMs >= reviewAfterMs;
  const reasons: string[] = Array.isArray(d.review_reasons) ? d.review_reasons : [];
  const hasEvidenceReason = reasons.some((r) => r === 'source_erased' || r === 'verification_target_changed');
  const stale = expired || hasEvidenceReason;
  const deprecated = d.status === 'deprecated';
  const disputed = Array.isArray(d.conflict_with) && d.conflict_with.length > 0;
  const needsReview = !deprecated && (d.status === 'needs_review' || reasons.length > 0 || expired);
  const warnings: string[] = [];
  if (deprecated) warnings.push('DEPRECATED_PAGE');
  if (disputed) warnings.push('DISPUTED_CONFLICT');
  if (expired) warnings.push('REVIEW_OVERDUE');
  if (d.status === 'needs_review' && !expired && reasons.length === 0) warnings.push('REVIEW_OVERDUE');
  if (reasons.includes('source_erased')) warnings.push('SOURCE_ERASED');
  if (reasons.includes('verification_target_changed')) warnings.push('VERIFICATION_TARGET_CHANGED');
  if (d.claim_type === 'hypothesis') warnings.push('HYPOTHESIS_UNVERIFIED');
  // Keep warning order deterministic and de-duplicated.
  const uniqueWarnings = Array.from(new Set(warnings));
  let status: 'active' | 'needs_review' | 'deprecated';
  if (deprecated) status = 'deprecated';
  else if (needsReview) status = 'needs_review';
  else status = 'active';
  return {
    status,
    deprecated,
    disputed,
    stale,
    expired,
    needsReview,
    reviewDue: expired,
    warnings: uniqueWarnings,
  };
}

export function defaultIncludedBySearch(state: EffectiveState, opts: SearchIncludeOpts): boolean {
  if (state.deprecated && !opts.includeDeprecated) return false;
  if (state.disputed && !opts.includeDisputed) return false;
  if ((state.stale || state.needsReview) && !opts.includeStale) return false;
  return true;
}

export interface SearchIncludeOpts {
  includeStale?: boolean;
  includeDisputed?: boolean;
  includeDeprecated?: boolean;
  includeHypothesis?: boolean;
}

export function computeReviewAfter(layer: string, type: string, baseIso: string, ttl?: { knowledge?: string; memory?: string; handoff?: string }): string {
  let duration = '180d';
  if (layer === 'memory') duration = type === 'session-handoff' ? (ttl?.handoff ?? '7d') : (ttl?.memory ?? '60d');
  else duration = ttl?.knowledge ?? '180d';
  const m = /^(\d+)([smhdw])$/.exec(duration);
  if (!m) return baseIso;
  const n = Number(m[1]);
  const factors: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
  return new Date(Date.parse(baseIso) + n * factors[m[2]]).toISOString().replace(/\.\d{3}Z$/, 'Z');
}
