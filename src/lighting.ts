/**
 * Lighting tables (PROTOCOL.md §9).
 * 0x13 effect table (16 B) and 0x14 per-key colours (4 B per key: [keyIndex, R, G, B]).
 * Effect IDs come from the vendor effect list [C]; the names here are our own short labels.
 */

export const EFFECTS: Record<number, { name: string; color: boolean; speed: boolean; direction: boolean }> = {
  0x00: { name: 'Off', color: false, speed: false, direction: false },
  0x01: { name: 'Static', color: true, speed: false, direction: false },
  0x02: { name: 'Light on press', color: true, speed: true, direction: false },
  0x03: { name: 'Dark on press', color: true, speed: true, direction: false },
  0x04: { name: 'Starry', color: true, speed: true, direction: false },
  0x05: { name: 'Snowfall', color: true, speed: true, direction: false },
  0x06: { name: 'Random colours', color: false, speed: true, direction: false },
  0x07: { name: 'Breathing', color: true, speed: true, direction: false },
  0x08: { name: 'Spectrum cycle', color: false, speed: true, direction: false },
  0x09: { name: 'Fountain', color: true, speed: true, direction: false },
  0x0a: { name: 'Criss-cross', color: true, speed: true, direction: true },
  0x0b: { name: 'Wave', color: true, speed: true, direction: true },
  0x0c: { name: 'Winding', color: true, speed: true, direction: true },
  0x0d: { name: 'Reactive', color: true, speed: true, direction: false },
  0x0e: { name: 'Reactive cross', color: true, speed: true, direction: false },
  0x0f: { name: 'Ripple', color: true, speed: true, direction: false },
  0x10: { name: 'Flow', color: true, speed: true, direction: true },
  0x11: { name: 'Layers', color: true, speed: true, direction: false },
  0x12: { name: 'Diagonal rain', color: true, speed: true, direction: true },
  0x13: { name: 'Back and forth', color: true, speed: true, direction: false },
  0x80: { name: 'Custom (per-key)', color: true, speed: false, direction: false },
};

export interface LightingState {
  effect: number;
  r: number;
  g: number;
  b: number;
  /** "colourful" / rainbow flag (table byte 8). */
  rainbow: number;
  brightness: number;
  speed: number;
  direction: number;
}

/**
 * [HW 2026-11-27] Writing effect 0x80 (Custom, as the vendor does) makes the board report 0x14 = 20,
 * Custom's position in the effect list (0x01–0x13, then Custom). Reads are normalised to 0x80.
 */
export const CUSTOM_EFFECT = 0x80;
export const CUSTOM_EFFECT_REPORTED = 0x14;
const normaliseEffect = (id: number) => (id === CUSTOM_EFFECT_REPORTED ? CUSTOM_EFFECT : id);

export function decodeLighting(t: Uint8Array): LightingState {
  return { effect: normaliseEffect(t[0]), r: t[1], g: t[2], b: t[3], rainbow: t[8], brightness: t[9], speed: t[10], direction: t[11] };
}

export function effectName(id: number): string {
  return EFFECTS[id]?.name ?? `Unknown 0x${id.toString(16).padStart(2, '0')}`;
}

export interface KeyColor {
  r: number;
  g: number;
  b: number;
  /** Byte 0 of the record; the vendor writes the key index there. */
  tag: number;
}

export function decodeKeyColor(table: Uint8Array, keyIndex: number): KeyColor {
  const o = keyIndex * 4;
  if (o < 0 || o + 4 > table.length) throw new RangeError(`key index ${keyIndex} out of range`);
  return { tag: table[o], r: table[o + 1], g: table[o + 2], b: table[o + 3] };
}

export const cssColor = (c: { r: number; g: number; b: number }): string => `rgb(${c.r}, ${c.g}, ${c.b})`;

// ---------------------------------------------------------------- editing (Phase 3 increment 3)

/** Effects this driver writes: all known ones, including 0x80 Custom (per-key colours via 0x24). */
export const WRITABLE_EFFECTS: readonly number[] = Object.keys(EFFECTS).map(Number);

/**
 * Encode the 16-byte lighting table as the vendor writes it (getSendReportAll [C]):
 * byte 4 = 0xFF and bytes 14–15 = AA 55 on write, even though the board reads them back as 0 [HW].
 */
export function encodeLighting(s: LightingState): Uint8Array {
  const b = new Uint8Array(16);
  b[0] = s.effect;
  b[1] = s.r;
  b[2] = s.g;
  b[3] = s.b;
  b[4] = 0xff;
  b[8] = s.rainbow ? 1 : 0;
  b[9] = s.brightness;
  b[10] = s.speed;
  b[11] = s.direction;
  b[14] = 0xaa;
  b[15] = 0x55;
  return b;
}

const inRange = (v: number, lo: number, hi: number) => Number.isInteger(v) && v >= lo && v <= hi;

/** Problems with a lighting state before it is written (empty = OK). */
export function validateLighting(s: LightingState): string[] {
  const e: string[] = [];
  if (!(s.effect === 0 || WRITABLE_EFFECTS.includes(s.effect))) e.push(`effect 0x${s.effect.toString(16)} not allowed`);
  for (const [name, v] of [['red', s.r], ['green', s.g], ['blue', s.b]] as const) if (!inRange(v, 0, 255)) e.push(`${name} ${v} outside 0–255`);
  if (!inRange(s.rainbow, 0, 1)) e.push(`rainbow flag ${s.rainbow} must be 0 or 1`);
  if (!inRange(s.brightness, 1, 5)) e.push(`brightness ${s.brightness} outside 1–5`);
  if (!inRange(s.speed, 1, 5)) e.push(`speed ${s.speed} outside 1–5`);
  if (!inRange(s.direction, 0, 1)) e.push(`direction ${s.direction} must be 0 or 1`);
  return e;
}

/** Compare by decoded fields: bytes 4 and 14–15 legitimately differ between write and read [HW]. */
export function sameLighting(a: LightingState, b: LightingState): boolean {
  return (Object.keys(a) as (keyof LightingState)[]).every((k) => a[k] === b[k]);
}

/**
 * [HW 2026-11-27, PID 0x8051 fw 1.02] The 0x13 read does NOT report colour (bytes 1–3) or the
 * rainbow flag (byte 8) after a write: static red was written, shown and kept across a replug, yet
 * reads kept returning the old white/rainbow values. The effect byte is reported correctly.
 * Brightness, speed and direction are not yet disproven, so they are still checked.
 */
export const UNREPORTED_LIGHT_FIELDS = ['r', 'g', 'b', 'rainbow'] as const;

/** Read-back comparison using only the fields the board reports. */
export function sameReportedLighting(a: LightingState, b: LightingState): boolean {
  return a.effect === b.effect && a.brightness === b.brightness && a.speed === b.speed && a.direction === b.direction;
}

/** The board's read, with the unreported fields replaced by what this driver last wrote (if anything). */
export function mergeKnownLighting(read: LightingState, lastWritten: LightingState | null): LightingState {
  if (!lastWritten) return read;
  return { ...read, r: lastWritten.r, g: lastWritten.g, b: lastWritten.b, rainbow: lastWritten.rainbow };
}

/**
 * Lighting to load from a backup: only the fields the board reports truthfully come from the backup
 * (effect, brightness, speed, direction). Colour and rainbow keep their current values, because the
 * backup's copy of them is whatever stale value the board reported [HW: restoring a backup once
 * turned the user's white wave into a rainbow wave].
 */
export function lightingFromBackup(backup: LightingState, current: LightingState | null): LightingState {
  if (!current) return backup;
  return { ...current, effect: backup.effect, brightness: backup.brightness, speed: backup.speed, direction: backup.direction };
}

// ---------------------------------------------------------------- per-key colours (0x14 / 0x24)

/** The vendor writes 126 slots × [slotIndex, R, G, B] = 504 bytes (getLedUserInfo/getUserPack [C]). */
export const KEY_COLOR_SLOTS = 126;
export const KEY_COLOR_WRITE_LEN = KEY_COLOR_SLOTS * 4; // 504

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

/** Set one key's colour in a working table (512-byte read layout). Byte 0 = slot index, like the vendor. */
export function setKeyColor(table: Uint8Array, keyIndex: number, c: Rgb): void {
  if (keyIndex < 0 || keyIndex >= KEY_COLOR_SLOTS) throw new RangeError(`key index ${keyIndex} out of range`);
  table.set([keyIndex, c.r, c.g, c.b], keyIndex * 4);
}

/** The 504-byte write: RGB from the working table, byte 0 of every slot forced to its index. */
export function encodeKeyColors(table: Uint8Array): Uint8Array {
  const out = new Uint8Array(KEY_COLOR_WRITE_LEN);
  for (let s = 0; s < KEY_COLOR_SLOTS; s++) out.set([s, table[s * 4 + 1], table[s * 4 + 2], table[s * 4 + 3]], s * 4);
  return out;
}

/** Problems with a per-key colour change (empty = OK): only physical keys' RGB may change. */
export function validateKeyColorWrite(before: Uint8Array, after: Uint8Array, validIndexes: ReadonlySet<number>): string[] {
  if (before.length < KEY_COLOR_WRITE_LEN || after.length < KEY_COLOR_WRITE_LEN) return ['colour table too short'];
  const errors: string[] = [];
  for (let s = 0; s < KEY_COLOR_SLOTS; s++) {
    const changed = [1, 2, 3].some((i) => before[s * 4 + i] !== after[s * 4 + i]);
    if (changed && !validIndexes.has(s)) errors.push(`slot ${s} is not a physical key and must not change`);
  }
  return errors;
}

/** Compare the RGB part of two colour tables over all 126 slots. */
export function sameKeyColors(a: Uint8Array, b: Uint8Array): boolean {
  for (let s = 0; s < KEY_COLOR_SLOTS; s++) for (const i of [1, 2, 3]) if (a[s * 4 + i] !== b[s * 4 + i]) return false;
  return true;
}
