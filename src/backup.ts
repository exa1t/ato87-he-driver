/**
 * Backup files.
 *
 * v2 (current): every table read from the board (RT, base keymap, Fn keymap, lighting, per-key
 * colours) plus which board it came from, and one SHA-256 over all tables so a damaged or
 * hand-edited file is refused.
 * v1 (Phase 2): RT table only. Still accepted when loading.
 *
 * Restoring never writes directly: it loads the tables into the editor, and the normal Write path
 * (validators, confirmation, read-back) sends them.
 */
import { hex2 } from './protocol';
import { fileStamp } from './time';

export const BACKUP_FORMAT = 'ato87-rt-backup';
export const BACKUP_VERSION = 2;

/** Table names in hashing order, with their required sizes. */
export const TABLE_SPECS = [
  ['rt', 1024],
  ['keymap', 512],
  ['fn', 512],
  ['lighting', 16],
  ['colors', 512],
] as const;

export type TableName = (typeof TABLE_SPECS)[number][0];
export type BackupTables = { rt: Uint8Array } & Partial<Record<Exclude<TableName, 'rt'>, Uint8Array>>;

export interface BackupMeta {
  vendorId: number;
  productId: number;
  productName: string;
  firmware: string;
}

export interface BackupFile extends BackupMeta {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  createdAt: string;
  /** Each table as space-separated hex. */
  tables: Partial<Record<TableName, string>>;
  /** SHA-256 over "name=hex\n" lines for every present table, in TABLE_SPECS order. */
  sha256: string;
}

const toHexStr = (b: Uint8Array) => Array.from(b, hex2).join(' ');

async function sha256(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(data));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Kept for v1 files: the hash was over the raw RT bytes. */
export const sha256Hex = sha256;

function canonical(tables: Partial<Record<TableName, string>>): Uint8Array {
  let s = '';
  for (const [name] of TABLE_SPECS) if (tables[name] !== undefined) s += `${name}=${tables[name]}\n`;
  return new TextEncoder().encode(s);
}

export async function makeBackup(tables: BackupTables, meta: BackupMeta, now = new Date()): Promise<BackupFile> {
  const hex: Partial<Record<TableName, string>> = {};
  for (const [name, size] of TABLE_SPECS) {
    const t = tables[name];
    if (!t) {
      if (name === 'rt') throw new Error('a backup needs the RT table');
      continue;
    }
    if (t.length !== size) throw new Error(`${name} table must be ${size} bytes`);
    hex[name] = toHexStr(t);
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: now.toISOString(),
    ...meta,
    tables: hex,
    sha256: await sha256(canonical(hex)),
  };
}

/** File name with the LOCAL time it was made (the file itself stores UTC). */
export function backupFileName(b: { createdAt: string; productId: number }): string {
  return `ato87-backup-${b.productId.toString(16)}-${fileStamp(new Date(b.createdAt))}.json`;
}

function parseHexTable(name: string, text: unknown, size: number): Uint8Array {
  if (typeof text !== 'string') throw new Error(`Backup ${name} table is missing.`);
  const parts = text.trim().split(/\s+/);
  if (parts.length !== size || parts.some((p) => !/^[0-9a-fA-F]{2}$/.test(p))) {
    throw new Error(`Backup ${name} table must be exactly ${size} hex bytes.`);
  }
  return Uint8Array.from(parts, (p) => parseInt(p, 16));
}

export interface ParsedBackup {
  tables: BackupTables;
  meta: BackupMeta & { createdAt: string; version: number };
}

/** Parse and check a backup file (v1 or v2). Throws with a readable reason if anything is off. */
export async function parseBackup(text: string): Promise<ParsedBackup> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('Not a JSON file.');
  }
  const b = raw as Record<string, unknown>;
  if (b?.format !== BACKUP_FORMAT) throw new Error('Not an ATO87 backup file.');
  if (b.version !== 1 && b.version !== 2) throw new Error(`Unsupported backup version ${String(b.version)}.`);
  if (typeof b.productId !== 'number' || typeof b.vendorId !== 'number') throw new Error('Backup has no device IDs.');
  if (typeof b.sha256 !== 'string') throw new Error('Backup is missing its checksum.');
  const meta = {
    vendorId: b.vendorId,
    productId: b.productId,
    productName: String(b.productName ?? ''),
    firmware: String(b.firmware ?? ''),
    createdAt: String(b.createdAt ?? ''),
    version: b.version,
  };

  if (b.version === 1) {
    const rt = parseHexTable('RT', b.rtTable, 1024);
    if ((await sha256(rt)) !== b.sha256.toLowerCase()) throw new Error('Checksum mismatch: the backup file was changed or damaged.');
    return { tables: { rt }, meta };
  }

  const hex = (b.tables ?? {}) as Partial<Record<TableName, string>>;
  const tables: Partial<Record<TableName, Uint8Array>> = {};
  for (const [name, size] of TABLE_SPECS) {
    if (hex[name] !== undefined || name === 'rt') tables[name] = parseHexTable(name, hex[name], size);
  }
  if ((await sha256(canonical(hex))) !== b.sha256.toLowerCase()) {
    throw new Error('Checksum mismatch: the backup file was changed or damaged.');
  }
  return { tables: tables as BackupTables, meta };
}

// ---------------------------------------------------------------- known backups (auto-unlock)

/**
 * Fingerprint of a set of board tables: the same SHA-256 a backup file of these tables carries
 * (it covers only the table contents, not the date or device fields). So "the board fingerprint
 * equals a saved backup's sha256" means "a backup of exactly this board state was saved".
 */
export async function boardFingerprint(tables: BackupTables): Promise<string> {
  return (await makeBackup(tables, { vendorId: 0, productId: 0, productName: '', firmware: '' }, new Date(0))).sha256;
}

export interface KnownBackup {
  sha256: string;
  filename: string;
  createdAt: string;
}

const KNOWN_MAX = 30;
const knownKey = (pid: number) => `ato87.knownBackups.${pid.toString(16)}`;

export function listKnownBackups(storage: Pick<Storage, 'getItem'>, pid: number): KnownBackup[] {
  try {
    const v = JSON.parse(storage.getItem(knownKey(pid)) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => x && typeof x.sha256 === 'string') : [];
  } catch {
    return [];
  }
}

/** Remember a backup the user saved or loaded (newest first, de-duplicated by checksum). */
export function rememberBackup(storage: Pick<Storage, 'getItem' | 'setItem'>, pid: number, b: KnownBackup): void {
  const list = [b, ...listKnownBackups(storage, pid).filter((x) => x.sha256 !== b.sha256)].slice(0, KNOWN_MAX);
  try {
    storage.setItem(knownKey(pid), JSON.stringify(list));
  } catch {
    /* storage unavailable: the user just saves a backup each session, as before */
  }
}

export function findKnownBackup(storage: Pick<Storage, 'getItem'>, pid: number, sha256: string): KnownBackup | null {
  return listKnownBackups(storage, pid).find((x) => x.sha256 === sha256) ?? null;
}
