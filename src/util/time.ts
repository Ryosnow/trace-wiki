export function nowIso(now = Date.now()): string {
  return new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function nowIsoMs(now = Date.now()): string {
  return new Date(now).toISOString();
}

export function parseTime(value: unknown, fallback: number = NaN): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const t = Date.parse(value);
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

export function parseDurationMs(value: string): number {
  const m = /^\s*(\d+)\s*(ms|s|m|h|d|w)\s*$/i.exec(value);
  if (!m) throw new Error(`invalid duration: ${value}`);
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  const factors: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 604_800_000,
  };
  return n * factors[unit];
}

export function addDurationIso(baseIso: string, duration: string): string {
  return nowIso(Date.parse(baseIso) + parseDurationMs(duration));
}

export function dayKey(iso: string, timeZone = 'UTC'): string {
  if (timeZone === 'UTC') return iso.slice(0, 10);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(iso));
    const map: Record<string, string> = {};
    for (const p of parts) map[p.type] = p.value;
    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    return iso.slice(0, 10);
  }
}

export function monthKey(iso: string, timeZone = 'UTC'): string {
  return dayKey(iso, timeZone).slice(0, 7);
}
