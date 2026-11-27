import { backupFileName, makeBackup, parseBackup } from './backup';
import { HeKeyboard, type LogEntry } from './hid';
import {
  applyProfileColors,
  applyProfileRT,
  deleteProfile,
  listProfiles,
  makeProfile,
  parseProfile,
  profileFileName,
  storeProfile,
  type ProfileFile,
} from './profile';
import {
  FN_KEY_INDEX,
  MODIFIERS,
  PICKER_GROUPS,
  actionLabel,
  decodeKeyEntry,
  defaultAction,
  isRemapped,
  setKeyEntry,
  validateKeymapWrite,
  type KeyAction,
} from './keymap';
import { KEYS, LAYOUT_HEIGHT, LAYOUT_WIDTH } from './layout';
import {
  CUSTOM_EFFECT,
  EFFECTS,
  WRITABLE_EFFECTS,
  cssColor,
  decodeKeyColor,
  decodeLighting,
  effectName,
  encodeKeyColors,
  encodeLighting,
  lightingFromBackup,
  mergeKnownLighting,
  sameLighting,
  sameKeyColors,
  sameReportedLighting,
  setKeyColor,
  validateKeyColorWrite,
  validateLighting,
  type LightingState,
} from './lighting';
import {
  Cmd,
  MODELS,
  PollingRate,
  RtFlag,
  TABLE_SIZE,
  decodeDeviceInfo,
  decodeRT,
  decodeSettings,
  rawToMm,
  rtEnabled,
  setKeyRT,
  toHex,
  validateRTWrite,
  type KeyRT,
  type ModelLimits,
} from './protocol';

// ------------------------------------------------------------------ state

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let model: ModelLimits = MODELS[0x8030];
/** Working copy of the RT table (what the UI shows and what Write sends). */
let rt = defaultTable();
/** Snapshot the working copy is compared against for the "changed" markers. */
let baseline = rt.slice();
/** True once the RT table was read from the board in this session (required for real writes). */
let rtFromBoard = false;
let busy = false;
let confirmedRealWrite = false;
/** Firmware string from the last device-info read (stored in backups). */
let boardFirmware = '';
/** A backup of this connection's board RT table was saved. Real writes need it. */
let backupSaved = false;
const selected = new Set<number>();

/** Which table the keyboard drawing shows. Only 'perf' is editable (Phase 3 increment 1 is read-only). */
type View = 'perf' | 'keymap' | 'fn' | 'lighting';
let view: View = 'perf';
/** Read-only tables from the board (null until read). */
const boardTables: { keymap: Uint8Array | null; fn: Uint8Array | null; lighting: Uint8Array | null; colors: Uint8Array | null } = {
  keymap: null,
  fn: null,
  lighting: null,
  colors: null,
};
/** Working copies of the two keymap layers (what the editor shows and Write sends). */
const kmWork: { keymap: Uint8Array | null; fn: Uint8Array | null } = { keymap: null, fn: null };
type Layer = 'keymap' | 'fn';
/** Working copy of the lighting effect (decoded); compared with the board by fields, not bytes. */
let lightWork: LightingState | null = null;
/** Working copy of the per-key colour table (512-byte read layout). This table reads back truthfully [HW]. */
let colorWork: Uint8Array | null = null;
function kcDirty(idx: number): boolean {
  const a = colorWork;
  const b = boardTables.colors;
  if (!a || !b) return false;
  return [1, 2, 3].some((i) => a[idx * 4 + i] !== b[idx * 4 + i]);
}
const hasRgb = (t: Uint8Array | null) => !!t && KEYS.some((k) => t[k.idx * 4 + 1] || t[k.idx * 4 + 2] || t[k.idx * 4 + 3]);
/** Effect to restore when lighting is switched back on. */
let lastEffect = 0x01;
/**
 * Last lighting this driver wrote to this keyboard, remembered in the browser per PID: the board never
 * reports colour/rainbow truthfully [HW], so this is the only trustworthy source for them.
 */
let lastWrittenLight: LightingState | null = null;
/** True once colour/rainbow are known: remembered from an earlier write, or set by the user now. */
let colorKnown = false;
const lightStoreKey = () => `ato87.lastLight.${kb.productId ?? 'none'}`;
function loadRememberedLight(): void {
  try {
    const v = JSON.parse(localStorage.getItem(lightStoreKey()) ?? 'null') as LightingState | null;
    lastWrittenLight = v && typeof v.r === 'number' && typeof v.rainbow === 'number' ? v : null;
  } catch {
    lastWrittenLight = null;
  }
  colorKnown = !!lastWrittenLight;
}
function rememberLight(l: LightingState): void {
  lastWrittenLight = { ...l };
  colorKnown = true;
  try {
    localStorage.setItem(lightStoreKey(), JSON.stringify(lastWrittenLight));
  } catch {
    /* storage unavailable: still known for this session */
  }
}
/** Board lighting as best known: the read, with colour/rainbow from our last write in this session. */
const boardLighting = (): LightingState | null =>
  boardTables.lighting ? mergeKnownLighting(decodeLighting(boardTables.lighting), lastWrittenLight) : null;
const lightDirty = (): boolean => {
  const b = boardLighting();
  return !!lightWork && !!b && !sameLighting(lightWork, b);
};
const VALID_KEY_INDEXES: ReadonlySet<number> = new Set(KEYS.map((k) => k.idx));

function kmDirty(layer: Layer, idx: number): boolean {
  const a = kmWork[layer];
  const b = boardTables[layer];
  if (!a || !b) return false;
  for (let i = idx * 4; i < idx * 4 + 4; i++) if (a[i] !== b[i]) return true;
  return false;
}
const tableChanged = (a: Uint8Array | null, b: Uint8Array | null) => !!a && !!b && a.some((x, i) => x !== b[i]);

const log: LogEntry[] = [];
const kb = new HeKeyboard(addLog);

function defaultTable(): Uint8Array {
  const t = new Uint8Array(TABLE_SIZE[Cmd.ReadRT]);
  for (const k of KEYS) {
    setKeyRT(t, k.idx, { switchType: 0, flags: 0, actuation: model?.defaultActuation ?? 120, press: 0, release: 0 });
  }
  return t;
}

// ------------------------------------------------------------------ board rendering

const board = $('board');
const keyEls = new Map<number, HTMLDivElement>();
board.style.setProperty('--w', String(LAYOUT_WIDTH));
board.style.setProperty('--h', String(LAYOUT_HEIGHT));

for (const k of KEYS) {
  const el = document.createElement('div');
  el.className = 'key';
  el.style.setProperty('--x', String(k.x));
  el.style.setProperty('--y', String(k.y));
  el.style.setProperty('--kw', String(k.w));
  el.dataset.idx = String(k.idx);
  el.innerHTML = '<span class="lbl"></span><span class="act"></span><span class="rt"></span>';
  (el.querySelector('.lbl') as HTMLElement).textContent = k.label;
  board.appendChild(el);
  keyEls.set(k.idx, el);
}

// Selection: click = only this key, ctrl/meta/shift-click = toggle, drag = paint.
let painting: null | boolean = null;
board.addEventListener('mousedown', (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('.key');
  if (!el) return;
  e.preventDefault();
  const idx = Number(el.dataset.idx);
  if (e.ctrlKey || e.metaKey || e.shiftKey) {
    painting = !selected.has(idx);
  } else {
    selected.clear();
    painting = true;
  }
  painting ? selected.add(idx) : selected.delete(idx);
  render();
});
board.addEventListener('mouseover', (e) => {
  if (painting === null) return;
  const el = (e.target as HTMLElement).closest<HTMLElement>('.key');
  if (!el) return;
  const idx = Number(el.dataset.idx);
  painting ? selected.add(idx) : selected.delete(idx);
  render();
});
window.addEventListener('mouseup', () => (painting = null));
$('btn-all').onclick = () => {
  KEYS.forEach((k) => selected.add(k.idx));
  render();
};
$('btn-none').onclick = () => {
  selected.clear();
  render();
};

function isDirty(idx: number): boolean {
  const o = idx * 8;
  for (let i = o; i < o + 8; i++) if (rt[i] !== baseline[i]) return true;
  return false;
}

function renderBoard(): void {
  document.body.dataset.view = view;
  document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  if (view !== 'perf') {
    renderReadOnlyView();
    return;
  }
  for (const k of KEYS) {
    const el = keyEls.get(k.idx)!;
    el.style.background = '';
    el.classList.remove('remapped', 'lit', 'ro', 'factory');
    const r = decodeRT(rt, k.idx);
    const act = r.actuation || model.defaultActuation;
    (el.querySelector('.act') as HTMLElement).textContent = rawToMm(act);
    (el.querySelector('.rt') as HTMLElement).textContent = rtEnabled(r)
      ? `↓${rawToMm(r.press).slice(1)} ↑${rawToMm(r.release).slice(1)}${r.flags & RtFlag.FullTravel ? ' ∞' : ''}`
      : '';
    // Shallow actuation = warm colour, deep = cool.
    const t = Math.min(1, act / model.trip);
    el.style.setProperty('--hue', String(Math.round(20 + t * 200)));
    el.classList.toggle('selected', selected.has(k.idx));
    el.classList.toggle('rt-on', rtEnabled(r));
    el.classList.toggle('dirty', isDirty(k.idx));
    el.title = `#${k.idx} ${k.label}\nactuation ${rawToMm(act)} mm${r.actuation ? '' : ' (0 = firmware default)'}\n` +
      (rtEnabled(r) ? `RT press ${rawToMm(r.press)} / release ${rawToMm(r.release)} mm` : 'RT off') +
      `\nraw: ${toHex(rt.subarray(k.idx * 8, k.idx * 8 + 8))}`;
  }
  $('source').textContent = rtFromBoard
    ? `Showing values read from the board (${model.name})`
    : 'Not read from a board. Showing defaults (1.20 mm, RT off) for dry-run practice.';
}

/** Keymap (base / Fn) and lighting views: read-only, straight from the board's tables. */
function renderReadOnlyView(): void {
  const table = view === 'keymap' ? kmWork.keymap : view === 'fn' ? kmWork.fn : colorWork;
  const colorsAllZero = !hasRgb(colorWork);
  for (const k of KEYS) {
    const el = keyEls.get(k.idx)!;
    const actEl = el.querySelector('.act') as HTMLElement;
    const rtEl = el.querySelector('.rt') as HTMLElement;
    el.classList.toggle('selected', selected.has(k.idx));
    el.classList.remove('dirty', 'rt-on', 'remapped', 'lit', 'factory');
    el.classList.add('ro');
    el.style.background = '';
    if (!table) {
      actEl.textContent = '…';
      rtEl.textContent = '';
      el.title = `#${k.idx} ${k.label}
not read yet`;
      continue;
    }
    if (view === 'lighting') {
      const c = decodeKeyColor(table, k.idx);
      actEl.textContent = '';
      rtEl.textContent = '';
      el.classList.toggle('dirty', kcDirty(k.idx));
      if (colorsAllZero) {
        // Nothing stored: don't pretend the keys are black.
        el.title = `#${k.idx} ${k.label}
no custom colour stored`;
        continue;
      }
      el.classList.add('lit');
      el.style.background = cssColor(c);
      if (!c.r && !c.g && !c.b) el.classList.add('unlit');
      el.title = `#${k.idx} ${k.label}
stored colour rgb(${c.r}, ${c.g}, ${c.b})
raw: ${toHex(table.subarray(k.idx * 4, k.idx * 4 + 4))}`;
      continue;
    }
    const a = decodeKeyEntry(table, k.idx);
    const remapped = view === 'keymap' ? isRemapped(k.idx, a) : a.kind !== 'default';
    if (a.kind === 'default') {
      // Type 0 = no override stored [HW]: base layer → the printed key; Fn layer → nothing.
      const d = view === 'keymap' ? defaultAction(k.idx) : null;
      actEl.textContent = d ? actionLabel(d) : view === 'keymap' && k.label === 'Fn' ? 'Fn' : '';
      rtEl.textContent = view === 'keymap' ? 'default' : '';
      el.classList.add('factory');
    } else {
      actEl.textContent = actionLabel(a);
      rtEl.textContent = remapped ? (view === 'keymap' ? 'remapped' : 'Fn layer') : '';
    }
    el.classList.toggle('remapped', remapped);
    el.classList.toggle('dirty', kmDirty(view === 'keymap' ? 'keymap' : 'fn', k.idx));
    el.title = `#${k.idx} ${k.label}
${view === 'keymap' ? 'base layer' : 'Fn layer'}: ${actionLabel(a)}` +
      `
raw: ${toHex(table.subarray(k.idx * 4, k.idx * 4 + 4))}`;
  }
  const src = $('source');
  if (view === 'lighting') {
    const s = lightWork;
    if (!s) src.textContent = 'Lighting not read yet.';
    else {
      const caps = EFFECTS[s.effect];
      src.textContent =
        `Effect: ${effectName(s.effect)} · brightness ${s.brightness}/5` +
        (caps?.speed ? ` · speed ${s.speed}/5` : '') +
        (caps?.direction ? ` · direction ${s.direction}` : '') +
        (caps?.color
          ? colorKnown
            ? ` · colour rgb(${s.r}, ${s.g}, ${s.b})${s.rainbow ? ' (rainbow on)' : ''}`
            : ' · colour/rainbow unknown (the board does not report them)'
          : '') +
        (colorsAllZero
          ? ' · no per-key colours set (they are only shown in the Custom effect)'
          : ' · keys show the per-key colours (shown only in the Custom effect)');
    }
  } else {
    const overrides = table ? KEYS.filter((k) => decodeKeyEntry(table, k.idx).kind !== 'default').length : 0;
    src.textContent = table
      ? `${view === 'keymap' ? 'Base layer' : 'Fn layer (view-only: the ATO87 firmware ignores this table)'} keymap: ${overrides} key(s) with a stored ` +
        `${view === 'keymap' ? 'remap' : 'Fn function'}${overrides ? ', outlined in purple' : '; every key uses its factory function'}.`
      : 'Keymap not read yet. Connect and read from the board.';
  }
}

document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => {
  b.onclick = () => {
    view = b.dataset.view as View;
    render();
  };
});

// ------------------------------------------------------------------ controls

const act = $<HTMLInputElement>('act');
const rtOn = $<HTMLInputElement>('rt-on');
const rtSep = $<HTMLInputElement>('rt-sep');
const rtFull = $<HTMLInputElement>('rt-full');
const sens = $<HTMLInputElement>('sens');
const press = $<HTMLInputElement>('press');
const release = $<HTMLInputElement>('release');

function applyLimits(): void {
  act.min = '10';
  act.max = String(model.trip);
  act.step = '1';
  act.value = String(model.defaultActuation);
  for (const s of [sens, press, release]) {
    s.min = String(model.minSensitivity);
    s.max = String(model.maxSensitivity);
    s.step = '1';
    s.value = String(model.defaultSensitivity);
  }
}

function selectedRecords(): KeyRT[] {
  return [...selected].map((i) => decodeRT(rt, i));
}

/** Show "mixed" when the selection disagrees on a field. */
function common<T>(vals: T[]): T | undefined {
  return vals.every((v) => v === vals[0]) ? vals[0] : undefined;
}

function renderControls(): void {
  const recs = selectedRecords();
  $('sel-count').textContent = String(recs.length);
  ($('controls') as HTMLFieldSetElement).disabled = recs.length === 0 || busy;
  if (!recs.length) {
    for (const id of ['act-val', 'sens-val', 'press-val', 'release-val']) $(id).textContent = '';
    return;
  }
  const a = common(recs.map((r) => r.actuation || model.defaultActuation));
  const on = recs.map(rtEnabled);
  const p = common(recs.map((r) => r.press));
  const rl = common(recs.map((r) => r.release));
  const full = recs.map((r) => !!(r.flags & RtFlag.FullTravel));

  if (a !== undefined) act.value = String(a);
  $('act-val').textContent = a !== undefined ? `${rawToMm(a)} mm` : 'mixed';

  rtOn.checked = on.every(Boolean);
  rtOn.indeterminate = !common(on) && on.some(Boolean);
  rtFull.checked = full.every(Boolean);
  rtFull.indeterminate = common(full) === undefined;

  const anyOn = on.some(Boolean);
  $('rt-box').classList.toggle('off', !anyOn);
  if (p !== undefined && p > 0) press.value = sens.value = String(p);
  if (rl !== undefined && rl > 0) release.value = String(rl);
  const separate = rtSep.checked || (p !== undefined && rl !== undefined && p !== rl) || p === undefined || rl === undefined;
  rtSep.checked = separate;
  $('row-both').hidden = separate;
  $('row-press').hidden = !separate;
  $('row-release').hidden = !separate;
  const fmt = (v: number | undefined) => (v === undefined ? 'mixed' : v === 0 ? 'off' : `${rawToMm(v)} mm`);
  $('sens-val').textContent = fmt(p === rl ? p : undefined);
  $('press-val').textContent = fmt(p);
  $('release-val').textContent = fmt(rl);
  $('rt-warn').hidden = !recs.some((r) => rtEnabled(r) && (r.press < 5 || r.release < 5));
}

/** Change one aspect of every selected key, leaving its other fields alone. */
function edit(fn: (r: KeyRT) => void): void {
  for (const idx of selected) {
    const r = decodeRT(rt, idx);
    fn(r);
    setKeyRT(rt, idx, r);
  }
  render();
}

act.oninput = () => edit((r) => (r.actuation = Number(act.value)));
rtOn.onchange = () =>
  edit((r) => {
    if (!rtOn.checked) {
      r.press = r.release = 0;
      r.flags &= ~RtFlag.FullTravel;
    } else if (!rtEnabled(r)) {
      // Turning RT on starts from the model default, like the official site.
      r.press = r.release = model.defaultSensitivity;
    }
  });
rtSep.onchange = () => {
  if (!rtSep.checked) edit((r) => rtEnabled(r) && (r.release = r.press));
  else render();
};
sens.oninput = () => edit((r) => rtEnabled(r) && (r.press = r.release = Number(sens.value)));
press.oninput = () => edit((r) => rtEnabled(r) && (r.press = Number(press.value)));
release.oninput = () => edit((r) => rtEnabled(r) && (r.release = Number(release.value)));
rtFull.onchange = () =>
  edit((r) => {
    if (!rtEnabled(r)) return;
    r.flags = rtFull.checked ? r.flags | RtFlag.FullTravel : r.flags & ~RtFlag.FullTravel;
  });

// ------------------------------------------------------------------ connection / IO

const dry = $<HTMLInputElement>('chk-dry');

/** Probe-only = connected to something that is not a confirmed ATO87: dry-run is forced on. */
function enforceProbeOnly(): void {
  const probeOnly = kb.connected && !kb.knownBoard;
  if (probeOnly && !kb.dryRun) {
    kb.dryRun = true;
    addLog({ time: Date.now(), kind: 'info', text: 'probe-only connection: dry-run forced ON' });
  }
  dry.checked = kb.dryRun;
  dry.disabled = probeOnly;
  const mode = dry.parentElement as HTMLElement;
  mode.title = probeOnly
    ? `Probe-only: "${kb.device?.productName}" (PID 0x${kb.productId?.toString(16)}) is not a confirmed ATO87, so writes are disabled.`
    : 'Dry-run: reads go to the board, writes are only logged';
}

function renderTop(): void {
  enforceProbeOnly();
  const c = kb.connected;
  $('btn-connect').hidden = c;
  $('btn-disconnect').hidden = !c;
  ($('btn-read') as HTMLButtonElement).disabled = !c || busy;
  ($('btn-reset') as HTMLButtonElement).disabled = busy || (!kb.dryRun && !kb.writesAllowed);
  const status = $('status');
  status.textContent = busy
    ? 'working…'
    : c
      ? `connected · ${kb.knownBoard ? model.name : 'probe-only'}`
      : 'disconnected';
  status.className = `pill ${c ? 'ok' : ''} ${busy ? 'busy' : ''}`;
  document.body.classList.toggle('live', !kb.dryRun);

  const rtD = KEYS.filter((k) => isDirty(k.idx)).length;
  const kmD = KEYS.filter((k) => kmDirty('keymap', k.idx)).length;
  const fnD = KEYS.filter((k) => kmDirty('fn', k.idx)).length;
  const kcD = KEYS.filter((k) => kcDirty(k.idx)).length;
  const parts = [rtD && `${rtD} RT`, kmD && `${kmD} keymap`, fnD && `${fnD} Fn-layer`, kcD && `${kcD} key colour`, lightDirty() && 'lighting'].filter(Boolean);
  $('dirty-info').textContent = parts.length ? `Pending: ${parts.join(', ')} change(s), not written.` : 'No pending changes.';
  ($('btn-revert') as HTMLButtonElement).disabled = !parts.length || busy;
  const w = $<HTMLButtonElement>('btn-write');
  w.textContent = kb.dryRun ? 'Log write (dry-run)' : 'Write changes';
  w.disabled = busy || (!kb.dryRun && (!kb.writesAllowed || !rtFromBoard || !backupSaved));
  w.title = kb.dryRun
    ? ''
    : !rtFromBoard
      ? 'Read the RT table from the board first (read-modify-write).'
      : !backupSaved
        ? 'Save a backup first (Backup → Save backup).'
        : '';
  const save = $<HTMLButtonElement>('btn-backup-save');
  save.disabled = busy || !rtFromBoard;
  save.title = rtFromBoard ? 'Download every table exactly as read from the board' : 'Read from the board first';
  ($('btn-backup-load') as HTMLButtonElement).disabled = busy;
  renderStats();
}

function renderStats(): void {
  const s = kb.stats;
  $('stats').textContent = s.requests || s.timeouts
    ? `${s.requests} replies · avg ${s.avgLatencyMs.toFixed(1)} ms · last ${s.lastLatencyMs.toFixed(1)} ms · ${s.timeouts} timeouts`
    : '';
}

function render(): void {
  renderBoard();
  renderControls();
  renderAssign();
  renderLightEditor();
  renderPaint();
  renderProfiles();
  renderTop();
}

function banner(msg: string, kind: 'error' | 'info' = 'error'): void {
  const b = $('banner');
  b.textContent = msg;
  b.className = `banner ${kind}`;
  b.hidden = !msg;
}

async function withBusy(fn: () => Promise<void>): Promise<void> {
  busy = true;
  banner('');
  render();
  try {
    await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    addLog({ time: Date.now(), kind: 'error', text: msg });
    banner(msg);
  } finally {
    busy = false;
    render();
  }
}

async function readAll(): Promise<void> {
  const infoTable = await kb.readTable(Cmd.ReadDeviceInfo);
  const info = decodeDeviceInfo(infoTable);
  boardFirmware = info.firmware;
  // The board's own VID/PID, little-endian at table offsets 4–5 and 6–7 [HW].
  const vidEcho = infoTable[4] | (infoTable[5] << 8);
  const pidEcho = infoTable[6] | (infoTable[7] << 8);
  const settingsTable = await kb.readTable(Cmd.ReadSettings);
  const settings = decodeSettings(settingsTable);
  rt = await kb.readTable(Cmd.ReadRT);
  // Phase 3 tables (read-only). A failure here must not lose the RT data above.
  try {
    boardTables.keymap = await kb.readTable(Cmd.ReadKeymap);
    boardTables.fn = await kb.readTable(Cmd.ReadFnKeymap);
    boardTables.lighting = await kb.readTable(Cmd.ReadLighting);
    boardTables.colors = await kb.readTable(Cmd.ReadKeyColors);
  } catch (err) {
    addLog({ time: Date.now(), kind: 'error', text: `keymap/lighting read failed: ${err instanceof Error ? err.message : String(err)}` });
  }
  kmWork.keymap = boardTables.keymap?.slice() ?? null;
  kmWork.fn = boardTables.fn?.slice() ?? null;
  lightWork = boardLighting();
  if (lightWork?.effect) lastEffect = lightWork.effect;
  colorWork = boardTables.colors?.slice() ?? null;
  baseline = rt.slice();
  rtFromBoard = true;
  const dl = $('info');
  dl.replaceChildren();
  const rows: Array<[string, string]> = [
    ['Model', model.name],
    [
      'VID/PID echo',
      `0x${vidEcho.toString(16).padStart(4, '0')} / 0x${pidEcho.toString(16).padStart(4, '0')}` +
        (vidEcho === kb.device?.vendorId && pidEcho === kb.device?.productId ? ' ✔ matches USB' : ' ✘ differs from USB'),
    ],
    ['Firmware', info.firmware],
    ['Switch model id (unverified)', String(info.switchModel)],
    ['Device info raw', toHex(infoTable)],
    [
      'Polling rate',
      PollingRate[settings.pollingRate] ??
        `unknown code ${settings.pollingRate}` +
          (settingsTable.every((b) => b === 0) ? ' (settings table read back all zeros)' : ''),
    ],
    ['Top dead zone (raw)', String(settings.topDeadZone)],
    ['Bottom dead zone (raw)', String(settings.bottomDeadZone)],
    ['Stability mode', settings.stability ? 'on' : 'off'],
    ['Adaptive calibration', settings.autoCalibration ? 'on' : 'off'],
    ['Single-key wakeup', settings.singleKeyWakeup ? 'on' : 'off'],
    ['Sleep timer (raw)', String(settings.sleepTimer)],
  ];
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.append(dt, dd);
  }
}

function onConnected(): void {
  loadRememberedLight();
  backupSaved = false; // a backup is required per connection
  $('backup-info').textContent = "Real writes are locked until you save a backup of the board.";
  const pid = kb.productId;
  if (pid !== null && MODELS[pid]) model = MODELS[pid];
  applyLimits();
  void withBusy(readAll).then(() => {
    // withBusy clears the banner, so the probe-only notice goes up after the read.
    if (kb.connected && !kb.knownBoard && $('banner').hidden) {
      banner(
        `Probe-only: "${kb.device?.productName}" (PID 0x${pid?.toString(16)}) is not a confirmed ATO87. ` +
          'Reads work, writes are disabled' +
          (pid !== null && !MODELS[pid] ? ', and ATO87 0x8030 limits are shown.' : '.'),
        'info',
      );
    }
  });
}

$('btn-connect').onclick = () =>
  withBusy(async () => {
    await kb.connect();
  }).then(() => kb.connected && onConnected());
$('btn-disconnect').onclick = () => withBusy(() => kb.disconnect());
$('btn-read').onclick = () => withBusy(readAll);

dry.onchange = () => {
  if (!dry.checked) {
    const ok = confirm(
      'Leave dry-run? Writes will be SENT to the keyboard.\n\n' +
        'Recovery if something goes wrong: this page\'s "Factory reset", or the official site ' +
        '(vter.driveall.cn) → Reset.',
    );
    if (!ok) {
      dry.checked = true;
      return;
    }
  }
  kb.dryRun = dry.checked;
  addLog({ time: Date.now(), kind: 'info', text: kb.dryRun ? 'dry-run ON' : 'dry-run OFF: writes will be sent' });
  render();
};

$('btn-revert').onclick = () => {
  rt = baseline.slice();
  kmWork.keymap = boardTables.keymap?.slice() ?? null;
  kmWork.fn = boardTables.fn?.slice() ?? null;
  lightWork = boardLighting();
  colorWork = boardTables.colors?.slice() ?? null;
  render();
};

interface WriteJob {
  name: string;
  problems: string[];
  /** Copy of exactly what is sent, for the read-back comparison. */
  sent: Uint8Array;
  write: () => Promise<void>;
  /** After readAll(): what the board holds now. */
  readBack: () => Uint8Array | null;
  /** Custom read-back check (lighting compares decoded fields). */
  verify?: () => boolean;
}

/** Every changed table; with no changes, the current tab's table unchanged (a no-op write). */
function plannedWrites(): WriteJob[] {
  const jobs: WriteJob[] = [];
  const rtJob = (): WriteJob => {
    const sent = rt.slice();
    return { name: 'RT', problems: validateRTWrite(baseline, sent, model), sent, write: () => kb.writeRT(sent), readBack: () => rt };
  };
  const kmJob = (layer: Layer): WriteJob | null => {
    const work = kmWork[layer];
    const board = boardTables[layer];
    if (!work || !board) return null;
    const sent = work.slice();
    const l = layer === 'keymap' ? 'base' : 'fn';
    return {
      name: layer === 'keymap' ? 'keymap (base)' : 'keymap (Fn)',
      problems: validateKeymapWrite(board, sent, l, VALID_KEY_INDEXES),
      sent,
      write: () => kb.writeKeymap(l, sent),
      readBack: () => boardTables[layer],
    };
  };
  if (tableChanged(rt, baseline)) jobs.push(rtJob());
  // Only the base layer is writable: the Fn-layer table is ignored by the ATO87 firmware [HW].
  if (tableChanged(kmWork.keymap, boardTables.keymap)) {
    const j = kmJob('keymap');
    if (j) jobs.push(j);
  }
  const lightJob = (): WriteJob | null => {
    if (!lightWork || !boardTables.lighting) return null;
    const state = { ...lightWork };
    const sent = encodeLighting(state);
    return {
      name: 'lighting',
      problems: [
        ...validateLighting(state),
        ...(colorKnown ? [] : ['colour/rainbow are unknown (the board does not report them): set the colour and the rainbow switch first']),
      ],
      sent,
      write: async () => {
        await kb.writeLighting(sent);
        if (!kb.dryRun) rememberLight(state);
      },
      readBack: () => boardTables.lighting,
      // Only the fields the board reports can be verified by reading [HW].
      verify: () => !!boardTables.lighting && sameReportedLighting(decodeLighting(boardTables.lighting), state),
    };
  };
  // Per-key colours go before the effect, so switching to Custom shows the finished colours.
  if (colorWork && boardTables.colors && KEYS.some((k) => kcDirty(k.idx))) {
    const before = boardTables.colors;
    const work = colorWork.slice();
    const sent = encodeKeyColors(work);
    jobs.push({
      name: 'key colours',
      problems: validateKeyColorWrite(before, work, VALID_KEY_INDEXES),
      sent,
      write: () => kb.writeKeyColors(sent),
      readBack: () => boardTables.colors,
      verify: () => !!boardTables.colors && sameKeyColors(boardTables.colors, work),
    });
  }
  if (lightDirty()) {
    const j = lightJob();
    if (j) jobs.push(j);
  }
  if (!jobs.length) {
    const j = view === 'perf' ? rtJob() : view === 'keymap' ? kmJob('keymap') : view === 'lighting' ? lightJob() : null;
    if (j) jobs.push(j);
  }
  return jobs;
}

$('btn-write').onclick = () =>
  withBusy(async () => {
    // Validate everything against the last read before anything is sent.
    const jobs = plannedWrites();
    if (!jobs.length) throw new Error('Nothing to write in this view.');
    const problems = jobs.flatMap((j) => j.problems.map((p) => `${j.name}: ${p}`));
    if (problems.length) {
      throw new Error(`Write refused (${problems.length} problem(s)): ${problems.slice(0, 3).join('; ')}`);
    }
    if (!kb.dryRun) {
      if (!kb.writesAllowed) throw new Error('Writes are disabled on this connection (probe-only).');
      if (!backupSaved) throw new Error('Save a backup first (Backup → Save backup).');
      if (!rtFromBoard) throw new Error('Read from the board before writing.');
      if (!confirmedRealWrite) {
        const ok = confirm(
          `First real write this session: ${jobs.map((j) => j.name).join(' + ')}.\n\n` +
            'To undo: Load backup… → Write, or the official site → Reset.\n\nContinue?',
        );
        if (!ok) return;
        confirmedRealWrite = true;
      }
    }
    for (const j of jobs) await j.write();
    if (!kb.dryRun) {
      // Read everything back and compare with exactly what was sent.
      await readAll();
      const bad = jobs.filter((j) => {
        if (j.verify) return !j.verify();
        const now = j.readBack();
        return !now || now.some((b, i) => b !== j.sent[i]);
      });
      if (bad.length) banner(`Read-back differs for: ${bad.map((j) => j.name).join(', ')}. Check the log.`);
      else
        banner(
          `Written and verified by read-back: ${jobs.map((j) => j.name).join(' + ')}.` +
            (jobs.some((j) => j.name === 'lighting')
              ? ' Note: the board does not report colour/rainbow back, so check those on the keyboard itself.'
              : ''),
          'info',
        );
    } else {
      banner(`Dry-run: ${jobs.map((j) => j.name).join(' + ')} logged below, nothing sent.`, 'info');
    }
  });

$('btn-reset').onclick = () =>
  withBusy(async () => {
    const typed = prompt('Type RESET to factory-reset the keyboard (all settings except calibration).');
    if (typed !== 'RESET') return;
    await kb.factoryReset();
    if (!kb.dryRun && kb.connected) await readAll();
  });

// ------------------------------------------------------------------ backup / restore

$('btn-backup-save').onclick = () =>
  withBusy(async () => {
    if (!rtFromBoard || !kb.device) throw new Error('Read from the board first.');
    // Back up what the board holds (the last read), not the edited working copy.
    const t = boardTables;
    const file = await makeBackup(
      {
        rt: baseline,
        ...(t.keymap && { keymap: t.keymap }),
        ...(t.fn && { fn: t.fn }),
        ...(t.lighting && { lighting: t.lighting }),
        ...(t.colors && { colors: t.colors }),
      },
      {
      vendorId: kb.device.vendorId,
      productId: kb.device.productId,
      productName: kb.device.productName,
        firmware: boardFirmware,
      },
    );
    const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = backupFileName(file);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    backupSaved = true;
    $('backup-info').textContent = `Saved ${a.download} (SHA-256 ${file.sha256.slice(0, 12)}…). Tables: ${Object.keys(file.tables).join(', ')}. Real writes unlocked.`;
    addLog({ time: Date.now(), kind: 'info', text: `backup saved: ${a.download} sha256 ${file.sha256}` });
  });

const fileInput = $<HTMLInputElement>('file-backup');
$('btn-backup-load').onclick = () => fileInput.click();
fileInput.onchange = () =>
  withBusy(async () => {
    const f = fileInput.files?.[0];
    fileInput.value = '';
    if (!f) return;
    const { tables, meta } = await parseBackup(await f.text());
    if (kb.connected && meta.productId !== kb.productId) {
      throw new Error(
        `This backup is from PID 0x${meta.productId.toString(16)}, but the connected board is 0x${kb.productId?.toString(16)}.`,
      );
    }
    rt = tables.rt.slice();
    if (tables.keymap) kmWork.keymap = tables.keymap.slice();
    if (tables.fn) kmWork.fn = tables.fn.slice();
    // Colour/rainbow are never taken from a backup: the board reports them stale [HW].
    if (tables.lighting) lightWork = lightingFromBackup(decodeLighting(tables.lighting), lightWork);
    // Per-key colours read back truthfully [HW], so the backup's copy is trustworthy.
    if (tables.colors) colorWork = tables.colors.slice();
    if (!rtFromBoard) {
      // Not connected: just view it (nothing to compare against or write to).
      baseline = tables.rt.slice();
      boardTables.keymap = tables.keymap?.slice() ?? boardTables.keymap;
      boardTables.fn = tables.fn?.slice() ?? boardTables.fn;
      boardTables.lighting = tables.lighting?.slice() ?? boardTables.lighting;
      boardTables.colors = tables.colors?.slice() ?? boardTables.colors;
      colorWork = boardTables.colors?.slice() ?? null;
      banner(`Viewing backup from ${meta.createdAt} (not connected, nothing will be written).`, 'info');
    } else {
      const n = (f: (i: number) => boolean) => KEYS.filter((k) => f(k.idx)).length;
      banner(
        `Backup v${meta.version} from ${meta.createdAt} loaded into the editor: ${n(isDirty)} RT, ` +
          `${n((i) => kmDirty('keymap', i))} keymap and ${n((i) => kmDirty('fn', i))} Fn-layer key(s) differ from the board ` +
          '(dashed outline)' + (lightDirty() ? ', and the lighting effect differs' : '') +
          '. Lighting colour/rainbow are kept as they are (the board does not report them, so backups cannot hold them). ' +
          'Nothing has been sent. Click Write to restore.',
        'info',
      );
    }
    addLog({ time: Date.now(), kind: 'info', text: `backup loaded: ${f.name} (${meta.productName}, fw ${meta.firmware}, ${meta.createdAt})` });
  });

// ------------------------------------------------------------------ keymap assign panel

const assignSel = $<HTMLSelectElement>('assign-key');
for (const g of PICKER_GROUPS) {
  const og = document.createElement('optgroup');
  og.label = g.group;
  g.items.forEach((it, i) => {
    const o = document.createElement('option');
    o.value = `${g.group}|${i}`;
    o.textContent = it.label;
    og.appendChild(o);
  });
  assignSel.appendChild(og);
}
const modBoxes = MODIFIERS.map((m) => {
  const label = document.createElement('label');
  label.className = 'check';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  label.append(cb, ` ${m}`);
  $('assign-mods').appendChild(label);
  return cb;
});

const editLayer = (): Layer | null => (view === 'keymap' ? view : null);

/** Selected keys that may be edited on this layer (never the Fn key on the base layer). */
function assignTargets(): number[] {
  const layer = editLayer();
  return [...selected].filter((i) => !(layer === 'keymap' && i === FN_KEY_INDEX));
}

function pickedAction(): KeyAction {
  const [g, i] = assignSel.value.split('|');
  const a = PICKER_GROUPS.find((x) => x.group === g)!.items[Number(i)].action;
  if (a.kind !== 'key') return a;
  let mods = a.mods;
  modBoxes.forEach((cb, bit) => cb.checked && (mods |= 1 << bit));
  return { kind: 'key', mods, usage: a.usage };
}

function renderAssign(): void {
  const layer = editLayer();
  if (!layer) return;
  const table = kmWork[layer];
  const targets = assignTargets();
  $('assign-count').textContent = String(selected.size);
  const media = assignSel.value.startsWith('Media|');
  modBoxes.forEach((cb) => (cb.disabled = media));
  ($('btn-assign') as HTMLButtonElement).disabled = busy || !table || !targets.length;
  const reset = $<HTMLButtonElement>('btn-assign-default');
  reset.disabled = busy || !table || !targets.length;
  reset.textContent = layer === 'keymap' ? 'Reset to default' : 'Clear Fn function';
  const note = $('assign-note');
  note.hidden = !(layer === 'keymap' && selected.has(FN_KEY_INDEX));
  note.textContent = 'The Fn key itself cannot be remapped on the base layer (you would lose the Fn layer).';
  const cur = $('assign-current');
  if (!table) cur.textContent = 'Read from the board first.';
  else if (selected.size === 1) {
    const idx = [...selected][0];
    const k = KEYS.find((x) => x.idx === idx);
    const a = decodeKeyEntry(table, idx);
    const factory = defaultAction(idx);
    const shown = a.kind === 'default' ? (layer === 'keymap' ? `${factory ? actionLabel(factory) : k?.label} (default)` : 'nothing') : actionLabel(a);
    cur.textContent = `${k?.label ?? idx}${layer === 'fn' ? ' with Fn' : ''} currently does: ${shown}`;
  } else cur.textContent = selected.size ? `${selected.size} keys selected.` : 'Select one or more keys on the drawing.';
}

assignSel.onchange = renderAssign;
$('btn-assign').onclick = () => {
  const layer = editLayer();
  const table = layer && kmWork[layer];
  if (!layer || !table) return;
  const a = pickedAction();
  for (const idx of assignTargets()) {
    // On the base layer, assigning a key its own factory function stores "default" (type 0), like the firmware.
    const d = layer === 'keymap' ? defaultAction(idx) : null;
    setKeyEntry(table, idx, d && JSON.stringify(d) === JSON.stringify(a) ? { kind: 'default' } : a);
  }
  render();
};
$('btn-assign-default').onclick = () => {
  const layer = editLayer();
  const table = layer && kmWork[layer];
  if (!layer || !table) return;
  for (const idx of assignTargets()) setKeyEntry(table, idx, { kind: 'default' });
  render();
};

// ------------------------------------------------------------------ lighting editor

const lOn = $<HTMLInputElement>('light-on');
const lEffect = $<HTMLSelectElement>('light-effect');
const lColor = $<HTMLInputElement>('light-color');
const lRainbow = $<HTMLInputElement>('light-rainbow');
const lBright = $<HTMLInputElement>('light-bright');
const lSpeed = $<HTMLInputElement>('light-speed');
const lDir = $<HTMLSelectElement>('light-dir');
for (const id of WRITABLE_EFFECTS.filter((e) => e !== 0)) {
  const o = document.createElement('option');
  o.value = String(id);
  o.textContent = effectName(id);
  lEffect.appendChild(o);
}
const hex2c = (n: number) => n.toString(16).padStart(2, '0');

function renderLightEditor(): void {
  if (view !== 'lighting') return;
  const s = lightWork;
  ($('light-fields') as HTMLFieldSetElement).disabled = !s || busy;
  if (!s) {
    $('light-status').textContent = 'Read from the board first.';
    return;
  }
  const on = s.effect !== 0;
  const caps = EFFECTS[on ? s.effect : lastEffect];
  lOn.checked = on;
  lEffect.value = String(on ? s.effect : lastEffect);
  lEffect.disabled = !on;
  lColor.value = `#${hex2c(s.r)}${hex2c(s.g)}${hex2c(s.b)}`;
  lRainbow.checked = !!s.rainbow;
  lRainbow.indeterminate = !colorKnown;
  $('light-color-label').textContent = colorKnown ? 'Colour' : 'Colour (unknown: the board does not report it, please set it)';
  lBright.value = String(s.brightness);
  lSpeed.value = String(s.speed);
  lDir.value = String(s.direction);
  $('light-bright-val').textContent = `${s.brightness}/5`;
  $('light-speed-val').textContent = `${s.speed}/5`;
  $('row-light-color').hidden = !on || !caps?.color;
  $('row-light-speed').hidden = !on || !caps?.speed;
  $('row-light-dir').hidden = !on || !caps?.direction;
  $('row-light-bright').hidden = !on;
  lColor.disabled = !!s.rainbow;
  $('light-status').textContent = s.effect === 0x80
    ? 'The board is in Custom (per-key) mode; editing per-key colours is not supported yet. Pick another effect to change it.'
    : lightDirty()
      ? 'Changed, not written yet: click Write changes.'
      : 'Matches the board.';
  if (!colorKnown) {
    $('light-status').textContent +=
      ' Colour and rainbow are unknown: this board never reports them, and this browser has no record of them. ' +
      'Set the colour and tick or untick Rainbow to match your keyboard before writing lighting.';
  }
}

function editLight(fn: (s: LightingState) => void): void {
  if (!lightWork) return;
  fn(lightWork);
  if (lightWork.effect) lastEffect = lightWork.effect;
  render();
}

lOn.onchange = () => editLight((s) => (s.effect = lOn.checked ? lastEffect : 0));
lEffect.onchange = () => editLight((s) => (s.effect = Number(lEffect.value)));
lColor.oninput = () =>
  editLight((s) => {
    colorKnown = true;
    const v = lColor.value;
    s.r = parseInt(v.slice(1, 3), 16);
    s.g = parseInt(v.slice(3, 5), 16);
    s.b = parseInt(v.slice(5, 7), 16);
  });
lRainbow.onchange = () =>
  editLight((s) => {
    colorKnown = true;
    s.rainbow = lRainbow.checked ? 1 : 0;
  });
lBright.oninput = () => editLight((s) => (s.brightness = Number(lBright.value)));
lSpeed.oninput = () => editLight((s) => (s.speed = Number(lSpeed.value)));
lDir.onchange = () => editLight((s) => (s.direction = Number(lDir.value)));

// ------------------------------------------------------------------ per-key colour painting

const kcColor = $<HTMLInputElement>('kc-color');
function renderPaint(): void {
  if (view !== 'lighting') return;
  const can = !!colorWork && !busy;
  ($('btn-kc-paint') as HTMLButtonElement).disabled = !can || !selected.size;
  ($('btn-kc-clear') as HTMLButtonElement).disabled = !can || !selected.size;
  ($('btn-kc-custom') as HTMLButtonElement).disabled = !can || !lightWork || lightWork.effect === CUSTOM_EFFECT;
  $('kc-count').textContent = String(selected.size);
  $('kc-note').textContent = !colorWork
    ? 'Read from the board first.'
    : lightWork?.effect === CUSTOM_EFFECT
      ? 'The Custom effect is selected: the keyboard shows these colours.'
      : 'Per-key colours are only shown in the Custom effect. Paint, then "Use Custom effect", then Write.';
}
function paint(c: { r: number; g: number; b: number }): void {
  if (!colorWork) return;
  for (const idx of selected) setKeyColor(colorWork, idx, c);
  render();
}
$('btn-kc-paint').onclick = () => {
  const v = kcColor.value;
  paint({ r: parseInt(v.slice(1, 3), 16), g: parseInt(v.slice(3, 5), 16), b: parseInt(v.slice(5, 7), 16) });
};
$('btn-kc-clear').onclick = () => paint({ r: 0, g: 0, b: 0 });
$('btn-kc-custom').onclick = () => editLight((s) => (s.effect = CUSTOM_EFFECT));

// ------------------------------------------------------------------ profiles

/** Profiles are kept per keyboard PID (switch type / layout differ between models). */
const profilePid = (): number => kb.productId ?? (model === MODELS[0x8051] ? 0x8051 : 0x8030);

function download(name: string, data: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderProfiles(): void {
  const list = $('profile-list');
  const items = listProfiles(localStorage, profilePid());
  list.replaceChildren();
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No saved profiles yet.';
    list.appendChild(li);
  }
  for (const p of items) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'pname';
    name.textContent = p.name;
    name.title = p.name;
    const date = document.createElement('span');
    date.className = 'pdate';
    date.textContent = p.createdAt.slice(0, 10);
    const mk = (label: string, fn: () => void) => {
      const b = document.createElement('button');
      b.className = 'small';
      b.textContent = label;
      b.disabled = busy;
      b.onclick = fn;
      return b;
    };
    li.append(
      name,
      date,
      mk('Load', () => void withBusy(() => loadProfile(p))),
      mk('Export', () => download(profileFileName(p), p)),
      mk('Delete', () => {
        if (!confirm(`Delete the saved profile "${p.name}" from this browser? (The keyboard is not changed.)`)) return;
        deleteProfile(localStorage, profilePid(), p.name);
        render();
      }),
    );
    list.appendChild(li);
  }
  ($('btn-profile-save') as HTMLButtonElement).disabled = busy;
}

/** Fill the editor from a profile. Nothing is sent: Write does that, with every validator. */
async function loadProfile(file: ProfileFile): Promise<void> {
  const p = await parseProfile(JSON.stringify(file)); // re-check stored data too
  if (p.productId !== profilePid()) {
    throw new Error(`Profile "${p.name}" is for PID 0x${p.productId.toString(16)}, this keyboard is 0x${profilePid().toString(16)}.`);
  }
  rt = applyProfileRT(baseline, p.data.rt);
  if (!boardTables.keymap) boardTables.keymap = new Uint8Array(512); // offline: compare against "no remaps"
  kmWork.keymap = p.data.keymap.slice();
  if (p.data.keyColors) {
    if (!boardTables.colors) boardTables.colors = new Uint8Array(512);
    colorWork = applyProfileColors(p.data.keyColors);
  }
  if (p.data.lighting) {
    if (p.data.colorKnown) {
      lightWork = { ...p.data.lighting };
      colorKnown = true;
    } else {
      lightWork = lightingFromBackup(p.data.lighting, lightWork); // colour unknown in the profile: keep current
    }
  }
  const n = (f: (i: number) => boolean) => KEYS.filter((k) => f(k.idx)).length;
  banner(
    `Profile "${p.name}" loaded into the editor: ${n(isDirty)} RT, ${n((i) => kmDirty('keymap', i))} keymap and ` +
      `${n(kcDirty)} key-colour change(s)${lightDirty() ? ', lighting differs' : ''} compared with the board. ` +
      'Nothing has been sent. Click Write to apply.',
    'info',
  );
  addLog({ time: Date.now(), kind: 'info', text: `profile loaded into editor: ${p.name}` });
}

$('btn-profile-save').onclick = () =>
  withBusy(async () => {
    const name = ($('profile-name') as HTMLInputElement).value;
    const existing = listProfiles(localStorage, profilePid()).some((p) => p.name === name.trim());
    if (existing && !confirm(`Overwrite the saved profile "${name.trim()}"?`)) return;
    const f = await makeProfile(name, profilePid(), {
      rt,
      keymap: kmWork.keymap ?? new Uint8Array(512),
      ...(colorWork && { keyColors: colorWork }),
      ...(lightWork && { lighting: lightWork, colorKnown }),
    });
    storeProfile(localStorage, profilePid(), f);
    ($('profile-name') as HTMLInputElement).value = '';
    banner(
      `Saved profile "${f.name}" in this browser` +
        (lightWork && !colorKnown ? ' (lighting colour unknown, so it was not saved; loading keeps the current colour)' : '') + '.',
      'info',
    );
  });

const profileInput = $<HTMLInputElement>('file-profile');
$('btn-profile-import').onclick = () => profileInput.click();
profileInput.onchange = () =>
  withBusy(async () => {
    const f = profileInput.files?.[0];
    profileInput.value = '';
    if (!f) return;
    const text = await f.text();
    const p = await parseProfile(text);
    if (p.productId !== profilePid()) throw new Error(`This profile is for PID 0x${p.productId.toString(16)}, this keyboard is 0x${profilePid().toString(16)}.`);
    if (listProfiles(localStorage, profilePid()).some((x) => x.name === p.name) && !confirm(`A profile named "${p.name}" exists. Replace it?`)) return;
    storeProfile(localStorage, profilePid(), JSON.parse(text) as ProfileFile);
    banner(`Imported profile "${p.name}". Click Load to put it in the editor.`, 'info');
  });

// ------------------------------------------------------------------ packet log

const logEl = $('log');
const showRx = $<HTMLInputElement>('chk-rx');
const MAX_LOG = 3000;

function addLog(e: LogEntry): void {
  log.push(e);
  if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
  appendLogRow(e);
}

function appendLogRow(e: LogEntry): void {
  if (e.kind === 'rx' && !showRx.checked) return;
  const row = document.createElement('div');
  row.className = `row ${e.kind}`;
  const t = new Date(e.time);
  const ts = `${t.toLocaleTimeString([], { hour12: false })}.${String(t.getMilliseconds()).padStart(3, '0')}`;
  const head = document.createElement('div');
  head.className = 'head';
  head.textContent = `${ts}  ${e.kind.toUpperCase().padEnd(5)} ${e.text}`;
  row.appendChild(head);
  if (e.bytes) {
    const hex = document.createElement('code');
    hex.textContent = toHex(e.bytes, true);
    hex.title = toHex(e.bytes);
    row.appendChild(hex);
  }
  const stick = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 20;
  logEl.appendChild(row);
  while (logEl.childElementCount > MAX_LOG) logEl.firstElementChild?.remove();
  if (stick) logEl.scrollTop = logEl.scrollHeight;
}

function rebuildLog(): void {
  logEl.replaceChildren();
  log.forEach(appendLogRow);
}

showRx.onchange = rebuildLog;
$('btn-clear').onclick = () => {
  log.length = 0;
  rebuildLog();
};
$('btn-copy').onclick = () => {
  const text = log
    .filter((e) => e.kind !== 'rx' || showRx.checked)
    .map((e) => `${new Date(e.time).toISOString()} ${e.kind} ${e.text}${e.bytes ? `\n  ${toHex(e.bytes)}` : ''}`)
    .join('\n');
  void navigator.clipboard.writeText(text);
};

// ------------------------------------------------------------------ boot

applyLimits();
kb.addEventListener('change', () => {
  if (!kb.connected) backupSaved = false;
  render();
});
kb.addEventListener('stats', renderStats);
// Dev-only hook for checking the read-only views without a keyboard (stripped from production builds).
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__ato87 = { boardTables, kmWork, render, setColors: (c: Uint8Array | null) => (colorWork = c), setLight: (l: LightingState | null) => (lightWork = l), setColorKnown: (v: boolean) => (colorKnown = v) };
}
render();
if (!HeKeyboard.supported()) {
  banner('WebHID is not available. Use Chrome or Edge over https:// or http://localhost.');
  ($('btn-connect') as HTMLButtonElement).disabled = true;
} else {
  addLog({ time: Date.now(), kind: 'info', text: 'dry-run ON (default). Reads are sent, writes are only logged.' });
  void kb.reconnect().then((ok) => ok && onConnected()).catch(() => undefined);
}
