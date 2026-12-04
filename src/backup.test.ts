import { describe, expect, it } from 'vitest';
import { backupFileName, makeBackup, parseBackup, sha256Hex } from './backup';
import { hex2, setKeyRT } from './protocol';

const meta = { vendorId: 0x0c45, productId: 0x8051, productName: 'Ato87', firmware: '1.02' };

/** A table shaped like the real board's: jade switches at 2.00 mm, WASD at 0.50 mm + RT 0.10. */
function realisticRT(): Uint8Array {
  const t = new Uint8Array(1024);
  for (const i of [0, 1, 16, 32, 33, 102]) setKeyRT(t, i, { switchType: 2, flags: 0, actuation: 200, press: 0, release: 0 });
  for (const i of [34, 49, 50, 51]) setKeyRT(t, i, { switchType: 2, flags: 0, actuation: 50, press: 10, release: 10 });
  return t;
}

function allTables() {
  const keymap = new Uint8Array(512);
  keymap.set([2, 1, 0, 0], 48 * 4); // Caps -> LCtrl
  const lighting = new Uint8Array(16);
  lighting.set([0x0b, 0xff, 0xff, 0xff, 0, 0, 0, 0, 1, 5, 3, 1]); // the real board's read
  return { rt: realisticRT(), keymap, fn: new Uint8Array(512), lighting, colors: new Uint8Array(512) };
}

describe('backup files v2 (all tables)', () => {
  it('round-trips every table exactly', async () => {
    const t = allTables();
    const file = await makeBackup(t, meta, new Date('2026-11-27T12:00:00Z'));
    expect(file.version).toBe(2);
    const { tables, meta: m } = await parseBackup(JSON.stringify(file));
    expect(tables).toEqual(t);
    expect(m).toMatchObject({ ...meta, version: 2 });
    // File name uses LOCAL time; the file itself keeps UTC.
    const local = new Date('2026-11-27T12:00:00Z');
    const p2 = (n: number) => String(n).padStart(2, '0');
    const stamp = `${local.getFullYear()}${p2(local.getMonth() + 1)}${p2(local.getDate())}-${p2(local.getHours())}${p2(local.getMinutes())}00`;
    expect(backupFileName(file)).toBe(`ato87-backup-8051-${stamp}.json`);
    expect(file.createdAt).toBe('2026-11-27T12:00:00.000Z');
  });

  it('works with only the RT table (keymap/lighting not read)', async () => {
    const file = await makeBackup({ rt: realisticRT() }, meta);
    const { tables } = await parseBackup(JSON.stringify(file));
    expect(Object.keys(tables)).toEqual(['rt']);
  });

  it('refuses a file where any table was changed (one checksum covers all)', async () => {
    const file = await makeBackup(allTables(), meta);
    const km = file.tables.keymap!.split(' ');
    km[48 * 4 + 1] = '02'; // Caps -> LShift
    await expect(parseBackup(JSON.stringify({ ...file, tables: { ...file.tables, keymap: km.join(' ') } }))).rejects.toThrow(/Checksum/);
  });

  it('refuses a file where a table was removed', async () => {
    const file = await makeBackup(allTables(), meta);
    const { fn: _drop, ...rest } = file.tables;
    await expect(parseBackup(JSON.stringify({ ...file, tables: rest }))).rejects.toThrow(/Checksum/);
  });

  it.each([
    ['not JSON', 'hello', /JSON/],
    ['another format', JSON.stringify({ format: 'something-else' }), /Not an ATO87/],
    ['wrong version', JSON.stringify({ format: 'ato87-rt-backup', version: 9 }), /version/],
  ])('refuses %s', async (_n, text, re) => {
    await expect(parseBackup(text)).rejects.toThrow(re);
  });

  it('refuses wrong table sizes, both when saving and loading', async () => {
    await expect(makeBackup({ rt: new Uint8Array(10) }, meta)).rejects.toThrow(/1024/);
    await expect(makeBackup({ rt: realisticRT(), keymap: new Uint8Array(4) }, meta)).rejects.toThrow(/512/);
    const file = await makeBackup(allTables(), meta);
    await expect(parseBackup(JSON.stringify({ ...file, tables: { ...file.tables, lighting: '00 01' } }))).rejects.toThrow(/16 hex/);
  });
});

describe('backup files v1 (Phase 2, RT only) still load', () => {
  async function v1File(rt: Uint8Array) {
    return {
      format: 'ato87-rt-backup',
      version: 1,
      createdAt: '2026-11-27T12:56:36.334Z',
      ...meta,
      rtTable: Array.from(rt, hex2).join(' '),
      sha256: await sha256Hex(rt),
    };
  }

  it('loads the RT table', async () => {
    const rt = realisticRT();
    const { tables, meta: m } = await parseBackup(JSON.stringify(await v1File(rt)));
    expect(tables).toEqual({ rt });
    expect(m.version).toBe(1);
  });

  it('still checks the v1 checksum', async () => {
    const f = await v1File(realisticRT());
    await expect(parseBackup(JSON.stringify({ ...f, rtTable: f.rtTable.replace(/^\S\S/, '03') }))).rejects.toThrow(/Checksum/);
  });
});

import { boardFingerprint, findKnownBackup, listKnownBackups, rememberBackup } from './backup';

describe('known backups (auto-unlock)', () => {
  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };

  it('the board fingerprint equals the sha256 of a backup of the same tables (date/meta do not matter)', async () => {
    const t = allTables();
    const file = await makeBackup(t, meta, new Date('2026-11-01T00:00:00Z'));
    expect(await boardFingerprint(t)).toBe(file.sha256);
  });

  it('any change to the board changes the fingerprint', async () => {
    const t = allTables();
    const before = await boardFingerprint(t);
    t.rt[49 * 8 + 2] = 0x33; // one actuation byte
    expect(await boardFingerprint(t)).not.toBe(before);
    expect(await boardFingerprint({ rt: t.rt })).not.toBe(await boardFingerprint(t)); // missing tables differ too
  });

  it('remembers, de-duplicates, finds, and keeps keyboards apart', () => {
    const s = mem();
    rememberBackup(s, 0x8051, { sha256: 'aa', filename: 'one.json', createdAt: '2026-11-27' });
    rememberBackup(s, 0x8051, { sha256: 'bb', filename: 'two.json', createdAt: '2026-11-28' });
    rememberBackup(s, 0x8051, { sha256: 'aa', filename: 'one-again.json', createdAt: '2026-11-29' });
    expect(listKnownBackups(s, 0x8051).map((b) => b.filename)).toEqual(['one-again.json', 'two.json']);
    expect(findKnownBackup(s, 0x8051, 'bb')?.filename).toBe('two.json');
    expect(findKnownBackup(s, 0x8051, 'cc')).toBeNull();
    expect(findKnownBackup(s, 0x8030, 'aa')).toBeNull();
  });
});
