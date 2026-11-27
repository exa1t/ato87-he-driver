/**
 * Keymap tables (PROTOCOL.md §8): 0x12 base layer, 0x16 Fn layer. 4 bytes per key at keyIndex*4.
 * Key names come from the USB HID Usage Tables (keyboard page 0x07, consumer page 0x0C),
 * a public standard. This is our own table, not the vendor's.
 */

export const KEYMAP_ENTRY_LEN = 4;

/** USB HID keyboard-page usages → short names. */
const HID_NAMES: Record<number, string> = (() => {
  const n: Record<number, string> = {};
  for (let i = 0; i < 26; i++) n[0x04 + i] = String.fromCharCode(65 + i); // A–Z
  '1234567890'.split('').forEach((c, i) => (n[0x1e + i] = c));
  Object.assign(n, {
    0x28: 'Enter', 0x29: 'Esc', 0x2a: 'Bksp', 0x2b: 'Tab', 0x2c: 'Space', 0x2d: '-', 0x2e: '=',
    0x2f: '[', 0x30: ']', 0x31: '\\', 0x32: '#', 0x33: ';', 0x34: "'", 0x35: '`', 0x36: ',',
    0x37: '.', 0x38: '/', 0x39: 'Caps', 0x46: 'PrtSc', 0x47: 'ScrLk', 0x48: 'Pause', 0x49: 'Ins',
    0x4a: 'Home', 0x4b: 'PgUp', 0x4c: 'Del', 0x4d: 'End', 0x4e: 'PgDn', 0x4f: '→', 0x50: '←',
    0x51: '↓', 0x52: '↑', 0x53: 'NumLk', 0x54: 'KP/', 0x55: 'KP*', 0x56: 'KP-', 0x57: 'KP+',
    0x58: 'KPEnt', 0x63: 'KP.', 0x64: 'ISO\\', 0x65: 'Menu',
  });
  for (let i = 0; i < 12; i++) n[0x3a + i] = `F${i + 1}`; // F1–F12
  for (let i = 0; i < 9; i++) n[0x59 + i] = `KP${i + 1}`; // keypad 1–9
  n[0x62] = 'KP0';
  for (let i = 0; i < 12; i++) n[0x68 + i] = `F${i + 13}`; // F13–F24
  return n;
})();

/** Modifier bits in byte 1 of a type-2 entry (standard HID boot-keyboard modifier byte). */
export const MODIFIERS = ['LCtrl', 'LShift', 'LAlt', 'LWin', 'RCtrl', 'RShift', 'RAlt', 'RWin'] as const;

/** A few common consumer-page usages (media keys). */
const CONSUMER_NAMES: Record<number, string> = {
  0xe2: 'Mute', 0xe9: 'Vol+', 0xea: 'Vol-', 0xcd: 'Play/Pause', 0xb5: 'Next', 0xb6: 'Prev', 0xb7: 'Stop',
  0x6f: 'Bright+', 0x70: 'Bright-', 0x183: 'Media', 0x18a: 'Mail', 0x192: 'Calc', 0x194: 'My PC', 0x223: 'Web',
};

export type KeyAction =
  | { kind: 'default' }
  | { kind: 'key'; mods: number; usage: number }
  | { kind: 'consumer'; usage: number }
  | { kind: 'mouse'; button: number; value: number }
  | { kind: 'macro'; index: number }
  | { kind: 'dks'; slot: number }
  | { kind: 'other'; type: number; raw: [number, number, number, number] };

/** Type byte meanings: confirmed from the vendor read parser [C], except 9–12 (raw only). */
export function decodeKeyEntry(table: Uint8Array, keyIndex: number): KeyAction {
  const o = keyIndex * KEYMAP_ENTRY_LEN;
  if (o < 0 || o + KEYMAP_ENTRY_LEN > table.length) throw new RangeError(`key index ${keyIndex} out of range`);
  const [t, b1, b2, b3] = [table[o], table[o + 1], table[o + 2], table[o + 3]];
  switch (t) {
    case 0:
      return { kind: 'default' };
    case 1:
      return { kind: 'mouse', button: b1, value: b2 };
    case 2:
      return { kind: 'key', mods: b1, usage: b2 };
    case 3:
      return { kind: 'consumer', usage: b1 | (b2 << 8) };
    case 6:
      return { kind: 'macro', index: b1 };
    case 8:
      return { kind: 'dks', slot: b1 };
    default:
      return { kind: 'other', type: t, raw: [t, b1, b2, b3] };
  }
}

export function modifierNames(mods: number): string[] {
  return MODIFIERS.filter((_, i) => mods & (1 << i));
}

export function hidName(usage: number): string {
  return HID_NAMES[usage] ?? `0x${usage.toString(16).padStart(2, '0')}`;
}

/** Short human label for a key action, e.g. "A", "LCtrl", "LCtrl+C", "Vol+", "Macro 2". */
export function actionLabel(a: KeyAction): string {
  switch (a.kind) {
    case 'default':
      return '—';
    case 'key': {
      const mods = modifierNames(a.mods);
      if (a.usage === 0) return mods.join('+') || 'None';
      return [...mods, hidName(a.usage)].join('+');
    }
    case 'consumer':
      return CONSUMER_NAMES[a.usage] ?? `Media 0x${a.usage.toString(16)}`;
    case 'mouse':
      return `Mouse ${a.button}/${a.value}`;
    case 'macro':
      return `Macro ${a.index}`;
    case 'dks':
      return `DKS ${a.slot}`;
    case 'other': {
      const names: Record<number, string> = { 9: 'Mod-tap', 10: 'Toggle', 11: 'SOCD', 12: 'Snap' };
      return names[a.type] ?? `Type ${a.type}`;
    }
  }
}

/**
 * Default HID usage of each physical ATO87 key, from the vendor layout table (PROTOCOL.md §11).
 * Modifiers are 0xE0–0xE7; Fn (85) has none.
 */
const DEFAULT_USAGE: Record<number, number> = {
  0: 0x29, 1: 0x3a, 2: 0x3b, 3: 0x3c, 4: 0x3d, 5: 0x3e, 6: 0x3f, 7: 0x40, 8: 0x41, 9: 0x42, 10: 0x43,
  11: 0x44, 12: 0x45, 99: 0x46, 100: 0x47, 102: 0x48,
  16: 0x35, 17: 0x1e, 18: 0x1f, 19: 0x20, 20: 0x21, 21: 0x22, 22: 0x23, 23: 0x24, 24: 0x25, 25: 0x26,
  26: 0x27, 27: 0x2d, 28: 0x2e, 92: 0x2a, 103: 0x49, 104: 0x4a, 105: 0x4b,
  32: 0x2b, 33: 0x14, 34: 0x1a, 35: 0x08, 36: 0x15, 37: 0x17, 38: 0x1c, 39: 0x18, 40: 0x0c, 41: 0x12,
  42: 0x13, 43: 0x2f, 44: 0x30, 60: 0x31, 106: 0x4c, 107: 0x4d, 108: 0x4e,
  48: 0x39, 49: 0x04, 50: 0x16, 51: 0x07, 52: 0x09, 53: 0x0a, 54: 0x0b, 55: 0x0d, 56: 0x0e, 57: 0x0f,
  58: 0x33, 59: 0x34, 76: 0x28,
  64: 0xe1, 65: 0x1d, 66: 0x1b, 67: 0x06, 68: 0x19, 69: 0x05, 70: 0x11, 71: 0x10, 72: 0x36, 73: 0x37,
  74: 0x38, 75: 0xe5, 90: 0x52,
  80: 0xe0, 81: 0xe3, 82: 0xe2, 83: 0x2c, 84: 0xe6, 86: 0x65, 87: 0xe4, 88: 0x50, 89: 0x51, 91: 0x4f,
};

/** The type-2 action a key would have if it is not remapped, or null if unknown (e.g. Fn). */
export function defaultAction(keyIndex: number): KeyAction | null {
  const u = DEFAULT_USAGE[keyIndex];
  if (u === undefined) return null;
  return u >= 0xe0 && u <= 0xe7 ? { kind: 'key', mods: 1 << (u - 0xe0), usage: 0 } : { kind: 'key', mods: 0, usage: u };
}

/** True when the base-layer entry differs from the key's factory function. 'default' (type 0) counts as unchanged. */
export function isRemapped(keyIndex: number, a: KeyAction): boolean {
  const d = defaultAction(keyIndex);
  if (!d || a.kind === 'default') return false;
  return JSON.stringify(a) !== JSON.stringify(d);
}

// ---------------------------------------------------------------- editing (Phase 3 increment 2)

/** Media keys this driver lets you assign (consumer-page usages). */
export const ASSIGNABLE_CONSUMER: readonly number[] = [0xe2, 0xe9, 0xea, 0xcd, 0xb5, 0xb6, 0xb7, 0x6f, 0x70, 0x183, 0x18a, 0x192, 0x194, 0x223];

/** Keyboard-page usages accepted in a type-2 entry: A (0x04) through F24 (0x73). */
const MIN_USAGE = 0x04;
const MAX_USAGE = 0x73;

/** Encode an editable action into the 4-byte table entry. Other kinds are not editable here. */
export function encodeKeyEntry(a: KeyAction): [number, number, number, number] {
  switch (a.kind) {
    case 'default':
      return [0, 0, 0, 0];
    case 'key':
      return [2, a.mods & 0xff, a.usage & 0xff, 0];
    case 'consumer':
      return [3, a.usage & 0xff, (a.usage >> 8) & 0xff, 0];
    default:
      throw new Error(`${a.kind} actions cannot be assigned by this driver`);
  }
}

export function setKeyEntry(table: Uint8Array, keyIndex: number, a: KeyAction): void {
  const o = keyIndex * KEYMAP_ENTRY_LEN;
  if (o < 0 || o + KEYMAP_ENTRY_LEN > table.length) throw new RangeError(`key index ${keyIndex} out of range`);
  table.set(encodeKeyEntry(a), o);
}

export interface PickerItem {
  label: string;
  action: KeyAction;
}

/** Grouped list for the "assign" dropdown. */
export const PICKER_GROUPS: { group: string; items: PickerItem[] }[] = (() => {
  const key = (usage: number): PickerItem => ({ label: hidName(usage), action: { kind: 'key', mods: 0, usage } });
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => key(a + i));
  return [
    { group: 'Letters', items: range(0x04, 0x1d) },
    { group: 'Numbers', items: range(0x1e, 0x27) },
    { group: 'Function keys', items: [...range(0x3a, 0x45), ...range(0x68, 0x73)] },
    { group: 'Editing', items: [0x28, 0x29, 0x2a, 0x2b, 0x2c, 0x39, 0x65].map(key) },
    { group: 'Navigation', items: [0x49, 0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f, 0x50, 0x51, 0x52, 0x46, 0x47, 0x48].map(key) },
    { group: 'Symbols', items: range(0x2d, 0x38).filter((i) => i.action.kind === 'key' && i.action.usage !== 0x32) },
    { group: 'Keypad', items: range(0x53, 0x63) },
    {
      group: 'Modifiers',
      items: MODIFIERS.map((m, i) => ({ label: m, action: { kind: 'key', mods: 1 << i, usage: 0 } as KeyAction })),
    },
    {
      group: 'Media',
      items: ASSIGNABLE_CONSUMER.map((u) => ({ label: CONSUMER_NAMES[u], action: { kind: 'consumer', usage: u } as KeyAction })),
    },
  ];
})();

/** Index of the Fn key: never remappable on the base layer, so the Fn layer stays reachable. */
export const FN_KEY_INDEX = 85;

/**
 * Compare a proposed keymap table with the last one read from the board. Returns one message per
 * problem (empty = OK). Unchanged entries are always accepted. Changed entries must:
 * - belong to one of the 87 physical keys (`validIndexes`);
 * - not be the Fn key on the base layer;
 * - decode to default / key / consumer with byte 3 = 0, a usage in range, and a known media code.
 */
export function validateKeymapWrite(
  before: Uint8Array,
  after: Uint8Array,
  layer: 'base' | 'fn',
  validIndexes: ReadonlySet<number>,
): string[] {
  if (before.length !== after.length || after.length !== 512) return [`keymap table must be 512 bytes`];
  const errors: string[] = [];
  for (let idx = 0; idx < after.length / KEYMAP_ENTRY_LEN; idx++) {
    const o = idx * KEYMAP_ENTRY_LEN;
    let changed = false;
    for (let i = o; i < o + KEYMAP_ENTRY_LEN; i++) if (before[i] !== after[i]) changed = true;
    if (!changed) continue;
    if (!validIndexes.has(idx)) {
      errors.push(`slot ${idx} is not a physical key and must not change`);
      continue;
    }
    if (layer === 'base' && idx === FN_KEY_INDEX) {
      errors.push('the Fn key cannot be remapped on the base layer (you would lose the Fn layer)');
      continue;
    }
    const a = decodeKeyEntry(after, idx);
    if (after[o + 3] !== 0 && a.kind !== 'default') errors.push(`key ${idx}: byte 3 must be 0`);
    if (a.kind === 'default') {
      if (after.subarray(o, o + 4).some((b) => b !== 0)) errors.push(`key ${idx}: a type-0 entry must be all zeros`);
    } else if (a.kind === 'key') {
      if (a.usage === 0 && a.mods === 0) errors.push(`key ${idx}: empty key (no usage, no modifier)`);
      if (a.usage !== 0 && (a.usage < MIN_USAGE || a.usage > MAX_USAGE)) errors.push(`key ${idx}: usage 0x${a.usage.toString(16)} not allowed`);
    } else if (a.kind === 'consumer') {
      if (!ASSIGNABLE_CONSUMER.includes(a.usage)) errors.push(`key ${idx}: media code 0x${a.usage.toString(16)} not allowed`);
    } else {
      errors.push(`key ${idx}: ${a.kind} entries cannot be written by this driver`);
    }
  }
  return errors;
}
