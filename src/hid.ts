/**
 * WebHID transport for the ATO87 HE.
 * - Transactions run strictly one at a time through a queue.
 * - Every outgoing packet goes through assertAllowed() first.
 * - Replies are matched on command AND offset (and, for reads, a sane LEN), so a late reply for
 *   one chunk can never be taken as the reply for the next.
 * - After a timeout, input is ignored for a short quiet period before the retry.
 * - Dry-run: reads still go to the board; write-class commands are only logged.
 * - Identity gate: real writes only to a known ATO87 whose device-info read succeeded.
 * - Web Lock: only one tab of this app talks to the board at a time.
 */
import {
  Cmd,
  MODELS,
  REPLY_MAGIC,
  TABLE_SIZE,
  USAGE,
  USAGE_PAGE,
  VENDOR_ID,
  applyReply,
  assertAllowed,
  buildEndOfBatch,
  buildFactoryReset,
  buildReadRequests,
  chunkTable,
  encodeSettings,
  isKnownBoard,
  isWriteCommand,
  parseReply,
  type KeyboardSettings,
} from './protocol';

export type LogKind = 'tx' | 'rx' | 'dry' | 'info' | 'error';
export interface LogEntry {
  time: number;
  kind: LogKind;
  text: string;
  bytes?: Uint8Array;
}

export interface TransportStats {
  requests: number;
  timeouts: number;
  lastLatencyMs: number;
  avgLatencyMs: number;
}

export interface TransportOptions {
  replyTimeoutMs?: number;
  maxRetries?: number;
  quietMs?: number;
  /** Set false to skip the Web Lock (tests). */
  useLock?: boolean;
}

/** What a reply must look like to answer a given request. */
interface Expect {
  cmd: number;
  /** Byte offset that must be echoed in bytes 3–4 (table transfers only). */
  offset?: number;
  /** Largest LEN a read reply may claim. */
  maxLen?: number;
}

const LOCK_NAME = 'ato87-he-driver-hid';

export const HID_FILTERS: HIDDeviceFilter[] = Object.keys(MODELS).map((pid) => ({
  vendorId: VENDOR_ID,
  productId: Number(pid),
  usagePage: USAGE_PAGE,
  usage: USAGE,
}));

export class HeKeyboard extends EventTarget {
  device: HIDDevice | null = null;
  dryRun = true;
  /** True when VID/PID/name match a known ATO87 (see isKnownBoard). */
  knownBoard = false;
  /** True once the device-info table (0x10) was read successfully on this connection. */
  identityRead = false;
  readonly stats: TransportStats = { requests: 0, timeouts: 0, lastLatencyMs: 0, avgLatencyMs: 0 };

  private queue: Promise<unknown> = Promise.resolve();
  private waiter: { expect: Expect; resolve: (b: Uint8Array) => void } | null = null;
  private quietUntil = 0;
  private releaseLock: (() => void) | null = null;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly quietMs: number;
  private readonly useLock: boolean;

  constructor(
    private log: (e: LogEntry) => void,
    opts: TransportOptions = {},
  ) {
    super();
    this.timeoutMs = opts.replyTimeoutMs ?? 2000;
    this.retries = opts.maxRetries ?? 2;
    this.quietMs = opts.quietMs ?? 100;
    this.useLock = opts.useLock ?? true;
  }

  static supported(): boolean {
    return typeof navigator !== 'undefined' && 'hid' in navigator;
  }

  get connected(): boolean {
    return !!this.device?.opened;
  }

  get productId(): number | null {
    return this.device?.productId ?? null;
  }

  /** Real (non-dry-run) writes are only possible on a known board whose identity was read. */
  get writesAllowed(): boolean {
    return this.connected && this.knownBoard && this.identityRead;
  }

  // ------------------------------------------------------------ connection

  async connect(): Promise<void> {
    const devices = await navigator.hid.requestDevice({ filters: HID_FILTERS });
    // Log exactly what the browser handed back, so a failure here can be diagnosed.
    this.log({
      time: Date.now(),
      kind: 'info',
      text:
        `requestDevice returned ${devices.length} device(s)` +
        devices
          .map(
            (d) =>
              `\n  "${d.productName}" VID 0x${d.vendorId.toString(16)} PID 0x${d.productId.toString(16)} ` +
              `collections [${d.collections.map((c) => `0x${(c.usagePage ?? 0).toString(16)}/0x${(c.usage ?? 0).toString(16)}`).join(', ')}]`,
          )
          .join(''),
    });
    if (devices.length === 0) {
      throw new Error(
        'No device was chosen: the picker was cancelled, or it listed nothing. If it was empty, use Edge or ' +
          'Chrome (Brave and embedded browsers often block WebHID) and close other apps using the keyboard.',
      );
    }
    // A keyboard exposes several HID interfaces; pick the vendor config one (0xFF68, never 0xFF67).
    const dev = devices.find((d) => d.collections.some((c) => c.usagePage === USAGE_PAGE));
    if (!dev) {
      throw new Error(
        'A device was chosen, but the browser exposed no 0xFF68 config collection on it. See the packet log for what it returned.',
      );
    }
    await this.open(dev);
  }

  /** Reopen a previously-permitted device without the chooser. */
  async reconnect(): Promise<boolean> {
    const devices = await navigator.hid.getDevices();
    const dev = devices.find(
      (d) => d.vendorId === VENDOR_ID && d.collections.some((c) => c.usagePage === USAGE_PAGE),
    );
    if (!dev) return false;
    await this.open(dev);
    return true;
  }

  /** Open a specific HIDDevice (also used by tests with a fake device). */
  async open(dev: HIDDevice): Promise<void> {
    await this.acquireLock();
    try {
      if (!dev.opened) await dev.open();
    } catch (err) {
      this.dropLock();
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Could not open the keyboard (${msg}). Is the official site or another app using it?`);
    }
    this.device = dev;
    this.knownBoard = isKnownBoard(dev.productName, dev.productId);
    this.identityRead = false;
    dev.addEventListener('inputreport', this.onInput);
    if (typeof navigator !== 'undefined' && navigator.hid) navigator.hid.addEventListener('disconnect', this.onDisconnect);
    this.log({
      time: Date.now(),
      kind: 'info',
      text:
        `opened "${dev.productName}" VID 0x${dev.vendorId.toString(16)} PID 0x${dev.productId.toString(16)}` +
        (this.knownBoard ? '' : ' (not a known ATO87: probe-only, writes disabled)'),
    });
    this.dispatchEvent(new Event('change'));
  }

  async disconnect(): Promise<void> {
    const dev = this.device;
    this.device = null;
    this.knownBoard = false;
    this.identityRead = false;
    if (this.waiter) this.waiter = null;
    if (dev) {
      dev.removeEventListener('inputreport', this.onInput);
      if (dev.opened) await dev.close();
    }
    if (typeof navigator !== 'undefined' && navigator.hid) navigator.hid.removeEventListener('disconnect', this.onDisconnect);
    this.dropLock();
    this.log({ time: Date.now(), kind: 'info', text: 'disconnected' });
    this.dispatchEvent(new Event('change'));
  }

  private onDisconnect = (e: HIDConnectionEvent): void => {
    if (e.device === this.device) void this.disconnect();
  };

  /**
   * Exclusive Web Lock so two tabs of this app never interleave packets.
   * (The official site does not use this lock; close it before connecting here.)
   */
  private async acquireLock(): Promise<void> {
    if (!this.useLock || this.releaseLock) return;
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks) return;
    await new Promise<void>((resolve, reject) => {
      void locks.request(LOCK_NAME, { ifAvailable: true }, (lock) => {
        if (!lock) {
          reject(new Error('The keyboard is already in use by another tab of this driver.'));
          return;
        }
        resolve();
        // Hold the lock until dropLock() resolves this promise.
        return new Promise<void>((release) => (this.releaseLock = release));
      });
    });
  }

  private dropLock(): void {
    const release = this.releaseLock;
    this.releaseLock = null;
    release?.();
  }

  private onInput = (e: HIDInputReportEvent): void => {
    const bytes = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength).slice();
    this.log({ time: Date.now(), kind: 'rx', text: `rx cmd 0x${bytes[1]?.toString(16).padStart(2, '0')}`, bytes });
    if (performance.now() < this.quietUntil) return; // draining after a timeout
    const w = this.waiter;
    if (!w || bytes[1] !== w.expect.cmd) return;
    if (bytes[0] !== REPLY_MAGIC) {
      this.log({ time: Date.now(), kind: 'info', text: `ignored reply: magic 0x${bytes[0].toString(16)}, expected 0x55` });
      return;
    }
    const off = bytes[3] | (bytes[4] << 8);
    if (w.expect.offset !== undefined && off !== w.expect.offset) {
      this.log({
        time: Date.now(),
        kind: 'info',
        text: `ignored reply: echoed offset ${off}, expected ${w.expect.offset}`,
      });
      return;
    }
    if (w.expect.maxLen !== undefined && (bytes[2] < 1 || bytes[2] > w.expect.maxLen)) {
      this.log({ time: Date.now(), kind: 'info', text: `ignored reply: LEN ${bytes[2]} > requested ${w.expect.maxLen}` });
      return;
    }
    this.waiter = null;
    w.resolve(bytes);
  };

  // ------------------------------------------------------------ low level

  /** Run `fn` after every previously queued transaction has finished. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * Send one packet and wait for the matching reply.
   * Returns the reply, or null in dry-run (for write-class commands).
   */
  private async transact(input: Uint8Array, label: string, expect: Expect, optionalReply = false): Promise<Uint8Array | null> {
    // Copy first so the checked bytes are exactly the bytes sent.
    const pkt = new Uint8Array(input);
    assertAllowed(pkt);
    const cmd = pkt[1];
    if (isWriteCommand(cmd)) {
      if (this.dryRun) {
        this.log({ time: Date.now(), kind: 'dry', text: `[dry-run, not sent] ${label}`, bytes: pkt });
        return null;
      }
      if (!this.writesAllowed) {
        throw new Error('Writes are disabled: not a confirmed ATO87 (probe-only connection).');
      }
    }
    const dev = this.device;
    if (!dev?.opened) throw new Error('keyboard not connected');

    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const wait = this.quietUntil - performance.now();
      if (wait > 0) await sleep(wait);
      const started = performance.now();
      const reply = new Promise<Uint8Array | null>((resolve) => {
        this.waiter = { expect, resolve };
        setTimeout(() => {
          if (this.waiter?.resolve === resolve) {
            this.waiter = null;
            resolve(null);
          }
        }, this.timeoutMs);
      });
      this.log({ time: Date.now(), kind: 'tx', text: attempt ? `${label} (retry ${attempt})` : label, bytes: pkt });
      try {
        await dev.sendReport(0, pkt);
      } catch (err) {
        this.waiter = null;
        throw err;
      }
      const r = await reply;
      if (r) {
        this.recordLatency(performance.now() - started);
        return r;
      }
      this.stats.timeouts++;
      this.quietUntil = performance.now() + this.quietMs;
      this.dispatchEvent(new Event('stats'));
    }
    if (optionalReply) {
      this.log({ time: Date.now(), kind: 'info', text: `no reply to ${label} (ignored)` });
      return null;
    }
    throw new Error(`timeout waiting for reply to ${label}`);
  }

  private recordLatency(ms: number): void {
    const s = this.stats;
    s.requests++;
    s.lastLatencyMs = ms;
    s.avgLatencyMs = s.requests === 1 ? ms : s.avgLatencyMs * 0.9 + ms * 0.1;
    this.dispatchEvent(new Event('stats'));
  }

  // ------------------------------------------------------------ tables

  readTable(cmd: number): Promise<Uint8Array> {
    return this.enqueue(async () => {
      const table = new Uint8Array(TABLE_SIZE[cmd]);
      const reqs = buildReadRequests(cmd);
      for (let i = 0; i < reqs.length; i++) {
        const p = reqs[i];
        const r = await this.transact(p, `read 0x${cmd.toString(16)} chunk ${i + 1}/${reqs.length}`, {
          cmd,
          offset: p[3] | (p[4] << 8),
          maxLen: p[2],
        });
        const rep = r && parseReply(r);
        if (rep) applyReply(table, rep);
      }
      if (cmd === Cmd.ReadDeviceInfo) {
        this.identityRead = true;
        this.dispatchEvent(new Event('change'));
      }
      return table;
    });
  }

  private writeTable(cmd: number, data: Uint8Array, label: string): Promise<void> {
    return this.enqueue(async () => {
      const pkts = chunkTable(cmd, data);
      for (let i = 0; i < pkts.length; i++) {
        const p = pkts[i];
        await this.transact(p, `${label} chunk ${i + 1}/${pkts.length}`, { cmd, offset: p[3] | (p[4] << 8) });
      }
      await this.transact(buildEndOfBatch(), 'end-of-batch 0x00', { cmd: Cmd.EndOfBatch }, true);
    });
  }

  /** Writes the whole 1024-byte RT table. The caller must validate it with validateRTWrite first. */
  writeRT(table: Uint8Array): Promise<void> {
    if (table.length !== TABLE_SIZE[Cmd.ReadRT]) throw new Error('RT table must be 1024 bytes');
    return this.writeTable(Cmd.WriteRT, table, 'write RT');
  }

  /** Writes a whole 512-byte keymap table (base or Fn layer). Validate with validateKeymapWrite first. */
  writeKeymap(layer: 'base' | 'fn', table: Uint8Array): Promise<void> {
    if (table.length !== 512) throw new Error('keymap table must be 512 bytes');
    return layer === 'base'
      ? this.writeTable(Cmd.WriteKeymap, table, 'write keymap (base)')
      : this.writeTable(Cmd.WriteFnKeymap, table, 'write keymap (Fn)');
  }

  /** Writes the 16-byte lighting effect table (encodeLighting + validateLighting first). */
  writeLighting(table: Uint8Array): Promise<void> {
    if (table.length !== 16) throw new Error('lighting table must be 16 bytes');
    return this.writeTable(Cmd.WriteLighting, table, 'write lighting');
  }

  /** Writes the 504-byte per-key colour table (encodeKeyColors + validateKeyColorWrite first). */
  writeKeyColors(table: Uint8Array): Promise<void> {
    if (table.length !== 504) throw new Error('per-key colour write must be 504 bytes');
    return this.writeTable(Cmd.WriteKeyColors, table, 'write key colours');
  }

  writeSettings(s: KeyboardSettings): Promise<void> {
    return this.writeTable(Cmd.WriteSettings, encodeSettings(s), 'write settings');
  }

  factoryReset(): Promise<void> {
    return this.enqueue(async () => {
      await this.transact(buildFactoryReset(), 'FACTORY RESET 0x0F 0xFF', { cmd: Cmd.Reset }, true);
    });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
