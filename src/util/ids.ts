import { createHash, createHmac, randomBytes, randomUUID as nodeRandomUUID } from 'node:crypto';

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function shortHash(input: string | Uint8Array, len = 12): string {
  return sha256Hex(input).slice(0, len);
}

export function hmacHex(key: string, value: string): string {
  return createHmac('sha256', key).update(value).digest('hex');
}

function uuidToBytes(uuid: string): Buffer {
  const hex = uuid.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error(`invalid uuid: ${uuid}`);
  return Buffer.from(hex, 'hex');
}

function bytesToUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// RFC 4122 UUIDv5 (SHA-1, name-based). Deterministic across replays.
// First argument is the namespace UUID (install_id), second is the name string.
export function uuidV5(namespace: string, name: string): string {
  const ns = uuidToBytes(namespace);
  const hash = createHash('sha1').update(ns).update(Buffer.from(name, 'utf8')).digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytesToUuid(bytes);
}

export function randomId(prefix: string, bytes = 8): string {
  return `${prefix}_${randomBytes(bytes).toString('hex')}`;
}

export function randomUUID(): string {
  return nodeRandomUUID();
}

export function newOperationId(): string {
  return randomId('op', 12);
}

export function newProposalId(): string {
  return randomId('prop', 6);
}

export function newApprovalId(): string {
  return randomId('appr', 8);
}

export function newJobId(): string {
  return randomId('job', 6);
}

export function newBatchId(): string {
  return randomId('b', 6);
}

export function newOverrideId(): string {
  return randomId('ovr', 6);
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}

export function canonicalHash(value: unknown): string {
  return sha256Hex(stableStringify(value));
}

export function canonicalContentHash(text: string): string {
  return sha256Hex(text.replace(/\r\n/g, '\n'));
}

export function isIsoDate(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return false;
  const t = Date.parse(value);
  return Number.isFinite(t);
}
