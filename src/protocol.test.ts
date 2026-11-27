/**
 * Encoder tests. Expected bytes are the examples in PROTOCOL.md, which were derived from
 * the vendor's packet builders (analysis/app.*.pretty.js, the `Ra` object at ~line 65028).
 */
import { describe, expect, it } from 'vitest';
import {
  Cmd,
  applyReply,
  assertAllowed,
  buildEndOfBatch,
  buildFactoryReset,
  buildPacket,
  buildReadRequests,
  buildSimpleCommand,
  chunkTable,
  decodeDeviceInfo,
  decodeRT,
  decodeSettings,
  encodeRT,
  encodeSettings,
  isKnownBoard,
  MODELS,
  mmToRaw,
  parseReply,
  setKeyRT,
  toHex,
  validateRTWrite,
  type KeyRT,
} from './protocol';

/** Parse "AA 10 38" into a 64-byte zero-padded packet. */
function pkt(hex: string): Uint8Array {
  const out = new Uint8Array(64);
  hex
    .trim()
    .split(/\s+/)
    .forEach((h, i) => (out[i] = parseInt(h, 16)));
  return out;
}

describe('packet header', () => {
  it('device-info read is a single chunk with the LEN=0x38 quirk', () => {
    const reqs = buildReadRequests(Cmd.ReadDeviceInfo);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toEqual(pkt('AA 10 38 00 00 00 00 00'));
  });

  it('RT table read is 19 chunks; offsets step by 56; last chunk LEN=16 at 0x3F0', () => {
    const reqs = buildReadRequests(Cmd.ReadRT);
    expect(reqs).toHaveLength(19);
    expect(reqs[0]).toEqual(pkt('AA 17 38 00 00'));
    expect(reqs[1]).toEqual(pkt('AA 17 38 38 00'));
    expect(reqs[2]).toEqual(pkt('AA 17 38 70 00'));
    expect(reqs[18]).toEqual(pkt('AA 17 10 F0 03'));
  });

  it('all packets are exactly 64 bytes', () => {
    for (const p of buildReadRequests(Cmd.ReadRT)) expect(p.length).toBe(64);
  });

  it('offset is little-endian u16', () => {
    const p = buildPacket(0x27, 56, 0x0188, []);
    expect([p[3], p[4]]).toEqual([0x88, 0x01]);
  });
});

describe('RT record encoding (0.01 mm, u16 LE)', () => {
  it('1.20 mm → 120 → 78 00', () => {
    expect(mmToRaw(1.2)).toBe(120);
    const b = encodeRT({ switchType: 0, flags: 0, actuation: 120, press: 30, release: 30 });
    expect(toHex(b)).toBe('00 00 78 00 1E 00 1E 00');
  });

  it('RT disabled at 2.00 mm → 00 00 C8 00 00 00 00 00', () => {
    const b = encodeRT({ switchType: 0, flags: 0, actuation: mmToRaw(2.0), press: 0, release: 0 });
    expect(toHex(b)).toBe('00 00 C8 00 00 00 00 00');
  });

  it('flags and values above 255 round-trip', () => {
    const t = new Uint8Array(1024);
    const rec = { switchType: 2, flags: 0x05, actuation: 340, press: 240, release: 8 };
    setKeyRT(t, 91, rec);
    expect(decodeRT(t, 91)).toEqual(rec);
    expect(t[91 * 8 + 2]).toBe(0x54);
    expect(t[91 * 8 + 3]).toBe(0x01);
  });

  it('PROTOCOL.md example: key A (idx 49) lands at the start of write chunk 7', () => {
    const t = new Uint8Array(1024);
    setKeyRT(t, 49, { switchType: 0, flags: 0, actuation: 120, press: 30, release: 30 });
    const chunks = chunkTable(Cmd.WriteRT, t);
    expect(chunks).toHaveLength(19);
    expect(toHex(chunks[7].subarray(0, 16))).toBe('AA 27 38 88 01 00 00 00 00 00 78 00 1E 00 1E 00');
  });

  it('rejects out-of-range values', () => {
    expect(() => encodeRT({ switchType: 0, flags: 0, actuation: 70000, press: 0, release: 0 })).toThrow();
    expect(() => setKeyRT(new Uint8Array(1024), 128, { switchType: 0, flags: 0, actuation: 1, press: 0, release: 0 })).toThrow();
  });
});

describe('settings (0x21)', () => {
  it('8 kHz settings write is one chunk, LEN=0x38, rate at payload[5]', () => {
    const s = { sleepTimer: 0, pollingRate: 6, topDeadZone: 0, bottomDeadZone: 0, stability: 0, autoCalibration: 0, singleKeyWakeup: 0 };
    const chunks = chunkTable(Cmd.WriteSettings, encodeSettings(s));
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toEqual(pkt('AA 21 38 00 00 00 00 00 00 00 00 00 00 06'));
  });

  it('decode ↔ encode round-trip', () => {
    const t = new Uint8Array(32);
    t.set([0, 0, 0, 10, 0, 5, 0, 0, 30, 20, 0, 1, 0, 0, 1, 1]);
    const s = decodeSettings(t);
    expect(s).toEqual({ sleepTimer: 10, pollingRate: 5, topDeadZone: 30, bottomDeadZone: 20, stability: 1, autoCalibration: 1, singleKeyWakeup: 1 });
    expect(encodeSettings(s)).toEqual(t.subarray(0, 16));
  });
});

describe('simple commands', () => {
  it('factory reset is AA 0F FF', () => {
    expect(buildFactoryReset()).toEqual(pkt('AA 0F FF 00 00 00'));
  });
  it('end-of-batch marker is AA 00 38', () => {
    expect(buildEndOfBatch()).toEqual(pkt('AA 00 38 00 00 00 00 00'));
  });
});

describe('allow-list', () => {
  it('accepts the Phase 2 commands', () => {
    for (const p of buildReadRequests(Cmd.ReadRT)) expect(() => assertAllowed(p)).not.toThrow();
    expect(() => assertAllowed(buildFactoryReset())).not.toThrow();
    expect(() => assertAllowed(buildEndOfBatch())).not.toThrow();
  });

  it('blocks clear-calibration 0x0F 0x05', () => {
    expect(() => assertAllowed(buildSimpleCommand(0x0f, [5, 0, 0, 0]))).toThrow(/blocked/);
  });

  it.each([0x64, 0x65, 0x66, 0x67, 0x62, 0x32, 0x42, 0x25, 0x26, 0x28, 0xff])('blocks unknown/unsafe cmd %i', (cmd) => {
    expect(() => assertAllowed(buildSimpleCommand(cmd, [0, 0, 0, 0]))).toThrow(/allow-list/);
  });

  it('rejects wrong length or missing magic', () => {
    expect(() => assertAllowed(new Uint8Array(8))).toThrow();
    expect(() => assertAllowed(new Uint8Array(64))).toThrow(/magic/);
  });
});

describe('allow-list: AE64 firmware frames (analysis/COMPARISON.md §3)', () => {
  /** AE64 frames have no magic: [family, sub, …]. 0x08 is its firmware/bootloader family. */
  const ae64 = (bytes: number[]) => {
    const p = new Uint8Array(64);
    p.set(bytes);
    return p;
  };
  it.each([
    ['08 01 enter bootloader', [0x08, 0x01]],
    ['08 02 write chunk', [0x08, 0x02, 0, 0, 0, 0, 56, 0, 0xde, 0xad]],
    ['08 03 verify', [0x08, 0x03]],
    ['08 04 boot', [0x08, 0x04]],
  ])('rejects AE64 %s as sent', (_name, bytes) => {
    expect(() => assertAllowed(ae64(bytes))).toThrow(/magic/);
  });
  it.each([0x01, 0x02, 0x03, 0x04, 0x08])('rejects the same frame wrapped as AA %i …', (sub) => {
    expect(() => assertAllowed(pkt(`AA 08 ${sub.toString(16)} 00`))).toThrow(/allow-list/);
    expect(() => assertAllowed(pkt(`AA ${sub.toString(16)} 00`))).toThrow(/allow-list/);
  });
});

describe('allow-list: argument bounds', () => {
  it('base keymap 0x22, lighting 0x23 and key colours 0x24 are allowed; Fn-layer 0x26 is blocked', () => {
    const colors = chunkTable(0x24, new Uint8Array(504));
    expect(colors).toHaveLength(9); // 504 = 9 × 56 exactly
    expect(colors.every((p) => p[2] === 0x38)).toBe(true); // no short final chunk
    for (const p of colors) expect(() => assertAllowed(p)).not.toThrow();
    expect(() => assertAllowed(pkt('AA 24 38 F8 01'))).toThrow(); // offset 504 is past the 504-byte write
    const light = chunkTable(0x23, new Uint8Array([0x0b, 255, 255, 255, 0xff, 0, 0, 0, 1, 5, 3, 1, 0, 0, 0xaa, 0x55]));
    expect(light).toHaveLength(1);
    expect(light[0][2]).toBe(0x38); // single-chunk LEN quirk
    expect(() => assertAllowed(light[0])).not.toThrow();
    for (const p of chunkTable(0x22, new Uint8Array(512).fill(2))) expect(() => assertAllowed(p)).not.toThrow();
    expect(() => assertAllowed(chunkTable(0x26, new Uint8Array(512))[0])).toThrow(/allow-list/); // ignored by the firmware [HW]
    expect(chunkTable(0x22, new Uint8Array(512))).toHaveLength(10);
    expect(() => assertAllowed(pkt('AA 22 38 30 02'))).toThrow(/beyond/); // offset 560 is past the 512-byte table
    expect(buildReadRequests(Cmd.ReadKeymap)).toHaveLength(10); // 512 B = 9×56 + 8
    expect(buildReadRequests(Cmd.ReadKeymap)[9]).toEqual(pkt('AA 12 08 F8 01'));
    expect(buildReadRequests(Cmd.ReadLighting)).toEqual([pkt('AA 13 38 00 00')]);
  });

  it('accepts every packet the encoders produce', () => {
    for (const cmd of [Cmd.ReadDeviceInfo, Cmd.ReadSettings, Cmd.ReadKeymap, Cmd.ReadLighting, Cmd.ReadKeyColors, Cmd.ReadFnKeymap, Cmd.ReadRT]) {
      for (const p of buildReadRequests(cmd)) expect(() => assertAllowed(p)).not.toThrow();
    }
    const rt = new Uint8Array(1024).fill(0x11);
    for (const p of chunkTable(Cmd.WriteRT, rt)) expect(() => assertAllowed(p)).not.toThrow();
    const s = encodeSettings({ sleepTimer: 1, pollingRate: 6, topDeadZone: 2, bottomDeadZone: 3, stability: 1, autoCalibration: 1, singleKeyWakeup: 1 });
    for (const p of chunkTable(Cmd.WriteSettings, s)) expect(() => assertAllowed(p)).not.toThrow();
  });

  it.each([
    ['LEN above 56', 'AA 17 39 00 00'],
    ['LEN 0', 'AA 17 00 00 00'],
    ['offset not a multiple of 56', 'AA 17 38 01 00'],
    ['offset beyond the table', 'AA 17 38 F8 03'],
    ['short LEN on a non-final chunk', 'AA 17 10 00 00'],
    ['final chunk not ending at 1024', 'AA 17 08 F0 03'],
    ['single-chunk table at offset 56', 'AA 10 38 38 00'],
    ['single-chunk table with LEN 24', 'AA 10 18 00 00'],
    ['non-zero reserved header byte', 'AA 17 38 00 00 01'],
    ['read request carrying data', 'AA 11 38 00 00 00 00 00 FF'],
    ['settings write with bytes past 16', 'AA 21 38 00 00 00 00 00 ' + '00 '.repeat(16) + '01'],
    ['end marker with data', 'AA 00 38 00 00 00 00 00 01'],
    ['end marker at an offset', 'AA 00 38 38 00'],
    ['reset with extra params', 'AA 0F FF 01'],
  ])('rejects %s', (_name, hex) => {
    expect(() => assertAllowed(pkt(hex))).toThrow();
  });
});

describe('validateRTWrite', () => {
  const limits = MODELS[0x8030];
  const base = () => {
    const t = new Uint8Array(1024);
    setKeyRT(t, 49, { switchType: 2, flags: 0x02, actuation: 120, press: 0, release: 0 });
    return t;
  };

  it('accepts a normal edit', () => {
    const b = base();
    const a = b.slice();
    setKeyRT(a, 49, { switchType: 2, flags: 0x03, actuation: 200, press: 16, release: 30 });
    expect(validateRTWrite(b, a, limits)).toEqual([]);
  });

  it('allows unchanged records that are outside the UI range (e.g. 0 = firmware default)', () => {
    const b = base();
    expect(validateRTWrite(b, b.slice(), limits)).toEqual([]);
  });

  it.each([
    ['switch-type byte change', (r: KeyRT) => (r.switchType = 1), /switch-type/],
    ['protected flag bit change', (r: KeyRT) => (r.flags = 0x00), /protected flag/],
    ['actuation above trip', (r: KeyRT) => (r.actuation = 341), /actuation/],
    ['actuation below 0.10 mm', (r: KeyRT) => (r.actuation = 5), /actuation/],
    ['sensitivity below min', (r: KeyRT) => ((r.press = 4), (r.release = 16)), /RT/],
    ['sensitivity above max', (r: KeyRT) => ((r.press = 16), (r.release = 241)), /RT/],
  ])('refuses %s', (_name, mutate, re) => {
    const b = base();
    const a = b.slice();
    const r = decodeRT(a, 49);
    mutate(r);
    setKeyRT(a, 49, r);
    expect(validateRTWrite(b, a, limits).join('\n')).toMatch(re);
  });

  it('refuses changes to the unused tail', () => {
    const b = base();
    const a = b.slice();
    a[1020] = 1;
    expect(validateRTWrite(b, a, limits).join()).toMatch(/unused byte/);
  });
});

describe('isKnownBoard', () => {
  it.each([
    ['Ato87', 0x8030, true],
    ['ATO87 HE', 0x8051, true],
    ['Ato 87', 0x8030, true],
    ['Ato87', 0x8031, false],
    ['Fighting68', 0x8030, false],
    ['Ato870', 0x8030, false],
    ['', 0x8030, false],
  ])('%s / 0x%s → %s', (name, pid, ok) => {
    expect(isKnownBoard(name as string, pid as number)).toBe(ok);
  });
});

describe('replies', () => {
  it('parseReply + applyReply copy payload to offset', () => {
    const r = pkt('55 17 10 F0 03 00 00 00 01 02 03 04 05 06 07 08 09 0A 0B 0C 0D 0E 0F 10');
    const rep = parseReply(r)!;
    expect(rep).toMatchObject({ cmd: 0x17, len: 16, offset: 1008 });
    const table = new Uint8Array(1024);
    applyReply(table, rep);
    expect(Array.from(table.subarray(1008, 1024))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  });

  it('real ATO87 (PID 0x8051) device-info reply, captured 2026-11-27', () => {
    const real = pkt('55 10 38 00 00 00 00 00 00 00 00 92 45 0C 51 80 02 01 00 00 66 01 04 10 0F 10');
    const rep = parseReply(real)!;
    expect(rep).toMatchObject({ cmd: 0x10, len: 0x38, offset: 0 });
    const table = new Uint8Array(24);
    applyReply(table, rep);
    // The board's own VID and PID sit little-endian at table offsets 4–5 and 6–7.
    expect(table[4] | (table[5] << 8)).toBe(0x0c45);
    expect(table[6] | (table[7] << 8)).toBe(0x8051);
    // Vendor formulas hold on this board: firmware 1.02, macro capacity 0x1200.
    expect(decodeDeviceInfo(table)).toMatchObject({ firmware: '1.02', macroMax: 0x1200 });
  });

  it('real RT chunk 8 (offset 392): W/A/S/D-style records decode as 0.50 mm + RT 0.10/0.10', () => {
    const real = pkt(
      '55 17 38 88 01 00 00 00 ' +
        '02 00 32 00 0A 00 0A 00 02 00 32 00 0A 00 0A 00 02 00 32 00 0A 00 0A 00 ' +
        '02 00 C8 00 00 00 00 00 02 00 C8 00 00 00 00 00 02 00 C8 00 00 00 00 00 02 00 C8 00 00 00 00 00',
    );
    const table = new Uint8Array(1024);
    applyReply(table, parseReply(real)!);
    for (const idx of [49, 50, 51]) {
      expect(decodeRT(table, idx)).toEqual({ switchType: 2, flags: 0, actuation: 50, press: 10, release: 10 });
    }
    expect(decodeRT(table, 52)).toEqual({ switchType: 2, flags: 0, actuation: 200, press: 0, release: 0 });
  });

  it('rejects replies that do not start with 0x55 (a request echoed back is not a reply)', () => {
    expect(parseReply(pkt('AA 10 38 00 00'))).toBeNull();
  });

  it('applyReply never writes past the table end', () => {
    const table = new Uint8Array(24);
    applyReply(table, parseReply(pkt('55 10 38 00 00 00 00 00 FF FF'))!);
    expect(table.length).toBe(24);
  });

  it('device info decodes BCD-ish firmware version', () => {
    const t = new Uint8Array(24);
    t[8] = 0x05;
    t[9] = 1;
    t[2] = 0xa0;
    t[3] = 0x0f;
    expect(decodeDeviceInfo(t)).toMatchObject({ firmware: '1.05', macroMax: 4000 });
  });
});
