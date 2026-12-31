// Small dependency-free unified diff generator for review display.
export function unifiedDiff(oldName: string, oldText: string, newName: string, newText: string, context = 3): string {
  const a = oldText === null ? [] : oldText.split('\n');
  const b = newText === null ? [] : newText.split('\n');
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) {
    return `--- ${oldName}\n+++ ${newName}\n@@ large file diff omitted (${n} -> ${m} lines) @@\n`;
  }
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  type Op = { type: ' ' | '-' | '+'; text: string; ai?: number; bi?: number };
  const ops: Op[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: ' ', text: a[i], ai: i, bi: j });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: '-', text: a[i], ai: i });
      i++;
    } else {
      ops.push({ type: '+', text: b[j], bi: j });
      j++;
    }
  }
  while (i < n) ops.push({ type: '-', text: a[i++], ai: i - 1 });
  while (j < m) ops.push({ type: '+', text: b[j++], bi: j - 1 });

  const changed = ops.map((op, idx) => (op.type !== ' ' ? idx : -1)).filter((x) => x >= 0);
  if (changed.length === 0) return '';
  const include = new Set<number>();
  for (const idx of changed) {
    for (let k = Math.max(0, idx - context); k <= Math.min(ops.length - 1, idx + context); k++) include.add(k);
  }
  const ranges: [number, number][] = [];
  let start = -1;
  for (let k = 0; k < ops.length; k++) {
    if (include.has(k)) {
      if (start < 0) start = k;
    } else if (start >= 0) {
      ranges.push([start, k - 1]);
      start = -1;
    }
  }
  if (start >= 0) ranges.push([start, ops.length - 1]);

  const out: string[] = [`--- ${oldName}`, `+++ ${newName}`];
  for (const [s, e] of ranges) {
    const slice = ops.slice(s, e + 1);
    const oldStart = slice.find((op) => op.ai !== undefined)?.ai ?? 0;
    const newStart = slice.find((op) => op.bi !== undefined)?.bi ?? 0;
    const oldCount = slice.filter((op) => op.type !== '+').length;
    const newCount = slice.filter((op) => op.type !== '-').length;
    out.push(`@@ -${oldStart + 1},${oldCount} +${newStart + 1},${newCount} @@`);
    for (const op of slice) out.push(`${op.type}${op.text}`);
  }
  return out.join('\n') + '\n';
}
