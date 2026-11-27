/**
 * Profiles: named, shareable setups taken from the EDITOR (not the board).
 *
 * Unlike a backup (exact board snapshot, for recovery), a profile:
 * - holds what the editor shows, including changes that are not written yet;
 * - stores lighting as decoded fields, including colour/rainbow when the driver knows them (the board
 *   never reports those [HW], so a backup cannot hold them but a profile can);
 * - leaves out the Fn layer (ignored by the ATO87 firmware [HW]).
 * Loading a profile only fills the editor; writing still goes through every validator.
 */
import type { LightingState } from './lighting';
import { KEY_COLOR_SLOTS } from './lighting';
import { RT_SLOTS, RtFlag, decodeRT, hex2, setKeyRT } from './protocol';

export const PROFILE_FORMAT = 'ato87-profile';
export const PROFILE_VERSION = 1;

export interface ProfileData {
  rt: Uint8Array; // 1024
  keymap: Uint8Array; // 512, base layer
  keyColors?: Uint8Array; // 512 (read layout)
  /** Present when known. colour/rainbow only if `colorKnown`. */
  lighting?: LightingState;
  colorKnown?: boolean;
}

export interface ProfileFile {
  format: typeof PROFILE_FORMAT;
  version: typeof PROFILE_VERSION;
  name: string;
  createdAt: string;
  productId: number;
  data: { rt: string; keymap: string; keyColors?: string; lighting?: LightingState; colorKnown?: boolean };
  sha256: string;
}

const toHex = (b: Uint8Array) => Array.from(b, hex2).join(' ');

function fromHex(name: string, text: unknown, size: number): Uint8Array {
  if (typeof text !== 'string') throw new Error(`Profile ${name} is missing.`);
  const parts = text.trim().split(/\s+/);
  if (parts.length !== size || parts.some((p) => !/^[0-9a-fA-F]{2}$/.test(p))) throw new Error(`Profile ${name} must be ${size} hex bytes.`);
  return Uint8Array.from(parts, (p) => parseInt(p, 16));
}

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Hash over everything except the hash itself, with a fixed key order. */
const canonical = (f: Omit<ProfileFile, 'sha256'>) =>
  JSON.stringify([f.format, f.version, f.name, f.createdAt, f.productId, f.data.rt, f.data.keymap, f.data.keyColors ?? null, f.data.lighting ?? null, f.data.colorKnown ?? null]);

export function cleanName(name: string): string {
  const n = name.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40);
  if (!n) throw new Error('Give the profile a name.');
  return n;
}

export async function makeProfile(name: string, productId: number, d: ProfileData, now = new Date()): Promise<ProfileFile> {
  if (d.rt.length !== 1024 || d.keymap.length !== 512) throw new Error('profile tables have the wrong size');
  if (d.keyColors && d.keyColors.length !== 512) throw new Error('key colour table must be 512 bytes');
  const lighting = d.lighting && (d.colorKnown ? { ...d.lighting } : { ...d.lighting, r: 0, g: 0, b: 0, rainbow: 0 });
  const body: Omit<ProfileFile, 'sha256'> = {
    format: PROFILE_FORMAT,
    version: PROFILE_VERSION,
    name: cleanName(name),
    createdAt: now.toISOString(),
    productId,
    data: {
      rt: toHex(d.rt),
      keymap: toHex(d.keymap),
      ...(d.keyColors && { keyColors: toHex(d.keyColors) }),
      ...(lighting && { lighting, colorKnown: !!d.colorKnown }),
    },
  };
  return { ...body, sha256: await sha256(canonical(body)) };
}

const LIGHT_KEYS: (keyof LightingState)[] = ['effect', 'r', 'g', 'b', 'rainbow', 'brightness', 'speed', 'direction'];

/** Parse and check a profile file. Throws with a readable reason. */
export async function parseProfile(text: string): Promise<{ name: string; productId: number; createdAt: string; data: ProfileData }> {
  let f: ProfileFile;
  try {
    f = JSON.parse(text);
  } catch {
    throw new Error('Not a JSON file.');
  }
  if (f?.format !== PROFILE_FORMAT) throw new Error('Not an ATO87 profile file.');
  if (f.version !== PROFILE_VERSION) throw new Error(`Unsupported profile version ${String(f.version)}.`);
  if (typeof f.productId !== 'number' || typeof f.name !== 'string' || !f.data) throw new Error('Profile is incomplete.');
  if (typeof f.sha256 !== 'string' || (await sha256(canonical(f))) !== f.sha256) throw new Error('Checksum mismatch: the profile file was changed or damaged.');
  const l = f.data.lighting;
  if (l !== undefined && (typeof l !== 'object' || !LIGHT_KEYS.every((k) => Number.isInteger(l[k])))) throw new Error('Profile lighting is malformed.');
  return {
    name: cleanName(f.name),
    productId: f.productId,
    createdAt: String(f.createdAt ?? ''),
    data: {
      rt: fromHex('RT table', f.data.rt, 1024),
      keymap: fromHex('keymap', f.data.keymap, 512),
      ...(f.data.keyColors !== undefined && { keyColors: fromHex('key colours', f.data.keyColors, 512) }),
      ...(l && { lighting: { ...l }, colorKnown: !!f.data.colorKnown }),
    },
  };
}

/**
 * The RT table to load from a profile: actuation, RT distances and the full-travel flag come from the
 * profile; the board's switch-type byte and protected flag bits are kept (a profile from another
 * switch must not change those, and the RT validator would refuse it anyway).
 */
export function applyProfileRT(board: Uint8Array, profile: Uint8Array): Uint8Array {
  const out = board.slice();
  for (let i = 0; i < RT_SLOTS; i++) {
    const b = decodeRT(board, i);
    const p = decodeRT(profile, i);
    if (b.actuation === 0 && b.switchType === 0 && b.flags === 0) continue; // empty slot on this board
    setKeyRT(out, i, {
      switchType: b.switchType,
      flags: (b.flags & ~RtFlag.FullTravel) | (p.flags & RtFlag.FullTravel),
      actuation: p.actuation,
      press: p.press,
      release: p.release,
    });
  }
  return out;
}

/** Per-key colours to load: RGB from the profile, slot bytes as the board/vendor uses them. */
export function applyProfileColors(profile: Uint8Array): Uint8Array {
  const out = new Uint8Array(512);
  for (let s = 0; s < KEY_COLOR_SLOTS; s++) out.set([s, profile[s * 4 + 1], profile[s * 4 + 2], profile[s * 4 + 3]], s * 4);
  return out;
}

// ---------------------------------------------------------------- browser storage (per keyboard PID)

export interface StoredProfiles {
  [name: string]: ProfileFile;
}

const key = (pid: number) => `ato87.profiles.${pid.toString(16)}`;

export function listProfiles(storage: Pick<Storage, 'getItem'>, pid: number): ProfileFile[] {
  try {
    const all = JSON.parse(storage.getItem(key(pid)) ?? '{}') as StoredProfiles;
    return Object.values(all).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export function storeProfile(storage: Pick<Storage, 'getItem' | 'setItem'>, pid: number, p: ProfileFile): void {
  const all = JSON.parse(storage.getItem(key(pid)) ?? '{}') as StoredProfiles;
  all[p.name] = p;
  storage.setItem(key(pid), JSON.stringify(all));
}

export function deleteProfile(storage: Pick<Storage, 'getItem' | 'setItem'>, pid: number, name: string): void {
  const all = JSON.parse(storage.getItem(key(pid)) ?? '{}') as StoredProfiles;
  delete all[name];
  storage.setItem(key(pid), JSON.stringify(all));
}

export function profileFileName(p: { name: string }): string {
  return `ato87-profile-${p.name.replace(/[^a-z0-9-_]+/gi, '_').slice(0, 40)}.json`;
}

