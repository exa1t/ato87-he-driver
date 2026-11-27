/**
 * Pure protocol layer for the VTER ATO87 HE (Sonix-based HE keyboard).
 * Reimplemented from PROTOCOL.md. This file has no DOM or WebHID code,
 * so the unit tests can exercise all of it.
 *
 * Wire format (PROTOCOL.md §3):
 *   [0]=0xAA  [1]=CMD  [2]=LEN  [3..4]=OFFSET (u16 LE)  [5..7]=0  [8..63]=payload
 */

export const REPORT_LEN = 64;
export const HEADER_LEN = 8;
export const CHUNK_LEN = REPORT_LEN - HEADER_LEN; // 56
export const MAGIC = 0xaa;
/** Replies from the board start with 0x55, not 0xAA (seen on real hardware 2026-11-27; the vendor code never checks it). */
export const REPLY_MAGIC = 0x55;

export const Cmd = {
  EndOfBatch: 0x00,
  Reset: 0x0f, // simple command; param 0xFF = factory reset (param 0x05 = clear calibration, BLOCKED)
  ReadDeviceInfo: 0x10,
  ReadSettings: 0x11,
  ReadKeymap: 0x12,
  ReadLighting: 0x13,
  ReadKeyColors: 0x14,
  ReadFnKeymap: 0x16,
  ReadRT: 0x17,
  WriteSettings: 0x21,
  WriteKeymap: 0x22,
  WriteLighting: 0x23,
  WriteKeyColors: 0x24,
  WriteFnKeymap: 0x26,
  WriteRT: 0x27,
} as const;

export const TABLE_SIZE: Record<number, number> = {
  [Cmd.ReadDeviceInfo]: 24,
  [Cmd.ReadSettings]: 32,
  [Cmd.ReadKeymap]: 512,
  [Cmd.ReadLighting]: 16,
  [Cmd.ReadKeyColors]: 512,
  [Cmd.ReadFnKeymap]: 512,
  [Cmd.ReadRT]: 1024,
};

/** Size of the data each table write command carries. */
export const WRITE_SIZE: Record<number, number> = {
  [Cmd.WriteSettings]: 16,
  [Cmd.WriteKeymap]: 512,
  [Cmd.WriteLighting]: 16,
  [Cmd.WriteKeyColors]: 504, // 126 slots × 4; the read is padded to 512
  [Cmd.WriteFnKeymap]: 512,
  [Cmd.WriteRT]: 1024,
};

/** Commands this driver is allowed to put on the wire. Everything else is refused (PROTOCOL.md §12). */
export const READ_COMMANDS: ReadonlySet<number> = new Set([
  Cmd.ReadDeviceInfo,
  Cmd.ReadSettings,
  Cmd.ReadKeymap,
  Cmd.ReadLighting,
  Cmd.ReadKeyColors,
  Cmd.ReadFnKeymap,
  Cmd.ReadRT,
]);
export const WRITE_COMMANDS: ReadonlySet<number> = new Set([
  Cmd.WriteSettings,
  Cmd.WriteKeymap,
  Cmd.WriteLighting,
  Cmd.WriteKeyColors,
  // Cmd.WriteFnKeymap (0x26) is deliberately NOT allowed: the ATO87 firmware stores the Fn-layer
  // table but ignores it [HW 2026-11-27], so writing it has no effect.
  Cmd.WriteRT,
  Cmd.EndOfBatch,
  Cmd.Reset,
]);

export const FACTORY_RESET_PARAM = 0xff;

/**
 * Throws unless `pkt` is a packet this driver may send. Checked right before every sendReport.
 * Checks the command byte against the allow-list, then every argument byte against what that
 * command is known to accept (PROTOCOL.md §12).
 */
export function assertAllowed(pkt: Uint8Array): void {
  if (pkt.length !== REPORT_LEN) throw new Error(`packet must be ${REPORT_LEN} bytes, got ${pkt.length}`);
  if (pkt[0] !== MAGIC) throw new Error('packet missing 0xAA magic');
  const cmd = pkt[1];
  if (!READ_COMMANDS.has(cmd) && !WRITE_COMMANDS.has(cmd)) {
    throw new Error(`command 0x${hex2(cmd)} is not on the allow-list`);
  }

  if (cmd === Cmd.Reset) {
    // 0x0F is only allowed as a factory reset, never as 0x0F 0x05 (clear calibration).
    if (pkt[2] !== FACTORY_RESET_PARAM) {
      throw new Error(`0x0F with param 0x${hex2(pkt[2])} is blocked (only 0x0F 0xFF factory reset is allowed)`);
    }
    assertZero(pkt, 3, REPORT_LEN, '0x0F');
    return;
  }

  const len = pkt[2];
  const offset = pkt[3] | (pkt[4] << 8);
  const name = `0x${hex2(cmd)}`;
  assertZero(pkt, 5, HEADER_LEN, name);

  if (cmd === Cmd.EndOfBatch) {
    if (len !== CHUNK_LEN || offset !== 0) throw new Error('0x00 end marker must be LEN 0x38 at offset 0');
    assertZero(pkt, HEADER_LEN, REPORT_LEN, name);
    return;
  }

  const size = READ_COMMANDS.has(cmd) ? TABLE_SIZE[cmd] : WRITE_SIZE[cmd];
  if (len < 1 || len > CHUNK_LEN) throw new Error(`${name} LEN ${len} outside 1–56`);
  if (offset % CHUNK_LEN !== 0) throw new Error(`${name} offset ${offset} is not a multiple of 56`);

  // Data actually carried by this chunk. A single-chunk table always says LEN 56 (the firmware quirk).
  let carried: number;
  if (size <= CHUNK_LEN) {
    if (offset !== 0 || len !== CHUNK_LEN) throw new Error(`${name} is a single-chunk table: LEN 0x38 at offset 0 only`);
    carried = size;
  } else {
    if (offset + len > size) throw new Error(`${name} offset ${offset} + LEN ${len} beyond table size ${size}`);
    const isLast = offset + CHUNK_LEN >= size;
    if (!isLast && len !== CHUNK_LEN) throw new Error(`${name} LEN ${len} on a non-final chunk`);
    if (isLast && offset + len !== size) throw new Error(`${name} final chunk must end at ${size}`);
    carried = len;
  }

  // Read requests carry no data; writes carry nothing past their real length.
  const dataEnd = READ_COMMANDS.has(cmd) ? HEADER_LEN : HEADER_LEN + carried;
  assertZero(pkt, dataEnd, REPORT_LEN, name);
}

function assertZero(pkt: Uint8Array, from: number, to: number, name: string): void {
  for (let i = from; i < to; i++) {
    if (pkt[i] !== 0) throw new Error(`${name}: byte ${i} must be 0, got 0x${hex2(pkt[i])}`);
  }
}

export function isWriteCommand(cmd: number): boolean {
  return WRITE_COMMANDS.has(cmd);
}

// ---------------------------------------------------------------- packets

export function buildPacket(cmd: number, len: number, offset: number, payload: ArrayLike<number> = []): Uint8Array {
  if (payload.length > CHUNK_LEN) throw new Error('payload larger than 56 bytes');
  if (offset < 0 || offset > 0xffff) throw new Error('offset out of range');
  const p = new Uint8Array(REPORT_LEN);
  p[0] = MAGIC;
  p[1] = cmd & 0xff;
  p[2] = len & 0xff;
  p[3] = offset & 0xff;
  p[4] = (offset >> 8) & 0xff;
  p.set(payload, HEADER_LEN);
  return p;
}

/** "Simple" command layout: AA CMD p0 p1 p2 p3 00 … (params start at byte 2, no offset). */
export function buildSimpleCommand(cmd: number, params: ArrayLike<number>): Uint8Array {
  const p = new Uint8Array(REPORT_LEN);
  p[0] = MAGIC;
  p[1] = cmd & 0xff;
  p.set(params, 2);
  return p;
}

export function buildFactoryReset(): Uint8Array {
  return buildSimpleCommand(Cmd.Reset, [FACTORY_RESET_PARAM, 0, 0, 0]);
}

export function buildEndOfBatch(): Uint8Array {
  return buildPacket(Cmd.EndOfBatch, CHUNK_LEN, 0, [0, 0, 0, 0]);
}

/**
 * Split a table into 56-byte chunk packets, reproducing the firmware's expected LEN quirk:
 * every chunk says LEN=56 except the last one of a multi-chunk transfer, which carries the
 * remainder. A single-chunk transfer always says 56 (PROTOCOL.md §3.1).
 */
export function chunkTable(cmd: number, data: ArrayLike<number>): Uint8Array[] {
  const total = data.length;
  const chunks = Math.max(1, Math.ceil(total / CHUNK_LEN));
  const rem = total % CHUNK_LEN;
  const out: Uint8Array[] = [];
  for (let i = 0; i < chunks; i++) {
    const off = i * CHUNK_LEN;
    const slice = Array.prototype.slice.call(data, off, off + CHUNK_LEN) as number[];
    const isLastOfMany = i === chunks - 1 && i !== 0 && rem !== 0;
    out.push(buildPacket(cmd, isLastOfMany ? rem : CHUNK_LEN, off, slice));
  }
  return out;
}

/** Read requests are the same chunking with an all-zero payload (the board ignores it). */
export function buildReadRequests(cmd: number): Uint8Array[] {
  const size = TABLE_SIZE[cmd];
  if (size === undefined || !READ_COMMANDS.has(cmd)) throw new Error(`0x${hex2(cmd)} is not a known read command`);
  return chunkTable(cmd, new Uint8Array(size));
}

export interface Reply {
  cmd: number;
  len: number;
  offset: number;
  payload: Uint8Array;
}

export function parseReply(bytes: Uint8Array): Reply | null {
  if (bytes.length < HEADER_LEN || bytes[0] !== REPLY_MAGIC) return null;
  const len = Math.min(bytes[2], bytes.length - HEADER_LEN);
  return {
    cmd: bytes[1],
    len,
    offset: bytes[3] | (bytes[4] << 8),
    payload: bytes.subarray(HEADER_LEN, HEADER_LEN + len),
  };
}

/** Copy a read reply into the table it belongs to (bounds-checked). */
export function applyReply(table: Uint8Array, reply: Reply): void {
  const n = Math.max(0, Math.min(reply.len, table.length - reply.offset));
  table.set(reply.payload.subarray(0, n), reply.offset);
}

// ---------------------------------------------------------------- RT table (§6)

export const RT_RECORD_LEN = 8;
export const RT_SLOTS = 126;

export const RtFlag = {
  FullTravel: 0x01,
  Bottom: 0x02, // meaning unknown, preserved as-is
  RageMode: 0x04,
} as const;

/** All distances are integers in 0.01 mm (120 = 1.20 mm). */
export interface KeyRT {
  switchType: number;
  flags: number;
  actuation: number;
  press: number;
  release: number;
}

export function decodeRT(table: Uint8Array, keyIndex: number): KeyRT {
  const o = keyIndex * RT_RECORD_LEN;
  if (o < 0 || o + RT_RECORD_LEN > table.length) throw new RangeError(`key index ${keyIndex} out of range`);
  return {
    switchType: table[o],
    flags: table[o + 1],
    actuation: table[o + 2] | (table[o + 3] << 8),
    press: table[o + 4] | (table[o + 5] << 8),
    release: table[o + 6] | (table[o + 7] << 8),
  };
}

export function encodeRT(rec: KeyRT): Uint8Array {
  const b = new Uint8Array(RT_RECORD_LEN);
  b[0] = rec.switchType & 0xff;
  b[1] = rec.flags & 0xff;
  writeU16(b, 2, rec.actuation);
  writeU16(b, 4, rec.press);
  writeU16(b, 6, rec.release);
  return b;
}

export function setKeyRT(table: Uint8Array, keyIndex: number, rec: KeyRT): void {
  const o = keyIndex * RT_RECORD_LEN;
  if (o < 0 || o + RT_RECORD_LEN > table.length) throw new RangeError(`key index ${keyIndex} out of range`);
  table.set(encodeRT(rec), o);
}

export const rtEnabled = (r: KeyRT): boolean => r.press > 0 || r.release > 0;

/** Flag bits this driver is allowed to change. Every other bit must keep the value read from the board. */
export const EDITABLE_FLAGS = RtFlag.FullTravel;

/**
 * Compare a proposed RT table with the last one read from the board. Returns one message per
 * problem (an empty list means OK). Rules:
 * - byte 0 (switch type) and non-editable flag bits never change;
 * - the unused tail after slot 125 never changes;
 * - changed records must be in the model's range: actuation 0.10 mm–trip, and press/release
 *   either both 0 (RT off) or each within min–max sensitivity.
 */
export function validateRTWrite(before: Uint8Array, after: Uint8Array, limits: ModelLimits): string[] {
  const errors: string[] = [];
  if (before.length !== after.length) return [`table length ${after.length} differs from read (${before.length})`];
  for (let i = 0; i < RT_SLOTS; i++) {
    const b = decodeRT(before, i);
    const a = decodeRT(after, i);
    if (a.switchType !== b.switchType) errors.push(`key ${i}: switch-type byte would change (${b.switchType} → ${a.switchType})`);
    if ((a.flags & ~EDITABLE_FLAGS) !== (b.flags & ~EDITABLE_FLAGS)) {
      errors.push(`key ${i}: protected flag bits would change (0x${hex2(b.flags)} → 0x${hex2(a.flags)})`);
    }
    const changed = a.actuation !== b.actuation || a.press !== b.press || a.release !== b.release;
    if (!changed) continue;
    if (a.actuation < 10 || a.actuation > limits.trip) {
      errors.push(`key ${i}: actuation ${rawToMm(a.actuation)} mm outside 0.10–${rawToMm(limits.trip)} mm`);
    }
    const off = a.press === 0 && a.release === 0;
    const inRange = (v: number) => v >= limits.minSensitivity && v <= limits.maxSensitivity;
    if (!off && !(inRange(a.press) && inRange(a.release))) {
      errors.push(
        `key ${i}: RT ${rawToMm(a.press)}/${rawToMm(a.release)} mm outside ` +
          `${rawToMm(limits.minSensitivity)}–${rawToMm(limits.maxSensitivity)} mm (or both 0 for off)`,
      );
    }
  }
  for (let i = RT_SLOTS * RT_RECORD_LEN; i < before.length; i++) {
    if (before[i] !== after[i]) {
      errors.push(`unused byte ${i} would change`);
      break;
    }
  }
  return errors;
}

// ---------------------------------------------------------------- settings table (§7)

export const PollingRate: Record<number, string> = { 3: '1000 Hz', 5: '4000 Hz', 6: '8000 Hz' };

export interface KeyboardSettings {
  sleepTimer: number;
  pollingRate: number;
  topDeadZone: number;
  bottomDeadZone: number;
  stability: number;
  autoCalibration: number;
  singleKeyWakeup: number;
}

export function decodeSettings(t: Uint8Array): KeyboardSettings {
  return {
    sleepTimer: t[3],
    pollingRate: t[5],
    topDeadZone: t[8],
    bottomDeadZone: t[9],
    stability: t[11],
    autoCalibration: t[14],
    singleKeyWakeup: t[15],
  };
}

/** The vendor write is a fresh 16-byte block. Unlisted bytes are 0, so always read-modify-write. */
export function encodeSettings(s: KeyboardSettings): Uint8Array {
  const b = new Uint8Array(16);
  b[3] = s.sleepTimer;
  b[5] = s.pollingRate;
  b[8] = s.topDeadZone;
  b[9] = s.bottomDeadZone;
  b[11] = s.stability;
  b[14] = s.autoCalibration;
  b[15] = s.singleKeyWakeup;
  return b;
}

// ---------------------------------------------------------------- device info (§5.1)

export interface DeviceInfo {
  firmware: string;
  macroMax: number;
  switchModel: number;
}

export function decodeDeviceInfo(t: Uint8Array): DeviceInfo {
  const lo = (t[8] & 0x0f) + 10 * (t[8] >> 4);
  return {
    firmware: ((lo + 100 * t[9]) / 100).toFixed(2),
    macroMax: t[2] | ((t[3] & 0x7f) << 8),
    switchModel: t[20] | (t[21] << 8),
  };
}

// ---------------------------------------------------------------- model limits (§1)

export interface ModelLimits {
  name: string;
  /** max actuation / travel in 0.01 mm */
  trip: number;
  defaultActuation: number;
  minSensitivity: number;
  maxSensitivity: number;
  defaultSensitivity: number;
  hasSwitchSelector: boolean;
}

/**
 * Board-identity gate (PROTOCOL.md §1): real writes only go to a device whose PID we have limits
 * for AND whose product name is the ATO87. Anything else is opened probe-only (reads, dry-run).
 */
export function isKnownBoard(productName: string | undefined, productId: number): boolean {
  return MODELS[productId] !== undefined && /\bato\s*87\b/i.test(productName ?? '');
}

export const VENDOR_ID = 0x0c45;
export const USAGE_PAGE = 0xff68;
export const USAGE = 0x61;

export const MODELS: Record<number, ModelLimits> = {
  0x8030: {
    name: 'ATO87 (0x8030)',
    trip: 340,
    defaultActuation: 120,
    minSensitivity: 8,
    maxSensitivity: 240,
    defaultSensitivity: 16,
    hasSwitchSelector: false,
  },
  0x8051: {
    name: 'ATO87 axial (0x8051)',
    trip: 330,
    defaultActuation: 120,
    minSensitivity: 2,
    maxSensitivity: 240,
    defaultSensitivity: 10,
    hasSwitchSelector: true,
  },
};

// ---------------------------------------------------------------- helpers

function writeU16(b: Uint8Array, at: number, v: number): void {
  if (!Number.isInteger(v) || v < 0 || v > 0xffff) throw new RangeError(`u16 out of range: ${v}`);
  b[at] = v & 0xff;
  b[at + 1] = v >> 8;
}

export const hex2 = (n: number): string => n.toString(16).padStart(2, '0').toUpperCase();

export function toHex(bytes: ArrayLike<number>, trimTrailingZeros = false): string {
  let end = bytes.length;
  if (trimTrailingZeros) {
    while (end > HEADER_LEN && bytes[end - 1] === 0) end--;
  }
  const parts: string[] = [];
  for (let i = 0; i < end; i++) parts.push(hex2(bytes[i]));
  let s = parts.join(' ');
  if (end < bytes.length) s += ` …(${bytes.length - end}×00)`;
  return s;
}

/** mm (float) → 0.01 mm int; 1.2 → 120. */
export const mmToRaw = (mm: number): number => Math.round(mm * 100);
export const rawToMm = (raw: number): string => (raw / 100).toFixed(2);
