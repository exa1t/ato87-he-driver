import { actionLabel, decodeKeyEntry, defaultAction, isRemapped } from '../keymap';
import { KEYS, LAYOUT_HEIGHT, LAYOUT_WIDTH } from '../layout';
import { EFFECTS, cssColor, decodeKeyColor, effectName } from '../lighting';
import { RtFlag, decodeRT, rawToMm, rtEnabled, toHex } from '../protocol';
import type { DriverStore, View } from '../store';
import { $ } from './dom';

export function mountBoard(store: DriverStore): () => void {
  const board = $('board');
  const keyEls = new Map<number, HTMLDivElement>();
  board.style.setProperty('--w', String(LAYOUT_WIDTH));
  board.style.setProperty('--h', String(LAYOUT_HEIGHT));

  // Key size follows the space actually available: frame inner width ÷ keyboard width in key units.
  // Clamped so keys stay readable when narrow and don't get silly on huge screens.
  const MIN_U = 36;
  const MAX_U = 84;
  const frame = board.parentElement!;
  function fitBoard(): void {
    const cs = getComputedStyle(frame);
    const inner = frame.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const u = Math.max(MIN_U, Math.min(MAX_U, Math.floor(inner / LAYOUT_WIDTH)));
    board.style.setProperty('--u', `${u}px`);
    // 'sm' hides the RT line: '↓.10↑.10∞' needs about 43px of text room, which keys under ~58px don't have.
    board.dataset.size = u < 58 ? 'sm' : u < 70 ? 'md' : 'lg';
  }
  new ResizeObserver(fitBoard).observe(frame);
  fitBoard();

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

  let painting: null | boolean = null;
  board.addEventListener('mousedown', (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('.key');
    if (!el) return;
    e.preventDefault();
    const idx = Number(el.dataset.idx);
    if (e.ctrlKey || e.metaKey || e.shiftKey) {
      painting = !store.selected.has(idx);
    } else {
      store.selected.clear();
      painting = true;
    }
    if (painting) store.selected.add(idx);
    else store.selected.delete(idx);
    store.notify();
  });

  board.addEventListener('mouseover', (e) => {
    if (painting === null) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>('.key');
    if (!el) return;
    const idx = Number(el.dataset.idx);
    if (painting) store.selected.add(idx);
    else store.selected.delete(idx);
    store.notify();
  });

  window.addEventListener('mouseup', () => {
    painting = null;
  });

  $('btn-all').onclick = () => store.selectAll();
  $('btn-none').onclick = () => store.selectNone();

  document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => {
    b.onclick = () => store.setView(b.dataset.view as View);
  });

  function renderPerf(): void {
    for (const k of KEYS) {
      const el = keyEls.get(k.idx)!;
      el.style.background = '';
      el.classList.remove('remapped', 'lit', 'unlit', 'factory');
      const r = decodeRT(store.rt, k.idx);
      const act = r.actuation || store.model.defaultActuation;
      const hasRt = rtEnabled(r);
      const isCustom = hasRt || act !== store.model.defaultActuation;

      (el.querySelector('.act') as HTMLElement).textContent = rawToMm(act);
      (el.querySelector('.rt') as HTMLElement).textContent = hasRt
        ? `↓${rawToMm(r.press).slice(1)}↑${rawToMm(r.release).slice(1)}${r.flags & RtFlag.FullTravel ? '∞' : ''}`
        : '';

      el.classList.toggle('selected', store.selected.has(k.idx));
      el.classList.toggle('customized', isCustom);
      el.classList.toggle('dirty', store.isRtDirty(k.idx));
      el.title =
        `#${k.idx} ${k.label}\nactuation ${rawToMm(act)} mm${r.actuation ? '' : ' (0 = firmware default)'}\n` +
        (hasRt ? `RT press ${rawToMm(r.press)} / release ${rawToMm(r.release)} mm` : 'RT off') +
        `\nraw: ${toHex(store.rt.subarray(k.idx * 8, k.idx * 8 + 8))}`;
    }

    $('source').textContent = store.rtFromBoard
      ? `Showing values read from ${store.model.name}`
      : 'Not read from a board. Showing defaults (1.20 mm, RT off) for dry-run practice.';
  }

  function renderSecondaryView(): void {
    const view = store.view;
    const table = view === 'keymap' ? store.kmWork.keymap : view === 'fn' ? store.kmWork.fn : store.colorWork;
    const colorsAllZero = !store.hasRgb();

    for (const k of KEYS) {
      const el = keyEls.get(k.idx)!;
      const actEl = el.querySelector('.act') as HTMLElement;
      const rtEl = el.querySelector('.rt') as HTMLElement;
      el.classList.toggle('selected', store.selected.has(k.idx));
      el.classList.remove('dirty', 'customized', 'remapped', 'lit', 'unlit', 'factory');
      el.style.background = '';

      if (!table) {
        actEl.textContent = '…';
        rtEl.textContent = '';
        el.title = `#${k.idx} ${k.label}\nnot read yet`;
        continue;
      }

      if (view === 'lighting') {
        const c = decodeKeyColor(table, k.idx);
        actEl.textContent = '';
        rtEl.textContent = '';
        el.classList.toggle('dirty', store.isKcDirty(k.idx));
        if (colorsAllZero) {
          el.title = `#${k.idx} ${k.label}\nno custom colour stored`;
          continue;
        }
        el.classList.add('lit');
        el.style.background = cssColor(c);
        if (!c.r && !c.g && !c.b) el.classList.add('unlit');
        el.title =
          `#${k.idx} ${k.label}\nstored colour rgb(${c.r}, ${c.g}, ${c.b})\n` +
          `raw: ${toHex(table.subarray(k.idx * 4, k.idx * 4 + 4))}`;
        continue;
      }

      const a = decodeKeyEntry(table, k.idx);
      const remapped = view === 'keymap' ? isRemapped(k.idx, a) : a.kind !== 'default';
      if (a.kind === 'default') {
        const d = view === 'keymap' ? defaultAction(k.idx) : null;
        actEl.textContent = d ? actionLabel(d) : view === 'keymap' && k.label === 'Fn' ? 'Fn' : '';
        rtEl.textContent = view === 'keymap' ? 'default' : '';
        el.classList.add('factory');
      } else {
        actEl.textContent = actionLabel(a);
        rtEl.textContent = remapped ? (view === 'keymap' ? 'remapped' : 'Fn layer') : '';
      }
      el.classList.toggle('remapped', remapped);
      el.classList.toggle('dirty', store.isKmDirty(view === 'keymap' ? 'keymap' : 'fn', k.idx));
      el.title =
        `#${k.idx} ${k.label}\n${view === 'keymap' ? 'base layer' : 'Fn layer'}: ${actionLabel(a)}\n` +
        `raw: ${toHex(table.subarray(k.idx * 4, k.idx * 4 + 4))}`;
    }

    const src = $('source');
    if (view === 'lighting') {
      const s = store.lightWork;
      if (!s) {
        src.textContent = 'Lighting not read yet.';
      } else {
        const caps = EFFECTS[s.effect];
        src.textContent =
          `Effect: ${effectName(s.effect)} · brightness ${s.brightness}/5` +
          (caps?.speed ? ` · speed ${s.speed}/5` : '') +
          (caps?.direction ? ` · direction ${s.direction}` : '') +
          (caps?.color
            ? store.colorKnown
              ? ` · colour rgb(${s.r}, ${s.g}, ${s.b})${s.rainbow ? ' (rainbow on)' : ''}`
              : ' · colour/rainbow unknown'
            : '') +
          (colorsAllZero ? ' · no per-key colours set' : ' · showing per-key colours');
      }
    } else {
      const overrides = table ? KEYS.filter((k) => decodeKeyEntry(table, k.idx).kind !== 'default').length : 0;
      src.textContent = table
        ? `${view === 'keymap' ? 'Base layer' : 'Fn layer (view-only)'}: ${overrides} key(s) with a stored ` +
          `${view === 'keymap' ? 'remap' : 'Fn function'}.`
        : 'Keymap not read yet. Connect and read from the board.';
    }
  }

  const VIEW_TITLES: Record<View, string> = { perf: 'Performance', keymap: 'Remap', fn: 'Fn layer', lighting: 'Lighting' };

  return function renderBoard(): void {
    document.body.dataset.view = store.view;
    $('view-title').textContent = VIEW_TITLES[store.view];
    document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === store.view);
    });
    if (store.view === 'perf') renderPerf();
    else renderSecondaryView();
  };
}
