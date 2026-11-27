/** Transport tests against the simulated board (no hardware, no WebHID needed). */
import { describe, expect, it } from 'vitest';
import { FakeBoard, type FakeBoardOptions } from './fake-board';
import { HeKeyboard, type LogEntry } from './hid';
import { Cmd, decodeRT, setKeyRT } from './protocol';

async function setup(opts: FakeBoardOptions = {}) {
  const board = new FakeBoard(opts);
  const log: LogEntry[] = [];
  const kb = new HeKeyboard((e) => log.push(e), { replyTimeoutMs: 200, quietMs: 10, maxRetries: 2, useLock: false });
  await kb.open(board as unknown as HIDDevice);
  return { board, kb, log };
}

/** Fill the board's RT table with a recognisable pattern (byte i = i & 0xff). */
function patternRT(board: FakeBoard): Uint8Array {
  const t = board.tables.get(Cmd.ReadRT)!;
  t.forEach((_, i) => (t[i] = i & 0xff));
  return t;
}

describe('HeKeyboard transport (simulated board)', () => {
  it('reads the RT table into the right offsets, chunk by chunk', async () => {
    const { board, kb } = await setup();
    const expected = patternRT(board).slice();
    const got = await kb.readTable(Cmd.ReadRT);
    expect(got).toEqual(expected);
    expect(board.sent).toHaveLength(19);
    expect(board.sent.map((p) => p[3] | (p[4] << 8))).toEqual(Array.from({ length: 19 }, (_, i) => i * 56));
  });

  it('dry-run: a write sends nothing to the board, only logs', async () => {
    const { board, kb, log } = await setup();
    kb.dryRun = true;
    await kb.writeRT(new Uint8Array(1024));
    expect(board.sent).toHaveLength(0);
    expect(log.filter((e) => e.kind === 'dry')).toHaveLength(20); // 19 chunks + end marker
  });

  it('real write needs the identity read first (gate)', async () => {
    const { board, kb } = await setup();
    kb.dryRun = false;
    await expect(kb.writeRT(new Uint8Array(1024))).rejects.toThrow(/probe-only/);
    expect(board.sent).toHaveLength(0);
  });

  it('unknown product name is probe-only: writes refused even after the identity read', async () => {
    const { board, kb } = await setup({ productName: 'Some Other Board' });
    expect(kb.knownBoard).toBe(false);
    await kb.readTable(Cmd.ReadDeviceInfo);
    kb.dryRun = false;
    await expect(kb.writeRT(new Uint8Array(1024))).rejects.toThrow(/probe-only/);
    expect(board.sent.every((p) => p[1] === Cmd.ReadDeviceInfo)).toBe(true);
  });

  it('known board: read-modify-write lands on the board, then the end marker', async () => {
    const { board, kb } = await setup();
    await kb.readTable(Cmd.ReadDeviceInfo);
    const rt = await kb.readTable(Cmd.ReadRT);
    setKeyRT(rt, 49, { switchType: 0, flags: 0, actuation: 120, press: 30, release: 30 });
    kb.dryRun = false;
    const before = board.sent.length;
    await kb.writeRT(rt);
    const writes = board.sent.slice(before);
    expect(writes).toHaveLength(20);
    expect(writes.slice(0, 19).every((p) => p[1] === Cmd.WriteRT)).toBe(true);
    expect(writes[19][1]).toBe(Cmd.EndOfBatch);
    expect(decodeRT(board.tables.get(Cmd.ReadRT)!, 49)).toEqual({ switchType: 0, flags: 0, actuation: 120, press: 30, release: 30 });
  });

  it('real write ACK captured 2026-11-27 is accepted (whole packet echoed, 0x55)', async () => {
    const { board, kb } = await setup();
    await kb.readTable(Cmd.ReadDeviceInfo);
    const rt = await kb.readTable(Cmd.ReadRT);
    kb.dryRun = false;
    const before = board.sent.length;
    await kb.writeRT(rt);
    // Every write the fake received was acknowledged with its own bytes behind 0x55, as on hardware.
    expect(board.sent.slice(before)).toHaveLength(20);
    expect(kb.stats.timeouts).toBe(0);
  });

  it('ignores a stale reply with the wrong echoed offset', async () => {
    // Packet 1 (second RT chunk) is preceded by a reply claiming offset 112.
    const { board, kb, log } = await setup({ staleBefore: [1] });
    const expected = patternRT(board).slice();
    expect(await kb.readTable(Cmd.ReadRT)).toEqual(expected);
    expect(log.some((e) => /ignored reply: echoed offset 112, expected 56/.test(e.text))).toBe(true);
  });

  it('retries after a timeout and counts it', async () => {
    const { board, kb } = await setup({ dropReplyTo: [0] });
    const expected = patternRT(board).slice();
    expect(await kb.readTable(Cmd.ReadRT)).toEqual(expected);
    expect(board.sent).toHaveLength(20); // first chunk sent twice
    expect(board.sent[0]).toEqual(board.sent[1]);
    expect(kb.stats.timeouts).toBe(1);
    expect(kb.stats.requests).toBe(19);
  });

  it('gives up after the retries are exhausted', async () => {
    const { kb } = await setup({ dropReplyTo: [0, 1, 2] });
    await expect(kb.readTable(Cmd.ReadDeviceInfo)).rejects.toThrow(/timeout/);
    expect(kb.stats.timeouts).toBe(3);
  });

  it('ignores a reply with the wrong magic (0xAA) and times out', async () => {
    const { kb, log } = await setup({ replyMagic: 0xaa });
    await expect(kb.readTable(Cmd.ReadDeviceInfo)).rejects.toThrow(/timeout/);
    expect(log.some((e) => /magic 0xaa, expected 0x55/.test(e.text))).toBe(true);
  });

  it('disconnect clears the identity gate', async () => {
    const { kb } = await setup();
    await kb.readTable(Cmd.ReadDeviceInfo);
    expect(kb.writesAllowed).toBe(true);
    await kb.disconnect();
    expect(kb.writesAllowed).toBe(false);
  });
});

describe('keymap writes (simulated board)', () => {
  it('writes the base layer in 10 chunks + end marker and the board stores it', async () => {
    const { board, kb } = await setup();
    await kb.readTable(Cmd.ReadDeviceInfo);
    const table = await kb.readTable(Cmd.ReadKeymap);
    table.set([2, 1, 0, 0], 48 * 4); // Caps -> LCtrl
    kb.dryRun = false;
    const before = board.sent.length;
    await kb.writeKeymap('base', table);
    const sent = board.sent.slice(before);
    expect(sent).toHaveLength(11);
    expect(sent.slice(0, 10).every((p) => p[1] === 0x22)).toBe(true);
    expect(sent[10][1]).toBe(Cmd.EndOfBatch);
    expect(Array.from(board.tables.get(Cmd.ReadKeymap)!.subarray(48 * 4, 48 * 4 + 4))).toEqual([2, 1, 0, 0]);
    expect(board.tables.get(Cmd.ReadFnKeymap)!.every((b) => b === 0)).toBe(true); // the other layer untouched
  });

  it('Fn-layer writes (0x26) are refused before anything is sent, even in dry-run', async () => {
    const { board, kb } = await setup();
    await kb.readTable(Cmd.ReadDeviceInfo);
    const sentBefore = board.sent.length;
    for (const dry of [true, false]) {
      kb.dryRun = dry;
      await expect(kb.writeKeymap('fn', new Uint8Array(512))).rejects.toThrow(/allow-list/);
    }
    expect(board.sent).toHaveLength(sentBefore);
  });
});

describe('lighting writes (simulated board)', () => {
  it('writes the 16-byte table as one chunk + end marker', async () => {
    const { board, kb } = await setup();
    await kb.readTable(Cmd.ReadDeviceInfo);
    kb.dryRun = false;
    const t = new Uint8Array([0x01, 255, 0, 0, 0xff, 0, 0, 0, 0, 5, 3, 1, 0, 0, 0xaa, 0x55]); // static red
    const before = board.sent.length;
    await kb.writeLighting(t);
    const sent = board.sent.slice(before);
    expect(sent.map((p) => p[1])).toEqual([0x23, Cmd.EndOfBatch]);
    expect(Array.from(sent[0].subarray(0, 8))).toEqual([0xaa, 0x23, 0x38, 0, 0, 0, 0, 0]);
    expect(Array.from(board.tables.get(Cmd.ReadLighting)!.subarray(0, 4))).toEqual([0x01, 255, 0, 0]);
  });
});
