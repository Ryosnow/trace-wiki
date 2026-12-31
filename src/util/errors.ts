export const EXIT_CODES: Record<string, number> = {
  GENERIC: 1,
  USAGE: 2,
  CONFIG: 3,
  PRIVACY: 4,
  BUSY: 5,
  CONFLICT: 6,
  NOT_FOUND: 7,
  PERMISSION: 8,
};

export class TraceWikiError extends Error {
  code: string;
  exitCode: number;
  details: any;

  constructor(code: string, message: string, details: any = null, exitCode: number | null = null) {
    super(message);
    this.name = 'TraceWikiError';
    this.code = code;
    this.details = details;
    const derived = EXIT_CODES[code] ??
      (code.includes('CONFLICT') || code.includes('CHANGED') ? EXIT_CODES.CONFLICT : null) ??
      (code.includes('BUSY') ? EXIT_CODES.BUSY : null) ??
      (code.includes('PERMISSION') || code.includes('FORBIDDEN') || code.includes('VIOLATION') ? EXIT_CODES.PERMISSION : null) ??
      (code.includes('NOT_FOUND') || code.includes('MISSING') ? EXIT_CODES.NOT_FOUND : null) ??
      EXIT_CODES.GENERIC;
    this.exitCode = exitCode ?? derived;
  }
}

export function asTraceWikiError(err: unknown): TraceWikiError {
  if (err instanceof TraceWikiError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new TraceWikiError('GENERIC', message);
}
