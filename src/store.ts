import {
  backupFileName,
  boardFingerprint,
  findKnownBackup,
  makeBackup,
  parseBackup,
  rememberBackup,
  type BackupFile,
  type BackupTables,
  type KnownBackup,
} from './backup';
import { HeKeyboard, type LogEntry } from './hid';
import { formatWhen, localTimestamp, utcOffsetLabel } from './time';
import {
  FN_KEY_INDEX,
  actionLabel,
  decodeKeyEntry,
  defaultAction,
  setKeyEntry,
  validateKeymapWrite,
  type KeyAction,
} from './keymap';
import { KEYS } from './layout';
import {
  CUSTOM_EFFECT,
  decodeLighting,
  encodeKeyColors,
  encodeLighting,
  lightingFromBackup,
  mergeKnownLighting,
  sameKeyColors,
  sameLighting,
  sameReportedLighting,
  setKeyColor,
  validateKeyColorWrite,
  validateLighting,
  type LightingState,
} from './lighting';
import {
  applyProfileColors,
  applyProfileRT,
  deleteProfile,
  listProfiles,
  makeProfile,
  parseProfile,
  storeProfile,
  type ProfileFile,
} from './profile';
import {
  Cmd,
  MODELS,
  PollingRate,
  TABLE_SIZE,
  decodeDeviceInfo,
  decodeRT,
  decodeSettings,
  setKeyRT,
  toHex,
  validateRTWrite,
  type KeyRT,
  type ModelLimits,
} from './protocol';

export type View = 'perf' | 'keymap' | 'fn' | 'lighting';
export type Layer = 'keymap' | 'fn';

export interface BannerState {
  msg: string;
  kind: 'error' | 'info';
}

export interface BoardInfoSnapshot {
  modelName: string;
  vidEcho: number;
  pidEcho: number;
  vidPidMatchesUsb: boolean;
  firmware: string;
  switchModel: number;
  deviceInfoRaw: string;
  pollingRateText: string;
  topDeadZone: number;
  bottomDeadZone: number;
  stability: boolean;
  autoCalibration: boolean;
  singleKeyWakeup: boolean;
  sleepTimer: number;
}

export interface PendingSummary {
  rtCount: number;
  kmCount: number;
  fnCount: number;
  kcCount: number;
  lightChanged: boolean;
  labels: string[];
  hasChanges: boolean;
}

export interface WriteJob {
  name: string;
  problems: string[];
  sent: Uint8Array;
  write: () => Promise<void>;
  readBack: () => Uint8Array | null;
  verify?: () => boolean;
}

const VALID_KEY_INDEXES: ReadonlySet<number> = new Set(KEYS.map((k) => k.idx));
const MAX_LOG = 3000;

export class DriverStore {
  readonly kb: HeKeyboard;
  readonly log: LogEntry[] = [];
  readonly selected = new Set<number>();

  model: ModelLimits = MODELS[0x8030];
  rt: Uint8Array;
  baseline: Uint8Array;
  rtFromBoard = false;
  busy = false;
  confirmedRealWrite = false;
  boardFirmware = '';
  backupSaved = false;
  /** A backup the user saved or loaded earlier whose contents equal the board as last read (auto-unlock). */
  backupMatch: KnownBackup | null = null;
  view: View = 'perf';

  readonly boardTables: {
    keymap: Uint8Array | null;
    fn: Uint8Array | null;
    lighting: Uint8Array | null;
    colors: Uint8Array | null;
  } = {
    keymap: null,
    fn: null,
    lighting: null,
    colors: null,
  };

  readonly kmWork: { keymap: Uint8Array | null; fn: Uint8Array | null } = {
    keymap: null,
    fn: null,
  };

  lightWork: LightingState | null = null;
  colorWork: Uint8Array | null = null;
  lastEffect = 0x01;
  lastWrittenLight: LightingState | null = null;
  colorKnown = false;
  boardInfo: BoardInfoSnapshot | null = null;
  banner: BannerState | null = null;

  private listeners = new Set<() => void>();
  private logListeners = new Set<(entry: LogEntry | null) => void>();

  constructor() {
    this.kb = new HeKeyboard((entry) => this.addLog(entry));
    this.rt = this.defaultTable();
    this.baseline = this.rt.slice();

    this.kb.addEventListener('change', () => {
      if (!this.kb.connected) this.backupSaved = false;
      this.notify();
    });
    this.kb.addEventListener('stats', () => this.notify());
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  subscribeLog(fn: (entry: LogEntry | null) => void): () => void {
    this.logListeners.add(fn);
    return () => this.logListeners.delete(fn);
  }

  notify(): void {
    for (const fn of this.listeners) fn();
  }

  addLog(entry: LogEntry): void {
    this.log.push(entry);
    if (this.log.length > MAX_LOG) this.log.splice(0, this.log.length - MAX_LOG);
    for (const fn of this.logListeners) fn(entry);
  }

  clearLog(): void {
    this.log.length = 0;
    for (const fn of this.logListeners) fn(null);
  }

  formatLogText(includeRx: boolean): string {
    return this.log
      .filter((e) => e.kind !== 'rx' || includeRx)
      .map((e) => `${localTimestamp(new Date(e.time))} ${e.kind} ${e.text}${e.bytes ? `\n  ${toHex(e.bytes)}` : ''}`)
      .join('\n')
      .replace(/^/, `# times are local (${utcOffsetLabel(new Date())})\n`);
  }

  setBanner(msg: string, kind: 'error' | 'info' = 'error'): void {
    this.banner = msg ? { msg, kind } : null;
    this.notify();
  }

  clearBanner(): void {
    if (!this.banner) return;
    this.banner = null;
    this.notify();
  }

  defaultTable(): Uint8Array {
    const t = new Uint8Array(TABLE_SIZE[Cmd.ReadRT]);
    for (const k of KEYS) {
      setKeyRT(t, k.idx, {
        switchType: 0,
        flags: 0,
        actuation: this.model?.defaultActuation ?? 120,
        press: 0,
        release: 0,
      });
    }
    return t;
  }

  /** The board's tables exactly as a backup made now would contain them. */
  private boardBackupTables(): BackupTables {
    const t = this.boardTables;
    return {
      rt: this.baseline,
      ...(t.keymap && { keymap: t.keymap }),
      ...(t.fn && { fn: t.fn }),
      ...(t.lighting && { lighting: t.lighting }),
      ...(t.colors && { colors: t.colors }),
    };
  }

  /**
   * If the board (as just read) is byte-identical to a backup the user already has, live writes don't
   * need a new backup: unlock and say which one. A mismatch never re-locks an unlocked session.
   */
  private async checkKnownBackup(): Promise<void> {
    if (!this.rtFromBoard || !this.kb.device) return;
    const found = findKnownBackup(localStorage, this.profilePid(), await boardFingerprint(this.boardBackupTables()));
    this.backupMatch = found;
    if (found && !this.backupSaved) {
      this.backupSaved = true;
      this.addLog({ time: Date.now(), kind: 'info', text: `board matches existing backup ${found.filename} (${formatWhen(found.createdAt)}): live writes unlocked without a new backup` });
    }
  }

  isProbeOnly(): boolean {
    return this.kb.connected && !this.kb.knownBoard;
  }

  enforceProbeOnly(): void {
    if (this.isProbeOnly() && !this.kb.dryRun) {
      this.kb.dryRun = true;
      this.addLog({ time: Date.now(), kind: 'info', text: 'probe-only connection: dry-run forced ON' });
    }
  }

  isRtDirty(idx: number): boolean {
    const o = idx * 8;
    for (let i = o; i < o + 8; i++) if (this.rt[i] !== this.baseline[i]) return true;
    return false;
  }

  isKmDirty(layer: Layer, idx: number): boolean {
    const a = this.kmWork[layer];
    const b = this.boardTables[layer];
    if (!a || !b) return false;
    for (let i = idx * 4; i < idx * 4 + 4; i++) if (a[i] !== b[i]) return true;
    return false;
  }

  isKcDirty(idx: number): boolean {
    const a = this.colorWork;
    const b = this.boardTables.colors;
    if (!a || !b) return false;
    return [1, 2, 3].some((i) => a[idx * 4 + i] !== b[idx * 4 + i]);
  }

  hasRgb(): boolean {
    const t = this.colorWork;
    return !!t && KEYS.some((k) => t[k.idx * 4 + 1] || t[k.idx * 4 + 2] || t[k.idx * 4 + 3]);
  }

  private lightStoreKey(): string {
    return `ato87.lastLight.${this.kb.productId ?? 'none'}`;
  }

  loadRememberedLight(): void {
    try {
      const v = JSON.parse(localStorage.getItem(this.lightStoreKey()) ?? 'null') as LightingState | null;
      this.lastWrittenLight = v && typeof v.r === 'number' && typeof v.rainbow === 'number' ? v : null;
    } catch {
      this.lastWrittenLight = null;
    }
    this.colorKnown = !!this.lastWrittenLight;
  }

  rememberLight(l: LightingState): void {
    this.lastWrittenLight = { ...l };
    this.colorKnown = true;
    try {
      localStorage.setItem(this.lightStoreKey(), JSON.stringify(this.lastWrittenLight));
    } catch {
      /* storage unavailable: still known for this session */
    }
  }

  boardLighting(): LightingState | null {
    return this.boardTables.lighting
      ? mergeKnownLighting(decodeLighting(this.boardTables.lighting), this.lastWrittenLight)
      : null;
  }

  isLightDirty(): boolean {
    const b = this.boardLighting();
    return !!this.lightWork && !!b && !sameLighting(this.lightWork, b);
  }

  private tableChanged(a: Uint8Array | null, b: Uint8Array | null): boolean {
    return !!a && !!b && a.some((x, i) => x !== b[i]);
  }

  getPendingSummary(): PendingSummary {
    const rtCount = KEYS.filter((k) => this.isRtDirty(k.idx)).length;
    const kmCount = KEYS.filter((k) => this.isKmDirty('keymap', k.idx)).length;
    const fnCount = KEYS.filter((k) => this.isKmDirty('fn', k.idx)).length;
    const kcCount = KEYS.filter((k) => this.isKcDirty(k.idx)).length;
    const lightChanged = this.isLightDirty();
    const labels = [
      rtCount ? `${rtCount} RT` : '',
      kmCount ? `${kmCount} keymap` : '',
      fnCount ? `${fnCount} Fn-layer` : '',
      kcCount ? `${kcCount} key colour` : '',
      lightChanged ? 'lighting' : '',
    ].filter(Boolean);
    return {
      rtCount,
      kmCount,
      fnCount,
      kcCount,
      lightChanged,
      labels,
      hasChanges: labels.length > 0,
    };
  }

  writeBlockReason(): string {
    if (this.kb.dryRun) return '';
    if (!this.kb.writesAllowed) return 'Writes are disabled on this connection (probe-only).';
    if (!this.rtFromBoard) return 'Read the RT table from the board first (read-modify-write).';
    if (!this.backupSaved) return 'Save a backup first (Backup → Save backup).';
    return '';
  }

  setView(view: View): void {
    this.view = view;
    this.notify();
  }

  selectAll(): void {
    for (const k of KEYS) this.selected.add(k.idx);
    this.notify();
  }

  selectNone(): void {
    this.selected.clear();
    this.notify();
  }

  editSelectedRT(fn: (r: KeyRT) => void): void {
    for (const idx of this.selected) {
      const r = decodeRT(this.rt, idx);
      fn(r);
      setKeyRT(this.rt, idx, r);
    }
    this.notify();
  }

  assignTargets(layer: Layer | null = this.view === 'keymap' ? 'keymap' : null): number[] {
    return [...this.selected].filter((i) => !(layer === 'keymap' && i === FN_KEY_INDEX));
  }

  assignKeymap(action: KeyAction): void {
    if (this.view !== 'keymap') return;
    const table = this.kmWork.keymap;
    if (!table) return;
    for (const idx of this.assignTargets('keymap')) {
      const d = defaultAction(idx);
      setKeyEntry(table, idx, d && JSON.stringify(d) === JSON.stringify(action) ? { kind: 'default' } : action);
    }
    this.notify();
  }

  resetKeymapToDefault(): void {
    if (this.view !== 'keymap') return;
    const table = this.kmWork.keymap;
    if (!table) return;
    for (const idx of this.assignTargets('keymap')) {
      setKeyEntry(table, idx, { kind: 'default' });
    }
    this.notify();
  }

  editLighting(fn: (s: LightingState) => void): void {
    if (!this.lightWork) return;
    fn(this.lightWork);
    if (this.lightWork.effect) this.lastEffect = this.lightWork.effect;
    this.notify();
  }

  paintKeyColors(c: { r: number; g: number; b: number }): void {
    if (!this.colorWork) return;
    for (const idx of this.selected) setKeyColor(this.colorWork, idx, c);
    this.notify();
  }

  useCustomEffect(): void {
    this.editLighting((s) => {
      s.effect = CUSTOM_EFFECT;
    });
  }

  setDryRun(dry: boolean): void {
    if (this.isProbeOnly() && !dry) return;
    this.kb.dryRun = dry;
    this.addLog({
      time: Date.now(),
      kind: 'info',
      text: dry ? 'dry-run ON' : 'dry-run OFF: writes will be sent',
    });
    this.notify();
  }

  revertChanges(): void {
    this.rt = this.baseline.slice();
    this.kmWork.keymap = this.boardTables.keymap?.slice() ?? null;
    this.kmWork.fn = this.boardTables.fn?.slice() ?? null;
    this.lightWork = this.boardLighting();
    this.colorWork = this.boardTables.colors?.slice() ?? null;
    this.notify();
  }

  async withBusy(fn: () => Promise<void>): Promise<void> {
    this.busy = true;
    this.banner = null;
    this.notify();
    try {
      await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.addLog({ time: Date.now(), kind: 'error', text: msg });
      this.banner = { msg, kind: 'error' };
    } finally {
      this.busy = false;
      this.notify();
    }
  }

  async readAll(): Promise<void> {
    const infoTable = await this.kb.readTable(Cmd.ReadDeviceInfo);
    const info = decodeDeviceInfo(infoTable);
    this.boardFirmware = info.firmware;
    const vidEcho = infoTable[4] | (infoTable[5] << 8);
    const pidEcho = infoTable[6] | (infoTable[7] << 8);

    const settingsTable = await this.kb.readTable(Cmd.ReadSettings);
    const settings = decodeSettings(settingsTable);

    this.rt = await this.kb.readTable(Cmd.ReadRT);
    try {
      this.boardTables.keymap = await this.kb.readTable(Cmd.ReadKeymap);
      this.boardTables.fn = await this.kb.readTable(Cmd.ReadFnKeymap);
      this.boardTables.lighting = await this.kb.readTable(Cmd.ReadLighting);
      this.boardTables.colors = await this.kb.readTable(Cmd.ReadKeyColors);
    } catch (err) {
      this.addLog({
        time: Date.now(),
        kind: 'error',
        text: `keymap/lighting read failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    this.kmWork.keymap = this.boardTables.keymap?.slice() ?? null;
    this.kmWork.fn = this.boardTables.fn?.slice() ?? null;
    this.lightWork = this.boardLighting();
    if (this.lightWork?.effect) this.lastEffect = this.lightWork.effect;
    this.colorWork = this.boardTables.colors?.slice() ?? null;
    this.baseline = this.rt.slice();
    this.rtFromBoard = true;

    const allZero = settingsTable.every((b) => b === 0);
    this.boardInfo = {
      modelName: this.model.name,
      vidEcho,
      pidEcho,
      vidPidMatchesUsb: vidEcho === this.kb.device?.vendorId && pidEcho === this.kb.device?.productId,
      firmware: info.firmware,
      switchModel: info.switchModel,
      deviceInfoRaw: toHex(infoTable),
      pollingRateText:
        PollingRate[settings.pollingRate] ??
        `unknown code ${settings.pollingRate}${allZero ? ' (settings table read back all zeros)' : ''}`,
      topDeadZone: settings.topDeadZone,
      bottomDeadZone: settings.bottomDeadZone,
      stability: Boolean(settings.stability),
      autoCalibration: Boolean(settings.autoCalibration),
      singleKeyWakeup: Boolean(settings.singleKeyWakeup),
      sleepTimer: settings.sleepTimer,
    };
    await this.checkKnownBackup();
  }

  private async onConnected(): Promise<void> {
    this.loadRememberedLight();
    this.backupSaved = false;
    this.backupMatch = null;
    const pid = this.kb.productId;
    if (pid !== null && MODELS[pid]) this.model = MODELS[pid];
    this.notify();

    await this.withBusy(() => this.readAll());

    if (this.kb.connected && !this.kb.knownBoard && !this.banner) {
      this.setBanner(
        `Probe-only: "${this.kb.device?.productName}" (PID 0x${pid?.toString(16)}) is not a confirmed ATO87. ` +
          'Reads work, writes are disabled' +
          (pid !== null && !MODELS[pid] ? ', and ATO87 0x8030 limits are shown.' : '.'),
        'info',
      );
    }
  }

  async connect(): Promise<void> {
    await this.withBusy(async () => {
      await this.kb.connect();
    });
    if (this.kb.connected) await this.onConnected();
  }

  async reconnect(): Promise<void> {
    try {
      const ok = await this.kb.reconnect();
      if (ok) await this.onConnected();
    } catch {
      /* ignore silent auto-reconnect failure */
    }
  }

  async disconnect(): Promise<void> {
    await this.withBusy(() => this.kb.disconnect());
  }

  async refreshFromBoard(): Promise<void> {
    await this.withBusy(() => this.readAll());
  }

  plannedWrites(): WriteJob[] {
    const jobs: WriteJob[] = [];
    const rtJob = (): WriteJob => {
      const sent = this.rt.slice();
      return {
        name: 'RT',
        problems: validateRTWrite(this.baseline, sent, this.model),
        sent,
        write: () => this.kb.writeRT(sent),
        readBack: () => this.rt,
      };
    };

    const kmJob = (layer: Layer): WriteJob | null => {
      const work = this.kmWork[layer];
      const board = this.boardTables[layer];
      if (!work || !board) return null;
      const sent = work.slice();
      const l = layer === 'keymap' ? 'base' : 'fn';
      return {
        name: layer === 'keymap' ? 'keymap (base)' : 'keymap (Fn)',
        problems: validateKeymapWrite(board, sent, l, VALID_KEY_INDEXES),
        sent,
        write: () => this.kb.writeKeymap(l, sent),
        readBack: () => this.boardTables[layer],
      };
    };

    if (this.tableChanged(this.rt, this.baseline)) jobs.push(rtJob());
    if (this.tableChanged(this.kmWork.keymap, this.boardTables.keymap)) {
      const j = kmJob('keymap');
      if (j) jobs.push(j);
    }

    const lightJob = (): WriteJob | null => {
      if (!this.lightWork || !this.boardTables.lighting) return null;
      const state = { ...this.lightWork };
      const sent = encodeLighting(state);
      return {
        name: 'lighting',
        problems: [
          ...validateLighting(state),
          ...(this.colorKnown
            ? []
            : ['colour/rainbow are unknown (the board does not report them): set the colour and the rainbow switch first']),
        ],
        sent,
        write: async () => {
          await this.kb.writeLighting(sent);
          if (!this.kb.dryRun) this.rememberLight(state);
        },
        readBack: () => this.boardTables.lighting,
        verify: () => !!this.boardTables.lighting && sameReportedLighting(decodeLighting(this.boardTables.lighting), state),
      };
    };

    if (this.colorWork && this.boardTables.colors && KEYS.some((k) => this.isKcDirty(k.idx))) {
      const before = this.boardTables.colors;
      const work = this.colorWork.slice();
      const sent = encodeKeyColors(work);
      jobs.push({
        name: 'key colours',
        problems: validateKeyColorWrite(before, work, VALID_KEY_INDEXES),
        sent,
        write: () => this.kb.writeKeyColors(sent),
        readBack: () => this.boardTables.colors,
        verify: () => !!this.boardTables.colors && sameKeyColors(this.boardTables.colors, work),
      });
    }

    if (this.isLightDirty()) {
      const j = lightJob();
      if (j) jobs.push(j);
    }

    if (!jobs.length) {
      const j =
        this.view === 'perf'
          ? rtJob()
          : this.view === 'keymap'
            ? kmJob('keymap')
            : this.view === 'lighting'
              ? lightJob()
              : null;
      if (j) jobs.push(j);
    }
    return jobs;
  }

  async writeChanges(confirmFirstRealWrite: (jobs: WriteJob[]) => Promise<boolean>): Promise<void> {
    await this.withBusy(async () => {
      const jobs = this.plannedWrites();
      if (!jobs.length) throw new Error('Nothing to write in this view.');
      const problems = jobs.flatMap((j) => j.problems.map((p) => `${j.name}: ${p}`));
      if (problems.length) {
        throw new Error(`Write refused (${problems.length} problem(s)): ${problems.slice(0, 3).join('; ')}`);
      }
      if (!this.kb.dryRun) {
        if (!this.kb.writesAllowed) throw new Error('Writes are disabled on this connection (probe-only).');
        if (!this.backupSaved) throw new Error('Save a backup first (Backup → Save backup).');
        if (!this.rtFromBoard) throw new Error('Read from the board before writing.');
        if (!this.confirmedRealWrite) {
          const ok = await confirmFirstRealWrite(jobs);
          if (!ok) return;
          this.confirmedRealWrite = true;
        }
      }
      for (const j of jobs) await j.write();
      if (!this.kb.dryRun) {
        await this.readAll();
        const bad = jobs.filter((j) => {
          if (j.verify) return !j.verify();
          const now = j.readBack();
          return !now || now.some((b, i) => b !== j.sent[i]);
        });
        if (bad.length) {
          this.setBanner(`Read-back differs for: ${bad.map((j) => j.name).join(', ')}. Check the log.`, 'error');
        } else {
          this.setBanner(
            `Written and verified by read-back: ${jobs.map((j) => j.name).join(' + ')}.` +
              (jobs.some((j) => j.name === 'lighting')
                ? ' Note: the board does not report colour/rainbow back, so check those on the keyboard itself.'
                : ''),
            'info',
          );
        }
      } else {
        this.setBanner(`Dry-run: ${jobs.map((j) => j.name).join(' + ')} logged below, nothing sent.`, 'info');
      }
    });
  }

  async factoryReset(): Promise<void> {
    await this.withBusy(async () => {
      await this.kb.factoryReset();
      if (!this.kb.dryRun && this.kb.connected) await this.readAll();
    });
  }

  async createBackup(): Promise<{ file: BackupFile; filename: string } | null> {
    let result: { file: BackupFile; filename: string } | null = null;
    await this.withBusy(async () => {
      if (!this.rtFromBoard || !this.kb.device) throw new Error('Read from the board first.');
      const file = await makeBackup(
        this.boardBackupTables(),
        {
          vendorId: this.kb.device.vendorId,
          productId: this.kb.device.productId,
          productName: this.kb.device.productName,
          firmware: this.boardFirmware,
        },
      );
      const filename = backupFileName(file);
      this.backupSaved = true;
      const known = { sha256: file.sha256, filename, createdAt: file.createdAt };
      rememberBackup(localStorage, this.profilePid(), known);
      this.backupMatch = known;
      this.addLog({ time: Date.now(), kind: 'info', text: `backup saved: ${filename} sha256 ${file.sha256}` });
      result = { file, filename };
    });
    return result;
  }

  async loadBackupText(text: string, fileName: string): Promise<void> {
    await this.withBusy(async () => {
      const { tables, meta } = await parseBackup(text);
      if (meta.version === 2) {
        // Loading proves the user has this file; remember it. It unlocks writes only if it equals the board now.
        rememberBackup(localStorage, meta.productId, { sha256: await boardFingerprint(tables), filename: fileName, createdAt: meta.createdAt });
        if (this.kb.connected && meta.productId === this.kb.productId) await this.checkKnownBackup();
      }
      if (this.kb.connected && meta.productId !== this.kb.productId) {
        throw new Error(
          `This backup is from PID 0x${meta.productId.toString(16)}, but the connected board is 0x${this.kb.productId?.toString(16)}.`,
        );
      }
      this.rt = tables.rt.slice();
      if (tables.keymap) this.kmWork.keymap = tables.keymap.slice();
      if (tables.fn) this.kmWork.fn = tables.fn.slice();
      if (tables.lighting) this.lightWork = lightingFromBackup(decodeLighting(tables.lighting), this.lightWork);
      if (tables.colors) this.colorWork = tables.colors.slice();

      if (!this.rtFromBoard) {
        this.baseline = tables.rt.slice();
        this.boardTables.keymap = tables.keymap?.slice() ?? this.boardTables.keymap;
        this.boardTables.fn = tables.fn?.slice() ?? this.boardTables.fn;
        this.boardTables.lighting = tables.lighting?.slice() ?? this.boardTables.lighting;
        this.boardTables.colors = tables.colors?.slice() ?? this.boardTables.colors;
        this.colorWork = this.boardTables.colors?.slice() ?? null;
        this.setBanner(`Viewing backup from ${formatWhen(meta.createdAt)} (not connected, nothing will be written).`, 'info');
      } else {
        const count = (fn: (i: number) => boolean) => KEYS.filter((k) => fn(k.idx)).length;
        this.setBanner(
          `Backup v${meta.version} from ${formatWhen(meta.createdAt)} loaded into the editor: ${count((i) => this.isRtDirty(i))} RT, ` +
            `${count((i) => this.isKmDirty('keymap', i))} keymap and ${count((i) => this.isKmDirty('fn', i))} Fn-layer key(s) differ from the board ` +
            '(dashed outline)' +
            (this.isLightDirty() ? ', and the lighting effect differs' : '') +
            '. Lighting colour/rainbow are kept as they are (the board does not report them, so backups cannot hold them). ' +
            'Nothing has been sent. Click Write to restore.',
          'info',
        );
      }
      this.addLog({
        time: Date.now(),
        kind: 'info',
        text: `backup loaded: ${fileName} (${meta.productName}, fw ${meta.firmware}, ${formatWhen(meta.createdAt)})`,
      });
    });
  }

  profilePid(): number {
    return this.kb.productId ?? (this.model === MODELS[0x8051] ? 0x8051 : 0x8030);
  }

  getProfiles(): ProfileFile[] {
    return listProfiles(localStorage, this.profilePid());
  }

  async saveProfile(name: string, confirmOverwrite: (trimmedName: string) => Promise<boolean>): Promise<void> {
    await this.withBusy(async () => {
      const existing = this.getProfiles().some((p) => p.name === name.trim());
      if (existing && !(await confirmOverwrite(name.trim()))) return;
      const f = await makeProfile(name, this.profilePid(), {
        rt: this.rt,
        keymap: this.kmWork.keymap ?? new Uint8Array(512),
        ...(this.colorWork && { keyColors: this.colorWork }),
        ...(this.lightWork && { lighting: this.lightWork, colorKnown: this.colorKnown }),
      });
      storeProfile(localStorage, this.profilePid(), f);
      this.setBanner(
        `Saved profile "${f.name}" in this browser` +
          (this.lightWork && !this.colorKnown ? ' (lighting colour unknown, so it was not saved; loading keeps the current colour)' : '') +
          '.',
        'info',
      );
    });
  }

  async loadProfile(file: ProfileFile): Promise<void> {
    await this.withBusy(async () => {
      const p = await parseProfile(JSON.stringify(file));
      if (p.productId !== this.profilePid()) {
        throw new Error(
          `Profile "${p.name}" is for PID 0x${p.productId.toString(16)}, this keyboard is 0x${this.profilePid().toString(16)}.`,
        );
      }
      this.rt = applyProfileRT(this.baseline, p.data.rt);
      if (!this.boardTables.keymap) this.boardTables.keymap = new Uint8Array(512);
      this.kmWork.keymap = p.data.keymap.slice();
      if (p.data.keyColors) {
        if (!this.boardTables.colors) this.boardTables.colors = new Uint8Array(512);
        this.colorWork = applyProfileColors(p.data.keyColors);
      }
      if (p.data.lighting) {
        if (p.data.colorKnown) {
          this.lightWork = { ...p.data.lighting };
          this.colorKnown = true;
        } else {
          this.lightWork = lightingFromBackup(p.data.lighting, this.lightWork);
        }
      }
      const count = (fn: (i: number) => boolean) => KEYS.filter((k) => fn(k.idx)).length;
      this.setBanner(
        `Profile "${p.name}" loaded into the editor: ${count((i) => this.isRtDirty(i))} RT, ` +
          `${count((i) => this.isKmDirty('keymap', i))} keymap and ${count((i) => this.isKcDirty(i))} key-colour change(s)` +
          `${this.isLightDirty() ? ', lighting differs' : ''} compared with the board. Nothing has been sent. Click Write to apply.`,
        'info',
      );
      this.addLog({ time: Date.now(), kind: 'info', text: `profile loaded into editor: ${p.name}` });
    });
  }

  async importProfileText(text: string, confirmReplace: (name: string) => Promise<boolean>): Promise<void> {
    await this.withBusy(async () => {
      const p = await parseProfile(text);
      if (p.productId !== this.profilePid()) {
        throw new Error(
          `This profile is for PID 0x${p.productId.toString(16)}, this keyboard is 0x${this.profilePid().toString(16)}.`,
        );
      }
      if (this.getProfiles().some((x) => x.name === p.name) && !(await confirmReplace(p.name))) return;
      storeProfile(localStorage, this.profilePid(), JSON.parse(text) as ProfileFile);
      this.setBanner(`Imported profile "${p.name}". Click Load to put it in the editor.`, 'info');
    });
  }

  deleteSavedProfile(name: string): void {
    deleteProfile(localStorage, this.profilePid(), name);
    this.notify();
  }

  describeSelectedKeymap(idx: number, layer: Layer): string {
    const table = this.kmWork[layer];
    if (!table) return 'Read from the board first.';
    const k = KEYS.find((x) => x.idx === idx);
    const a = decodeKeyEntry(table, idx);
    const factory = defaultAction(idx);
    const shown =
      a.kind === 'default'
        ? layer === 'keymap'
          ? `${factory ? actionLabel(factory) : k?.label} (default)`
          : 'nothing'
        : actionLabel(a);
    return `${k?.label ?? idx}${layer === 'fn' ? ' with Fn' : ''} currently does: ${shown}`;
  }
}
