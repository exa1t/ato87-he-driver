/**
 * A simulated ATO87 for tests: a minimal stand-in for a WebHID HIDDevice that answers packets
 * the way PROTOCOL.md says the real board does. It also enforces assertAllowed on everything it
 * receives, so any test that makes the transport send a forbidden packet fails.
 */
import { REPLY_MAGIC, REPORT_LEN, TABLE_SIZE, WRITE_SIZE, assertAllowed } from './protocol';

export interface FakeBoardOptions {
  productName?: string;
  productId?: number;
  /** Silently drop the reply to the Nth packet received (0-based), to simulate a timeout. */
  dropReplyTo?: number[];
  /** Before the real reply to the Nth packet, send a stale reply carrying a wrong offset. */
  staleBefore?: number[];
  /** First byte of replies (the real board uses 0x55). */
  replyMagic?: number;
}

export class FakeBoard extends EventTarget {
  opened = false;
  readonly vendorId = 0x0c45;
  readonly productId: number;
  readonly productName: string;
  readonly collections = [{ usagePage: 0xff68, usage: 0x61 }];
  /** Every packet the transport actually sent. */
  readonly sent: Uint8Array[] = [];
  /** Board-side tables, keyed by read command. */
  readonly tables = new Map<number, Uint8Array>();
  private readonly opts: FakeBoardOptions;

  constructor(opts: FakeBoardOptions = {}) {
    super();
    this.opts = opts;
    this.productId = opts.productId ?? 0x8030;
    this.productName = opts.productName ?? 'Ato87';
    for (const [cmd, size] of Object.entries(TABLE_SIZE)) this.tables.set(Number(cmd), new Uint8Array(size));
  }

  async open(): Promise<void> {
    this.opened = true;
  }

  async close(): Promise<void> {
    this.opened = false;
  }

  async sendReport(reportId: number, data: BufferSource): Promise<void> {
    if (reportId !== 0) throw new Error('fake board: report ID must be 0');
    const pkt = new Uint8Array(data as ArrayBuffer).slice();
    if (pkt.length !== REPORT_LEN) throw new Error('fake board: packet must be 64 bytes');
    assertAllowed(pkt); // a forbidden packet reaching the "hardware" fails the test
    const n = this.sent.length;
    this.sent.push(pkt);
    if (this.opts.dropReplyTo?.includes(n)) return;
    const reply = this.answer(pkt);
    setTimeout(() => {
      if (this.opts.staleBefore?.includes(n)) {
        const stale = reply.slice();
        const wrong = ((stale[3] | (stale[4] << 8)) + 56) & 0xffff;
        stale[3] = wrong & 0xff;
        stale[4] = wrong >> 8;
        this.emit(stale);
      }
      this.emit(reply);
    }, 0);
  }

  private answer(pkt: Uint8Array): Uint8Array {
    const cmd = pkt[1];
    const off = pkt[3] | (pkt[4] << 8);
    const out = new Uint8Array(REPORT_LEN);
    out.set(pkt.subarray(0, 8));
    out[0] = this.opts.replyMagic ?? REPLY_MAGIC; // the real board answers with 0x55
    const table = this.tables.get(cmd);
    if (table) {
      // Read: like the real board, echo the requested LEN (0x38 even for the 24-byte device-info
      // table) and fill only the bytes that exist.
      const len = Math.min(pkt[2], table.length - off);
      out.set(table.subarray(off, off + len), 8);
      return out;
    }
    const target = this.tables.get(cmd - 0x10);
    const size = WRITE_SIZE[cmd];
    if (target && size !== undefined) {
      // Write: store the carried bytes.
      const carried = size <= 56 ? size : pkt[2];
      target.set(pkt.subarray(8, 8 + carried), off);
    }
    // Writes, the end marker and simple commands: like the real board [HW], echo the whole packet.
    out.set(pkt.subarray(8), 8);
    return out;
  }

  private emit(bytes: Uint8Array): void {
    const ev = new Event('inputreport') as Event & { data: DataView; reportId: number; device: unknown };
    ev.data = new DataView(bytes.buffer.slice(0));
    ev.reportId = 0;
    ev.device = this;
    this.dispatchEvent(ev);
  }
}
