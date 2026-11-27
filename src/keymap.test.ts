import { describe, expect, it } from 'vitest';
import { actionLabel, decodeKeyEntry, defaultAction, hidName, isRemapped } from './keymap';
import { KEYS } from './layout';
import { decodeKeyColor, decodeLighting, effectName } from './lighting';

const entryTable = (idx: number, bytes: number[]) => {
  const t = new Uint8Array(512);
  t.set(bytes, idx * 4);
  return t;
};

describe('keymap decoding', () => {
  it.each([
    [[2, 0, 0x04, 0], { kind: 'key', mods: 0, usage: 0x04 }, 'A'],
    [[2, 0x01, 0, 0], { kind: 'key', mods: 1, usage: 0 }, 'LCtrl'],
    [[2, 0x03, 0x06, 0], { kind: 'key', mods: 3, usage: 0x06 }, 'LCtrl+LShift+C'],
    [[3, 0xe9, 0x00, 0], { kind: 'consumer', usage: 0xe9 }, 'Vol+'],
    [[3, 0x92, 0x01, 0], { kind: 'consumer', usage: 0x192 }, 'Calc'],
    [[6, 2, 0, 0], { kind: 'macro', index: 2 }, 'Macro 2'],
    [[0, 0, 0, 0], { kind: 'default' }, '—'],
    [[11, 1, 4, 7], { kind: 'other', type: 11, raw: [11, 1, 4, 7] }, 'SOCD'],
  ])('%j → %j (%s)', (bytes, action, label) => {
    const a = decodeKeyEntry(entryTable(49, bytes), 49);
    expect(a).toEqual(action);
    expect(actionLabel(a)).toBe(label);
  });

  it('names HID usages, falling back to hex', () => {
    expect(hidName(0x3a)).toBe('F1');
    expect(hidName(0x27)).toBe('0');
    expect(hidName(0xab)).toBe('0xab');
  });

  it('knows the factory function of every key except Fn', () => {
    for (const k of KEYS) {
      if (k.label === 'Fn') expect(defaultAction(k.idx)).toBeNull();
      else expect(defaultAction(k.idx), k.label).not.toBeNull();
    }
  });

  it("default usages agree with the layout's key labels", () => {
    // Every key whose label is a plain HID name (A, F5, PgUp…) must decode to that label.
    for (const k of KEYS) {
      const d = defaultAction(k.idx);
      if (!d || d.kind !== 'key' || d.usage === 0) continue;
      if (['`', '\\', 'Space', 'Win', 'Alt', 'Ctrl', 'Shift'].includes(k.label)) continue;
      expect(actionLabel(d), `key ${k.idx}`).toBe(k.label);
    }
  });

  it('flags remaps but not factory or type-0 entries', () => {
    expect(isRemapped(49, { kind: 'key', mods: 0, usage: 0x04 })).toBe(false); // A is A
    expect(isRemapped(80, { kind: 'key', mods: 1, usage: 0 })).toBe(false); // LCtrl is LCtrl
    expect(isRemapped(48, { kind: 'key', mods: 1, usage: 0 })).toBe(true); // Caps → LCtrl
    expect(isRemapped(49, { kind: 'default' })).toBe(false);
    expect(isRemapped(85, { kind: 'key', mods: 0, usage: 0x04 })).toBe(false); // Fn: unknown default
  });
});

describe('lighting decoding', () => {
  it('decodes the effect table layout', () => {
    const t = new Uint8Array(16);
    t.set([0x07, 255, 0, 128, 255, 0, 0, 0, 1, 5, 3, 2, 0, 0, 0xaa, 0x55]);
    expect(decodeLighting(t)).toEqual({ effect: 7, r: 255, g: 0, b: 128, rainbow: 1, brightness: 5, speed: 3, direction: 2 });
    expect(effectName(7)).toBe('Breathing');
    expect(effectName(0x80)).toBe('Custom (per-key)');
    expect(effectName(0x42)).toBe('Unknown 0x42');
  });

  it('decodes per-key colours [idx, R, G, B]', () => {
    const t = new Uint8Array(512);
    t.set([49, 10, 20, 30], 49 * 4);
    expect(decodeKeyColor(t, 49)).toEqual({ tag: 49, r: 10, g: 20, b: 30 });
  });
});

import { FN_KEY_INDEX, PICKER_GROUPS, encodeKeyEntry, setKeyEntry, validateKeymapWrite } from './keymap';

describe('keymap encoding (vendor getUpdateKeyData byte layout)', () => {
  it.each([
    [{ kind: 'key', mods: 0, usage: 0x04 }, [2, 0, 0x04, 0]],
    [{ kind: 'key', mods: 0x01, usage: 0 }, [2, 0x01, 0, 0]],
    [{ kind: 'key', mods: 0x01, usage: 0x06 }, [2, 0x01, 0x06, 0]],
    [{ kind: 'consumer', usage: 0xe9 }, [3, 0xe9, 0x00, 0]],
    [{ kind: 'consumer', usage: 0x192 }, [3, 0x92, 0x01, 0]],
    [{ kind: 'default' }, [0, 0, 0, 0]],
  ] as const)('%j → %j', (action, bytes) => {
    expect(encodeKeyEntry(action as never)).toEqual(bytes);
    const t = new Uint8Array(512);
    setKeyEntry(t, 48, action as never);
    expect(decodeKeyEntry(t, 48)).toEqual(action);
  });

  it('refuses kinds this driver does not write', () => {
    expect(() => encodeKeyEntry({ kind: 'macro', index: 1 })).toThrow();
  });

  it('every picker item encodes and passes the validator', () => {
    const valid = new Set(KEYS.map((k) => k.idx));
    for (const g of PICKER_GROUPS) {
      for (const item of g.items) {
        const after = new Uint8Array(512);
        setKeyEntry(after, 48, item.action);
        expect(validateKeymapWrite(new Uint8Array(512), after, 'base', valid), `${g.group}/${item.label}`).toEqual([]);
      }
    }
  });
});

describe('validateKeymapWrite', () => {
  const valid = new Set(KEYS.map((k) => k.idx));
  const edit = (idx: number, bytes: number[]) => {
    const t = new Uint8Array(512);
    t.set(bytes, idx * 4);
    return t;
  };
  const before = new Uint8Array(512);

  it('accepts a remap and an unchanged table', () => {
    expect(validateKeymapWrite(before, edit(48, [2, 1, 0, 0]), 'base', valid)).toEqual([]);
    expect(validateKeymapWrite(before, before.slice(), 'base', valid)).toEqual([]);
  });

  it('keeps the Fn key on the base layer, but allows an Fn-layer function on it', () => {
    expect(validateKeymapWrite(before, edit(FN_KEY_INDEX, [2, 0, 4, 0]), 'base', valid).join()).toMatch(/Fn key/);
    expect(validateKeymapWrite(before, edit(FN_KEY_INDEX, [2, 0, 4, 0]), 'fn', valid)).toEqual([]);
  });

  it.each([
    ['a slot with no physical key', 13, [2, 0, 4, 0], /not a physical key/],
    ['byte 3 set', 48, [2, 0, 4, 9], /byte 3/],
    ['an empty key', 48, [2, 0, 0, 0], /empty key/],
    ['a usage out of range', 48, [2, 0, 0xa5, 0], /not allowed/],
    ['an unknown media code', 48, [3, 0x34, 0x12, 0], /media code/],
    ['a macro entry', 48, [6, 1, 0, 0], /cannot be written/],
    ['a dirty type-0 entry', 48, [0, 5, 0, 0], /all zeros/],
  ])('refuses %s', (_n, idx, bytes, re) => {
    expect(validateKeymapWrite(before, edit(idx as number, bytes as number[]), 'base', valid).join('\n')).toMatch(re as RegExp);
  });

  it('accepts restoring a remapped key to default', () => {
    const remapped = edit(48, [2, 1, 0, 0]);
    expect(validateKeymapWrite(remapped, new Uint8Array(512), 'base', valid)).toEqual([]);
  });
});

import { encodeLighting, sameLighting, validateLighting, WRITABLE_EFFECTS } from './lighting';

describe('lighting encoding (vendor getSendReportAll layout)', () => {
  const real = { effect: 0x0b, r: 255, g: 255, b: 255, rainbow: 1, brightness: 5, speed: 3, direction: 1 };

  it('encodes the real board state with FF at byte 4 and AA 55 trailer', () => {
    expect(Array.from(encodeLighting(real))).toEqual([0x0b, 255, 255, 255, 0xff, 0, 0, 0, 1, 5, 3, 1, 0, 0, 0xaa, 0x55]);
  });

  it('round-trips through decode, and matches the board read despite bytes 4/14/15', () => {
    const boardRead = new Uint8Array([0x0b, 0xff, 0xff, 0xff, 0, 0, 0, 0, 1, 5, 3, 1, 0, 0, 0, 0]); // captured [HW]
    expect(sameLighting(decodeLighting(encodeLighting(real)), decodeLighting(boardRead))).toBe(true);
  });

  it('accepts valid states and "off"', () => {
    expect(validateLighting(real)).toEqual([]);
    expect(validateLighting({ ...real, effect: 0 })).toEqual([]);
    for (const e of WRITABLE_EFFECTS) expect(validateLighting({ ...real, effect: e })).toEqual([]);
  });

  it.each([
    ['unknown effect', { effect: 0x42 }, /effect/],
    ['brightness 0', { brightness: 0 }, /brightness/],
    ['brightness 6', { brightness: 6 }, /brightness/],
    ['speed 9', { speed: 9 }, /speed/],
    ['direction 2', { direction: 2 }, /direction/],
    ['rainbow 2', { rainbow: 2 }, /rainbow/],
    ['colour 300', { r: 300 }, /red/],
  ])('refuses %s', (_n, patch, re) => {
    expect(validateLighting({ ...real, ...patch }).join()).toMatch(re);
  });
});

import { mergeKnownLighting, sameReportedLighting } from './lighting';

describe('lighting read-back quirk [HW]', () => {
  const written = { effect: 0x01, r: 255, g: 0, b: 0, rainbow: 0, brightness: 5, speed: 3, direction: 1 };
  // What the board actually reported after "static red" was written and shown (captured 2026-11-27).
  const reported = decodeLighting(new Uint8Array([0x01, 0xff, 0xff, 0xff, 0, 0, 0, 0, 1, 5, 3, 1, 0, 0, 0, 0]));

  it('a raw comparison would wrongly fail; the reported-fields comparison passes', () => {
    expect(sameLighting(reported, written)).toBe(false);
    expect(sameReportedLighting(reported, written)).toBe(true);
  });

  it('still catches a wrong effect or brightness', () => {
    expect(sameReportedLighting({ ...reported, effect: 0x0b }, written)).toBe(false);
    expect(sameReportedLighting({ ...reported, brightness: 2 }, written)).toBe(false);
  });

  it('merges the last written colour over the stale read', () => {
    expect(mergeKnownLighting(reported, written)).toEqual(written);
    expect(mergeKnownLighting(reported, null)).toEqual(reported);
  });
});

import { lightingFromBackup } from './lighting';

describe('lighting backup restore [HW regression]', () => {
  it('does not take colour/rainbow from a backup (the board reports them stale)', () => {
    const userWhiteWave = { effect: 0x0b, r: 255, g: 255, b: 255, rainbow: 0, brightness: 5, speed: 3, direction: 1 };
    const backupStale = { ...userWhiteWave, rainbow: 1, effect: 0x07, brightness: 3 };
    expect(lightingFromBackup(backupStale, userWhiteWave)).toEqual({ ...userWhiteWave, effect: 0x07, brightness: 3 });
  });
});

import { encodeKeyColors, sameKeyColors, setKeyColor, validateKeyColorWrite } from './lighting';

describe('per-key colours (vendor getUserPack layout)', () => {
  const valid = new Set(KEYS.map((k) => k.idx));

  it('encodes 126 × [slot, R, G, B] = 504 bytes, slot index in byte 0 even for unused slots', () => {
    const t = new Uint8Array(512); // real board read: all zeros
    setKeyColor(t, 34, { r: 255, g: 0, b: 0 }); // W red
    const w = encodeKeyColors(t);
    expect(w.length).toBe(504);
    expect(Array.from(w.subarray(34 * 4, 34 * 4 + 4))).toEqual([34, 255, 0, 0]);
    expect(Array.from(w.subarray(13 * 4, 13 * 4 + 4))).toEqual([13, 0, 0, 0]); // slot 13: no key, index still written
    expect(Array.from(w.subarray(0, 4))).toEqual([0, 0, 0, 0]);
  });

  it('validator: physical keys may change, empty slots may not; index-byte differences are fine', () => {
    const before = new Uint8Array(512);
    const after = before.slice();
    setKeyColor(after, 49, { r: 1, g: 2, b: 3 });
    expect(validateKeyColorWrite(before, after, valid)).toEqual([]);
    after[13 * 4] = 13; // index byte only
    expect(validateKeyColorWrite(before, after, valid)).toEqual([]);
    after[13 * 4 + 1] = 9; // RGB of a non-key slot
    expect(validateKeyColorWrite(before, after, valid).join()).toMatch(/slot 13/);
  });

  it('sameKeyColors ignores the index byte', () => {
    const a = new Uint8Array(512);
    const b = encodeKeyColors(a);
    expect(sameKeyColors(a, b)).toBe(true);
  });
});

describe('Custom effect numbering [HW]', () => {
  it('the board reports Custom as 0x14; reads are normalised to 0x80', () => {
    const reported = new Uint8Array([0x14, 0xff, 0xff, 0xff, 0, 0, 0, 0, 1, 5, 3, 1, 0, 0, 0, 0]); // captured after writing 0x80
    const l = decodeLighting(reported);
    expect(l.effect).toBe(0x80);
    expect(effectName(l.effect)).toBe('Custom (per-key)');
    expect(sameReportedLighting(l, { ...l, effect: 0x80 })).toBe(true);
  });
});
