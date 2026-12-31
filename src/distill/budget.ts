import fs from 'node:fs';
import path from 'node:path';
import { TraceWikiError } from '../util/errors.ts';
import { ensureDirSafe } from '../util/paths.ts';
import { appendFileDurable, readTextIfExists, writeJsonAtomic } from '../util/fs.ts';
import { randomId } from '../util/ids.ts';
import { nowIso, dayKey, monthKey } from '../util/time.ts';
import { openState, closeState, metaGet, metaSet } from '../state/db.ts';

export interface BudgetUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cost_usd: number | null;
  unknown_usage?: boolean;
}

export interface BudgetReservation {
  reservation_id: string;
  created_at: string;
  window_day: string;
  window_month: string;
  timezone: string;
  run_id: string;
  provider: string;
  model: string;
  input_tokens_bound: number;
  output_tokens_bound: number;
  total_tokens_bound: number;
  cost_bound_usd: number | null;
}

interface LedgerEntry {
  type: string;
  [k: string]: any;
}

export function budgetLedgerPath(root: string): string {
  return path.join(root, '.tracewiki', 'state', 'budget-ledger.jsonl');
}

export function readLedger(root: string): LedgerEntry[] {
  const p = budgetLedgerPath(root);
  const text = readTextIfExists(p);
  if (text === null) return [];
  const out: LedgerEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj.type === 'string') out.push(obj);
    } catch {
      throw new TraceWikiError('BUDGET_LEDGER_CORRUPT', 'budget ledger contains malformed line');
    }
  }
  return out;
}

interface ComputedUsage {
  reservations: Map<string, BudgetReservation>;
  settlements: Map<string, LedgerEntry>;
  calls: number;
}

function computeLedger(entries: LedgerEntry[]): ComputedUsage {
  const reservations = new Map<string, BudgetReservation>();
  const settlements = new Map<string, LedgerEntry>();
  for (const e of entries) {
    if (e.type === 'reservation' && e.reservation_id) reservations.set(e.reservation_id, e as any);
    else if ((e.type === 'settlement' || e.type === 'correction') && e.reservation_id) {
      // Latest settlement/correction row is the effective usage; history rows are never overwritten.
      settlements.set(e.reservation_id, e);
    }
  }
  return { reservations, settlements, calls: reservations.size };
}

function effectiveUsage(res: BudgetReservation, settlement: LedgerEntry | undefined): { input: number; output: number; total: number; cost: number | null; settled: boolean } {
  if (settlement) {
    const input = Number(settlement.input_tokens ?? 0);
    const output = Number(settlement.output_tokens ?? 0);
    const total = Number(settlement.total_tokens ?? input + output);
    const cost = settlement.cost_usd === null || settlement.cost_usd === undefined ? null : Number(settlement.cost_usd);
    return { input, output, total, cost, settled: true };
  }
  return {
    input: Number(res.input_tokens_bound ?? 0),
    output: Number(res.output_tokens_bound ?? 0),
    total: Number(res.total_tokens_bound ?? 0),
    cost: res.cost_bound_usd === null || res.cost_bound_usd === undefined ? null : Number(res.cost_bound_usd),
    settled: false,
  };
}

export function budgetStatus(root: string, cfg: any, nowMs = Date.now()): any {
  let entries: LedgerEntry[];
  try {
    entries = readLedger(root);
  } catch {
    return {
      ledger_ok: false,
      daily_used: 0, daily_limit: cfg.budget.daily_total_tokens,
      monthly_used: 0, monthly_limit: cfg.budget.monthly_total_tokens,
      daily_cost: 0, daily_cost_limit: cfg.budget.daily_cost_usd,
      monthly_cost: 0, monthly_cost_limit: cfg.budget.monthly_cost_usd,
      calls: 0, unsettled_reservations: 0, hard_limit_paused: true,
    };
  }
  const nowIsoStr = new Date(nowMs).toISOString();
  const tz = cfg.budget.timezone || 'UTC';
  const today = dayKey(nowIsoStr, tz);
  const month = monthKey(nowIsoStr, tz);
  const computed = computeLedger(entries);
  let dailyUsed = 0;
  let monthlyUsed = 0;
  let dailyCost = 0;
  let monthlyCost = 0;
  let callsToday = 0;
  let unsettled = 0;
  let costUnknown = false;
  for (const res of computed.reservations.values()) {
    const settlement = computed.settlements.get(res.reservation_id);
    const u = effectiveUsage(res, settlement);
    if (!u.settled) unsettled++;
    if (res.window_day === today) {
      dailyUsed += u.total;
      callsToday++;
      if (u.cost === null) costUnknown = true; else dailyCost += u.cost;
    }
    if (res.window_month === month) {
      monthlyUsed += u.total;
      if (u.cost === null) costUnknown = true; else monthlyCost += u.cost;
    }
  }
  const overTokens = dailyUsed >= cfg.budget.daily_total_tokens || monthlyUsed >= cfg.budget.monthly_total_tokens;
  const overCost = cfg.budget.cost_hard_limit && ((dailyCost >= cfg.budget.daily_cost_usd) || (monthlyCost >= cfg.budget.monthly_cost_usd) || costUnknown);
  return {
    ledger_ok: true,
    daily_used: dailyUsed,
    daily_limit: cfg.budget.daily_total_tokens,
    monthly_used: monthlyUsed,
    monthly_limit: cfg.budget.monthly_total_tokens,
    daily_cost: dailyCost,
    daily_cost_limit: cfg.budget.daily_cost_usd,
    monthly_cost: monthlyCost,
    monthly_cost_limit: cfg.budget.monthly_cost_usd,
    calls: computed.calls,
    calls_today: callsToday,
    unsettled_reservations: unsettled,
    cost_unknown: costUnknown,
    hard_limit_paused: overTokens || overCost,
  };
}

export interface ReserveRequest {
  provider: string;
  model: string;
  input_tokens_bound: number;
  output_tokens_bound: number;
  run_id: string;
  nowMs?: number;
  price?: { input_per_million: number; output_per_million: number } | null;
}

export function reserveBudget(root: string, cfg: any, req: ReserveRequest): { ok: true; reservation: BudgetReservation } | { ok: false; code: string; details: any } {
  const status = budgetStatus(root, cfg, req.nowMs ?? Date.now());
  if (!status.ledger_ok) return { ok: false, code: 'BUDGET_LEDGER_UNREADABLE', details: status };
  if (cfg.budget.cost_hard_limit) {
    if (!req.price) {
      return { ok: false, code: 'COST_PRICE_UNKNOWN', details: { cost_hard_limit: true, require_price_for_cost_limit: cfg.budget.require_price_for_cost_limit } };
    }
  }
  const inputBound = Math.max(1, Math.ceil(Number(req.input_tokens_bound)));
  const outputBound = Math.max(1, Math.ceil(Number(req.output_tokens_bound)));
  const totalBound = inputBound + outputBound;
  if (status.hard_limit_paused) {
    return { ok: false, code: 'BUDGET_EXCEEDED', details: { status, scope: 'day_or_month' } };
  }
  if (status.daily_used + totalBound > cfg.budget.daily_total_tokens) {
    return { ok: false, code: 'BUDGET_EXCEEDED', details: { scope: 'daily', used: status.daily_used, bound: totalBound, limit: cfg.budget.daily_total_tokens } };
  }
  if (status.monthly_used + totalBound > cfg.budget.monthly_total_tokens) {
    return { ok: false, code: 'BUDGET_EXCEEDED', details: { scope: 'monthly', used: status.monthly_used, bound: totalBound, limit: cfg.budget.monthly_total_tokens } };
  }
  const entries = readLedger(root);
  const computed = computeLedger(entries);
  let runInput = 0;
  let runOutput = 0;
  let runCalls = 0;
  for (const res of computed.reservations.values()) {
    if (res.run_id !== req.run_id) continue;
    const u = effectiveUsage(res, computed.settlements.get(res.reservation_id));
    runInput += u.input;
    runOutput += u.output;
    runCalls++;
  }
  if (runInput + inputBound > cfg.budget.per_run_input_tokens) {
    return { ok: false, code: 'BUDGET_EXCEEDED', details: { scope: 'run_input', used: runInput, bound: inputBound, limit: cfg.budget.per_run_input_tokens } };
  }
  if (runOutput + outputBound > cfg.budget.per_run_output_tokens) {
    return { ok: false, code: 'BUDGET_EXCEEDED', details: { scope: 'run_output', used: runOutput, bound: outputBound, limit: cfg.budget.per_run_output_tokens } };
  }
  if (runCalls >= cfg.schedule.max_llm_calls_per_run) {
    return { ok: false, code: 'BUDGET_RUN_CALL_LIMIT', details: { calls: runCalls, limit: cfg.schedule.max_llm_calls_per_run } };
  }
  const nowMs = req.nowMs ?? Date.now();
  const nowStr = new Date(nowMs).toISOString();
  const tz = cfg.budget.timezone || 'UTC';
  const costBound = req.price
    ? (inputBound / 1_000_000) * req.price.input_per_million + (outputBound / 1_000_000) * req.price.output_per_million
    : null;
  const reservation: BudgetReservation = {
    reservation_id: randomId('res', 8),
    created_at: nowStr,
    window_day: dayKey(nowStr, tz),
    window_month: monthKey(nowStr, tz),
    timezone: tz,
    run_id: req.run_id,
    provider: req.provider,
    model: req.model,
    input_tokens_bound: inputBound,
    output_tokens_bound: outputBound,
    total_tokens_bound: totalBound,
    cost_bound_usd: costBound,
  };
  ensureDirSafe(path.dirname(budgetLedgerPath(root)), 0o700);
  appendFileDurable(budgetLedgerPath(root), JSON.stringify({ type: 'reservation', ...reservation }) + '\n', 0o600);
  try {
    const db = openState(root);
    try {
      metaSet(db, 'budget_projection_tokens', String((Number(metaGet(db, 'budget_projection_tokens') || '0')) + totalBound));
    } finally { closeState(db); }
  } catch { /* projection is optional */ }
  return { ok: true, reservation };
}

function boundedUsage(reservation: BudgetReservation, usage: BudgetUsage | null): BudgetUsage {
  const inputBound = Math.max(0, Number(reservation.input_tokens_bound ?? 0));
  const outputBound = Math.max(0, Number(reservation.output_tokens_bound ?? 0));
  const totalBound = Math.max(0, Number(reservation.total_tokens_bound ?? (inputBound + outputBound)));
  const costBound = reservation.cost_bound_usd === null || reservation.cost_bound_usd === undefined ? null : Number(reservation.cost_bound_usd);
  if (!usage) {
    return {
      input_tokens: inputBound,
      output_tokens: outputBound,
      total_tokens: totalBound,
      cost_usd: costBound,
      unknown_usage: true,
    };
  }
  let input = Math.max(0, Number(usage.input_tokens ?? 0));
  let output = Math.max(0, Number(usage.output_tokens ?? 0));
  const rawTotal = usage.total_tokens !== undefined && usage.total_tokens !== null ? Number(usage.total_tokens) : input + output;
  let total = Number.isFinite(rawTotal) ? Math.max(0, rawTotal) : input + output;
  input = Math.min(input, inputBound);
  output = Math.min(output, outputBound);
  total = Math.min(total, totalBound);
  let cost = usage.cost_usd === undefined || usage.cost_usd === null ? null : Math.max(0, Number(usage.cost_usd));
  if (cost !== null && !Number.isFinite(cost)) cost = costBound;
  if (cost !== null && costBound !== null) cost = Math.min(cost, costBound);
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: total,
    cost_usd: cost,
    unknown_usage: !!usage.unknown_usage,
  };
}

export function settleBudget(root: string, cfg: any, reservation: BudgetReservation, usage: BudgetUsage | null): LedgerEntry {
  const nowStr = nowIso();
  const u = boundedUsage(reservation, usage);
  let alreadySettled = false;
  try {
    const computed = computeLedger(readLedger(root));
    alreadySettled = computed.settlements.has(reservation.reservation_id);
  } catch {
    // Let append still proceed; ledger corruption will be surfaced to callers of budgetStatus.
  }
  const entry = {
    type: alreadySettled ? 'correction' : 'settlement',
    reservation_id: reservation.reservation_id,
    created_at: nowStr,
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    total_tokens: u.total_tokens,
    cost_usd: u.cost_usd,
    unknown_usage: u.unknown_usage,
  };
  appendFileDurable(budgetLedgerPath(root), JSON.stringify(entry) + '\n', 0o600);
  return entry;
}

export function reconcileUnsettledReservations(root: string, cfg: any): number {
  let entries: LedgerEntry[];
  try { entries = readLedger(root); } catch { return 0; }
  const computed = computeLedger(entries);
  let count = 0;
  for (const res of computed.reservations.values()) {
    if (!computed.settlements.has(res.reservation_id)) {
      settleBudget(root, cfg, res, null);
      count++;
    }
  }
  return count;
}
