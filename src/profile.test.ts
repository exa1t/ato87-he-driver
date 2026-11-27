import { describe, expect, it } from 'vitest';
import {
  applyProfileColors,
  applyProfileRT,
  deleteProfile,
  listProfiles,
  makeProfile,
  parseProfile,
  profileFileName,
  storeProfile,
} from './profile';
import { decodeRT, setKeyRT } from './protocol';

const PID = 0x8051;
const whiteWave = { effect: 0x0b, r: 255, g: 255, b: 255, rainbow: 0, brightness: 5, speed: 3, direction: 1 };

/** Like the real board: jade (2) at 2.00 mm, WASD 0.50 + RT 0.10, slot 13 empty. */
function boardRT(switchType = 2): Uint8Array {
  const t = new Uint8Array(1024);
  for (const i of [0, 1, 33, 34, 49, 50, 51, 102]) setKeyRT(t, i, { switchType, flags: 0, actuation: 200, press: 0, release: 0 });
  for (const i of [34, 49, 50, 51]) setKeyRT(t, i, { switchType, flags: 0, actuation: 50, press: 10, release: 10 });
  return t;
}

function data() {
  const keymap = new Uint8Array(512);
  keymap.set([2, 1, 0, 0], 48 * 4); // Caps -> LCtrl
  const keyColors = new Uint8Array(512);
  keyColors.set([34, 255, 0, 0], 34 * 4);
  return { rt: boardRT(), keymap, keyColors, lighting: whiteWave, colorKnown: true };
}

describe('profile files', () => {
  it('round-trip every part, including the known lighting colour', async () => {
    const f = await makeProfile('Gaming', PID, data(), new Date('2026-11-27T12:00:00Z'));
    const p = await parseProfile(JSON.stringify(f));
    expect(p.name).toBe('Gaming');
    expect(p.productId).toBe(PID);
    expect(p.data).toEqual(data());
    expect(profileFileName(f)).toBe('ato87-profile-Gaming.json');
  });

  it('does not store colour/rainbow it does not know (the board never reports them)', async () => {
    const f = await makeProfile('x', PID, { ...data(), lighting: { ...whiteWave, rainbow: 1 }, colorKnown: false });
    const p = await parseProfile(JSON.stringify(f));
    expect(p.data.colorKnown).toBe(false);
    expect(p.data.lighting).toMatchObject({ r: 0, g: 0, b: 0, rainbow: 0, effect: 0x0b });
  });

  it('detects any edit (checksum covers name, tables and lighting)', async () => {
    const f = await makeProfile('Gaming', PID, data());
    await expect(parseProfile(JSON.stringify({ ...f, name: 'Other' }))).rejects.toThrow(/Checksum/);
    await expect(parseProfile(JSON.stringify({ ...f, data: { ...f.data, lighting: { ...whiteWave, rainbow: 1 } } }))).rejects.toThrow(/Checksum/);
  });

  it.each([
    ['not JSON', 'nope', /JSON/],
    ['a backup file', JSON.stringify({ format: 'ato87-rt-backup', version: 2 }), /Not an ATO87 profile/],
    ['a future version', JSON.stringify({ format: 'ato87-profile', version: 9 }), /version/],
  ])('refuses %s', async (_n, text, re) => {
    await expect(parseProfile(text)).rejects.toThrow(re);
  });

  it('needs a name', async () => {
    await expect(makeProfile('   ', PID, data())).rejects.toThrow(/name/);
  });
});

describe('applying a profile', () => {
  it('takes actuation/RT/full-travel from the profile but keeps the board switch type', () => {
    const profileRt = boardRT(1); // made on a board with switch type 1 (aurora)
    setKeyRT(profileRt, 33, { switchType: 1, flags: 0x01, actuation: 120, press: 20, release: 30 });
    const out = applyProfileRT(boardRT(2), profileRt);
    expect(decodeRT(out, 33)).toEqual({ switchType: 2, flags: 0x01, actuation: 120, press: 20, release: 30 });
    expect(decodeRT(out, 49).switchType).toBe(2);
  });

  it('leaves slots that are empty on this board empty', () => {
    const profileRt = boardRT();
    setKeyRT(profileRt, 13, { switchType: 2, flags: 0, actuation: 150, press: 0, release: 0 });
    expect(decodeRT(applyProfileRT(boardRT(), profileRt), 13)).toEqual({ switchType: 0, flags: 0, actuation: 0, press: 0, release: 0 });
  });

  it('colours: RGB from the profile, slot bytes set like the vendor', () => {
    const out = applyProfileColors(data().keyColors);
    expect(Array.from(out.subarray(34 * 4, 34 * 4 + 4))).toEqual([34, 255, 0, 0]);
    expect(Array.from(out.subarray(13 * 4, 13 * 4 + 4))).toEqual([13, 0, 0, 0]);
  });
});

describe('profile storage (per keyboard)', () => {
  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };

  it('stores, lists sorted, overwrites by name, deletes, and separates PIDs', async () => {
    const s = mem();
    storeProfile(s, PID, await makeProfile('Typing', PID, data()));
    storeProfile(s, PID, await makeProfile('Gaming', PID, data()));
    storeProfile(s, PID, await makeProfile('Gaming', PID, data())); // overwrite
    expect(listProfiles(s, PID).map((p) => p.name)).toEqual(['Gaming', 'Typing']);
    expect(listProfiles(s, 0x8030)).toEqual([]);
    deleteProfile(s, PID, 'Gaming');
    expect(listProfiles(s, PID).map((p) => p.name)).toEqual(['Typing']);
  });
});
