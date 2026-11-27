/**
 * Hardware test runner for the terminal (Node + node-hid).
 *
 * It reuses the web driver's own code: the HeKeyboard transport, assertAllowed, the validators and
 * the v2 backup format. A small adapter makes a node-hid device look like a WebHID HIDDevice.
 *
 * Stages (one per run):
 *   backup  read every table, save backups/hw-backup.json
 *   noop    write the base keymap back unchanged, verify by read-back
 *   base-mute    base layer: ScrLk → Mute, verify by read-back
 *   base-revert  restore the base layer from backups/hw-backup.json, verify
 *   light-noop / light-red / light-revert   lighting: unchanged, static red, restore from backup
 (Fn-layer stages were removed: the firmware ignores that table and 0x26 is no longer allowed.)
 *
 * Every write stage requires the backup file, and that the board's Fn/base tables still match it
 * (except for the one change the stage itself makes), the same gate as the web UI.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import HID from 'node-hid';
import { makeBackup, parseBackup } from '../src/backup';
import { HeKeyboard, type LogEntry } from '../src/hid';
import { actionLabel, decodeKeyEntry, setKeyEntry, validateKeymapWrite } from '../src/keymap';
import { KEYS } from '../src/layout';
import {
  decodeLighting,
  effectName,
  encodeKeyColors,
  encodeLighting,
  sameKeyColors,
  sameLighting,
  sameReportedLighting,
  setKeyColor,
  validateKeyColorWrite,
  validateLighting,
  type LightingState,
} from '../src/lighting';
import { Cmd, USAGE_PAGE, VENDOR_ID, decodeDeviceInfo, toHex } from '../src/protocol';

const SCRLK = 100; // key index of Scroll Lock (PROTOCOL.md §11)
const MUTE = 0xe2; // consumer usage
const BACKUP = 'backups/hw-backup.json';
const VALID = new Set(KEYS.map((k) => k.idx));
/** The user's real colour setting, confirmed by eye 2026-11-27 (the board never reports it [HW]). */
const USER_COLOR = { r: 255, g: 255, b: 255, rainbow: 0 };

/** Minimal WebHID-shaped wrapper around a node-hid device. */
class NodeHidDevice extends EventTarget {
  opened = false;
  readonly vendorId: number;
  readonly productId: number;
  readonly productName: string;
  readonly collections: { usagePage: number; usage: number }[];
  private dev: HID.HID | null = null;

  constructor(private info: HID.Device) {
    super();
    this.vendorId = info.vendorId;
    this.productId = info.productId;
    this.productName = info.product ?? '';
    this.collections = [{ usagePage: info.usagePage ?? 0, usage: info.usage ?? 0 }];
  }

  async open(): Promise<void> {
    this.dev = new HID.HID(this.info.path!);
    this.dev.on('data', (buf: Buffer) => {
      const bytes = new Uint8Array(buf);
      const ev = new Event('inputreport') as Event & { data: DataView; reportId: number };
      ev.data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      ev.reportId = 0;
      this.dispatchEvent(ev);
    });
    this.opened = true;
  }

  async close(): Promise<void> {
    this.dev?.close();
    this.dev = null;
    this.opened = false;
  }

  async sendReport(reportId: number, data: BufferSource): Promise<void> {
    if (!this.dev) throw new Error('not open');
    const bytes = new Uint8Array(data as ArrayBuffer);
    // node-hid wants the report ID as the first byte (0 = unnumbered).
    this.dev.write([reportId, ...bytes]);
  }
}

const logLines: string[] = [];
const log = (e: LogEntry) => {
  const line = `${new Date(e.time).toISOString()} ${e.kind.padEnd(5)} ${e.text}${e.bytes ? `\n  ${toHex(e.bytes)}` : ''}`;
  logLines.push(line);
  if (e.kind === 'error' || e.kind === 'info') console.log(`  [${e.kind}] ${e.text}`);
};

function fail(msg: string): never {
  throw new Error(msg);
}

async function connect(): Promise<HeKeyboard> {
  const info = HID.devices().find((d) => d.vendorId === VENDOR_ID && d.usagePage === USAGE_PAGE);
  if (!info) fail('ATO87 config interface (usage page 0xFF68) not found. Is the keyboard plugged in, and Edge/the official site closed?');
  const kb = new HeKeyboard(log, { useLock: false });
  await kb.open(new NodeHidDevice(info) as unknown as HIDDevice);
  const devInfo = decodeDeviceInfo(await kb.readTable(Cmd.ReadDeviceInfo));
  if (!kb.writesAllowed) fail('identity gate closed: not a confirmed ATO87');
  console.log(`  connected: ${info.product} PID 0x${info.productId.toString(16)}, firmware ${devInfo.firmware}`);
  return kb;
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

async function loadBackup() {
  let text: string;
  try {
    text = readFileSync(BACKUP, 'utf8');
  } catch {
    fail(`no backup at ${BACKUP}: run the "backup" stage first`);
  }
  const { tables } = await parseBackup(text);
  if (!tables.keymap || !tables.fn) fail('backup has no keymap tables');
  return tables;
}

async function main(stage: string) {
  console.log(`stage: ${stage}`);
  const kb = await connect();
  try {
    if (stage === 'backup') {
      const rt = await kb.readTable(Cmd.ReadRT);
      const keymap = await kb.readTable(Cmd.ReadKeymap);
      const fn = await kb.readTable(Cmd.ReadFnKeymap);
      const lighting = await kb.readTable(Cmd.ReadLighting);
      const colors = await kb.readTable(Cmd.ReadKeyColors);
      const file = await makeBackup(
        { rt, keymap, fn, lighting, colors },
        { vendorId: kb.device!.vendorId, productId: kb.device!.productId, productName: kb.device!.productName, firmware: '' },
      );
      mkdirSync('backups', { recursive: true });
      writeFileSync(BACKUP, JSON.stringify(file, null, 2));
      const count = (t: Uint8Array) => KEYS.filter((k) => decodeKeyEntry(t, k.idx).kind !== 'default').length;
      console.log(`  saved ${BACKUP} (sha256 ${file.sha256.slice(0, 16)}…)`);
      console.log(`  base-layer remaps: ${count(keymap)}, Fn-layer functions: ${count(fn)}`);
      return;
    }

    if (stage === 'light-read') {
      const raw = await kb.readTable(Cmd.ReadLighting);
      const l = decodeLighting(raw);
      console.log(`  raw: ${toHex(raw)}`);
      console.log(`  ${effectName(l.effect)}, rgb(${l.r},${l.g},${l.b}), rainbow ${l.rainbow}, brightness ${l.brightness}, speed ${l.speed}, direction ${l.direction}`);
      const colors = await kb.readTable(Cmd.ReadKeyColors);
      const nz = Array.from(colors).filter((b) => b !== 0).length;
      console.log(`  per-key colour table 0x14: ${nz} non-zero byte(s)${nz ? `, first record ${toHex(colors.subarray(0, 4))}` : ''}`);
      return;
    }

    const backup = await loadBackup();
    kb.dryRun = false;

    if (stage === 'noop') {
      const keymap = await kb.readTable(Cmd.ReadKeymap);
      if (!same(keymap, backup.keymap!)) fail('base keymap differs from the backup: run "backup" again first');
      const problems = validateKeymapWrite(keymap, keymap.slice(), 'base', VALID);
      if (problems.length) fail(problems.join('; '));
      await kb.writeKeymap('base', keymap.slice());
      const back = await kb.readTable(Cmd.ReadKeymap);
      console.log(same(back, keymap) ? '  ✔ no-op base keymap write accepted, read-back identical' : '  ✘ read-back differs!');
      return;
    }

    if (stage === 'base-mute' || stage === 'base-revert') {
      const keymap = await kb.readTable(Cmd.ReadKeymap);
      let target: Uint8Array;
      if (stage === 'base-mute') {
        if (!same(keymap, backup.keymap!)) fail('base keymap differs from the backup: run "backup" again first');
        target = keymap.slice();
        setKeyEntry(target, SCRLK, { kind: 'consumer', usage: MUTE });
      } else {
        target = backup.keymap!.slice();
      }
      const problems = validateKeymapWrite(keymap, target, 'base', VALID);
      if (problems.length) fail(problems.join('; '));
      const changed = KEYS.filter((k) => keymap.subarray(k.idx * 4, k.idx * 4 + 4).some((b, i) => b !== target[k.idx * 4 + i]));
      console.log(`  changing ${changed.length} base-layer key(s): ${changed.map((k) => `${k.label} ${actionLabel(decodeKeyEntry(keymap, k.idx))} → ${actionLabel(decodeKeyEntry(target, k.idx))}`).join(', ') || 'none'}`);
      if (changed.length) await kb.writeKeymap('base', target);
      const back = await kb.readTable(Cmd.ReadKeymap);
      const entry = toHex(back.subarray(SCRLK * 4, SCRLK * 4 + 4));
      console.log(same(back, target) ? `  ✔ written and verified by read-back. ScrLk entry now: ${entry}` : '  ✘ read-back differs!');
      return;
    }

    if (stage === 'light-noop' || stage === 'light-red' || stage === 'light-revert' || stage === 'light-white-wave') {
      // Colour/rainbow from the read are stale [HW]: replace them with the user's confirmed setting.
      const now = { ...decodeLighting(await kb.readTable(Cmd.ReadLighting)), ...USER_COLOR };
      const saved = { ...decodeLighting(backup.lighting ?? fail('backup has no lighting table')), ...USER_COLOR };
      const describe = (l: LightingState) =>
        `${effectName(l.effect)}, rgb(${l.r},${l.g},${l.b}), rainbow ${l.rainbow}, brightness ${l.brightness}, speed ${l.speed}, direction ${l.direction}`;
      let target: LightingState;
      // Never take colour/rainbow from the backup: they are stale reads [HW].
      if (stage === 'light-revert') target = { ...now, effect: saved.effect, brightness: saved.brightness, speed: saved.speed, direction: saved.direction };
      // The user's real setting (they can see it; the board never reports colour/rainbow correctly).
      else if (stage === 'light-white-wave') target = { ...now, effect: 0x0b, r: 255, g: 255, b: 255, rainbow: 0 };
      else {
        if (!sameLighting(now, saved)) fail('lighting differs from the backup: run "backup" again first');
        target = stage === 'light-noop' ? now : { ...now, effect: 0x01, r: 255, g: 0, b: 0, rainbow: 0 };
        // (light-red is a test colour; revert brings back USER_COLOR)
      }
      const problems = validateLighting(target);
      if (problems.length) fail(problems.join('; '));
      console.log(`  board now: ${describe(now)}`);
      console.log(`  writing:   ${describe(target)}`);
      const sent = encodeLighting(target);
      console.log(`  packet payload: ${toHex(sent)}`);
      await kb.writeLighting(sent);
      const back = await kb.readTable(Cmd.ReadLighting);
      console.log(`  read back raw:  ${toHex(back)}`);
      const ok = sameReportedLighting(decodeLighting(back), target);
      console.log(ok ? '  ✔ written; reported fields (effect, brightness, speed, direction) verified' : '  ✘ reported fields differ!');
      if (ok && !sameLighting(decodeLighting(back), target)) console.log('  (colour/rainbow are not reported back by this firmware: check the keyboard)');
      return;
    }

    if (stage === 'kc-noop' || stage === 'kc-wasd' || stage === 'kc-custom' || stage === 'kc-revert') {
      const colorsNow = await kb.readTable(Cmd.ReadKeyColors);
      const lightNow = { ...decodeLighting(await kb.readTable(Cmd.ReadLighting)), ...USER_COLOR };
      const savedColors = backup.colors ?? fail('backup has no per-key colour table');
      const savedLight = { ...decodeLighting(backup.lighting ?? fail('backup has no lighting table')), ...USER_COLOR };
      if (stage !== 'kc-revert' && stage !== 'kc-custom' && !sameKeyColors(colorsNow, savedColors)) fail('per-key colours differ from the backup: run "backup" again first');

      const writeColors = async (target: Uint8Array) => {
        const problems = validateKeyColorWrite(colorsNow, target, VALID);
        if (problems.length) fail(problems.join('; '));
        const lit = KEYS.filter((k) => target[k.idx * 4 + 1] || target[k.idx * 4 + 2] || target[k.idx * 4 + 3]);
        console.log(`  key colours: ${lit.length} lit key(s)${lit.length ? ` (${lit.map((k) => k.label).join(' ')})` : ''}`);
        await kb.writeKeyColors(encodeKeyColors(target));
        const back = await kb.readTable(Cmd.ReadKeyColors);
        const nz = Array.from(back).filter((b) => b !== 0).length;
        console.log(`  colours read back: ${sameKeyColors(back, target) ? 'RGB identical ✔' : 'RGB DIFFERS'}; ${nz} non-zero byte(s); W record ${toHex(back.subarray(34 * 4, 34 * 4 + 4))}`);
      };
      const writeLight = async (target: LightingState) => {
        const problems = validateLighting(target);
        if (problems.length) fail(problems.join('; '));
        console.log(`  effect: ${effectName(lightNow.effect)} → ${effectName(target.effect)}`);
        await kb.writeLighting(encodeLighting(target));
        const back = decodeLighting(await kb.readTable(Cmd.ReadLighting));
        console.log(`  effect read back: ${effectName(back.effect)} ${sameReportedLighting(back, target) ? '✔' : '✘'}`);
      };

      if (stage === 'kc-noop') {
        await writeColors(colorsNow.slice());
      } else if (stage === 'kc-custom') {
        await writeLight({ ...lightNow, effect: 0x80 });
      } else if (stage === 'kc-wasd') {
        const t = new Uint8Array(512);
        for (const idx of [34, 49, 50, 51]) setKeyColor(t, idx, { r: 255, g: 0, b: 0 });
        await writeColors(t);
        await writeLight({ ...lightNow, effect: 0x80 });
      } else {
        await writeLight({ ...lightNow, effect: savedLight.effect, brightness: savedLight.brightness, speed: savedLight.speed, direction: savedLight.direction, ...USER_COLOR });
        await writeColors(savedColors.slice());
      }
      return;
    }

    fail(`unknown stage "${stage}"`);
  } finally {
    await kb.disconnect();
    mkdirSync('logs', { recursive: true });
    const file = `logs/hw-${stage}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`;
    writeFileSync(file, logLines.join('\n') + '\n');
    console.log(`  log: ${file} (${logLines.filter((l) => l.includes(' tx ')).length} packets sent)`);
  }
}

main(process.argv[2] ?? '').catch((e) => {
  console.error(`  ✘ ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
