import { FN_KEY_INDEX, MODIFIERS, PICKER_GROUPS, actionLabel, type KeyAction } from '../keymap';
import { CUSTOM_EFFECT, EFFECTS, WRITABLE_EFFECTS, effectName, type LightingState } from '../lighting';
import { RtFlag, decodeRT, rawToMm, rtEnabled } from '../protocol';
import type { DriverStore } from '../store';
import { $, syncRangeFill } from './dom';

function common<T>(vals: T[]): T | undefined {
  return vals.every((v) => v === vals[0]) ? vals[0] : undefined;
}

const hex2 = (n: number) => n.toString(16).padStart(2, '0');


export function mountInspector(store: DriverStore): () => void {
  // ---- Performance controls
  const act = $<HTMLInputElement>('act');
  const rtOn = $<HTMLInputElement>('rt-on');
  const rtSep = $<HTMLInputElement>('rt-sep');
  const rtFull = $<HTMLInputElement>('rt-full');
  const sens = $<HTMLInputElement>('sens');
  const press = $<HTMLInputElement>('press');
  const release = $<HTMLInputElement>('release');

  let lastModelTrip = -1;
  function applyLimitsIfNeeded(): void {
    if (lastModelTrip === store.model.trip) return;
    lastModelTrip = store.model.trip;
    act.min = '10';
    act.max = String(store.model.trip);
    act.step = '1';
    act.value = String(store.model.defaultActuation);
    for (const s of [sens, press, release]) {
      s.min = String(store.model.minSensitivity);
      s.max = String(store.model.maxSensitivity);
      s.step = '1';
      s.value = String(store.model.defaultSensitivity);
    }
  }

  act.oninput = () => store.editSelectedRT((r) => (r.actuation = Number(act.value)));
  rtOn.onchange = () =>
    store.editSelectedRT((r) => {
      if (!rtOn.checked) {
        r.press = r.release = 0;
        r.flags &= ~RtFlag.FullTravel;
      } else if (!rtEnabled(r)) {
        r.press = r.release = store.model.defaultSensitivity;
      }
    });
  rtSep.onchange = () => {
    if (!rtSep.checked) store.editSelectedRT((r) => rtEnabled(r) && (r.release = r.press));
    else store.notify();
  };
  sens.oninput = () => store.editSelectedRT((r) => rtEnabled(r) && (r.press = r.release = Number(sens.value)));
  press.oninput = () => store.editSelectedRT((r) => rtEnabled(r) && (r.press = Number(press.value)));
  release.oninput = () => store.editSelectedRT((r) => rtEnabled(r) && (r.release = Number(release.value)));
  rtFull.onchange = () =>
    store.editSelectedRT((r) => {
      if (!rtEnabled(r)) return;
      r.flags = rtFull.checked ? r.flags | RtFlag.FullTravel : r.flags & ~RtFlag.FullTravel;
    });

  // ---- Keymap controls
  const assignFilter = $<HTMLInputElement>('assign-filter');
  const assignGrid = $('assign-grid');
  const modContainer = $('assign-mods');
  /** The picked new function, as "Group|index" into PICKER_GROUPS ('' = none). */
  let picked = '';

  function populateAssignOptions(query: string): void {
    const q = query.trim().toLowerCase();
    assignGrid.replaceChildren();
    for (const g of PICKER_GROUPS) {
      const matches = g.items
        .map((it, i) => ({ it, i }))
        .filter(({ it }) => !q || it.label.toLowerCase().includes(q) || g.group.toLowerCase().includes(q));
      if (!matches.length) continue;
      const group = document.createElement('div');
      group.className = 'picker-group';
      const label = document.createElement('div');
      label.className = 'picker-group-label';
      label.textContent = g.group;
      const keys = document.createElement('div');
      keys.className = 'picker-keys';
      for (const { it, i } of matches) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pick';
        b.dataset.value = `${g.group}|${i}`;
        b.textContent = it.label;
        b.setAttribute('role', 'option');
        b.onclick = () => {
          picked = b.dataset.value!;
          store.notify();
        };
        keys.appendChild(b);
      }
      group.append(label, keys);
      assignGrid.appendChild(group);
    }
    if (!assignGrid.childElementCount) {
      const empty = document.createElement('p');
      empty.className = 'pane-sub';
      empty.textContent = 'Nothing matches that search.';
      assignGrid.appendChild(empty);
    }
  }
  populateAssignOptions('');

  const modBoxes = MODIFIERS.map((m) => {
    const label = document.createElement('label');
    label.className = 'check';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.onchange = () => store.notify();
    label.append(cb, ` ${m}`);
    modContainer.appendChild(label);
    return cb;
  });

  function pickedAction(): KeyAction | null {
    if (!picked) return null;
    const [g, i] = picked.split('|');
    const a = PICKER_GROUPS.find((x) => x.group === g)?.items[Number(i)]?.action;
    if (!a) return null;
    if (a.kind !== 'key') return a;
    let mods = a.mods;
    modBoxes.forEach((cb, bit) => cb.checked && (mods |= 1 << bit));
    return { kind: 'key', mods, usage: a.usage };
  }

  assignFilter.oninput = () => {
    populateAssignOptions(assignFilter.value);
    store.notify();
  };
  $('btn-assign').onclick = () => {
    const a = pickedAction();
    if (a) store.assignKeymap(a);
  };
  $('btn-assign-default').onclick = () => store.resetKeymapToDefault();

  // ---- Lighting controls
  const lOn = $<HTMLInputElement>('light-on');
  const lEffect = $<HTMLSelectElement>('light-effect');
  const lColor = $<HTMLInputElement>('light-color');
  const lRainbow = $<HTMLInputElement>('light-rainbow');
  const lBright = $<HTMLInputElement>('light-bright');
  const lSpeed = $<HTMLInputElement>('light-speed');
  const lDir = $<HTMLSelectElement>('light-dir');
  const kcColor = $<HTMLInputElement>('kc-color');

  for (const id of WRITABLE_EFFECTS.filter((e) => e !== 0)) {
    const o = document.createElement('option');
    o.value = String(id);
    o.textContent = effectName(id);
    lEffect.appendChild(o);
  }

  lOn.onchange = () => store.editLighting((s: LightingState) => (s.effect = lOn.checked ? store.lastEffect : 0));
  lEffect.onchange = () => store.editLighting((s) => (s.effect = Number(lEffect.value)));
  lColor.oninput = () =>
    store.editLighting((s) => {
      store.colorKnown = true;
      const v = lColor.value;
      s.r = parseInt(v.slice(1, 3), 16);
      s.g = parseInt(v.slice(3, 5), 16);
      s.b = parseInt(v.slice(5, 7), 16);
    });
  lRainbow.onchange = () =>
    store.editLighting((s) => {
      store.colorKnown = true;
      s.rainbow = lRainbow.checked ? 1 : 0;
    });
  lBright.oninput = () => store.editLighting((s) => (s.brightness = Number(lBright.value)));
  lSpeed.oninput = () => store.editLighting((s) => (s.speed = Number(lSpeed.value)));
  lDir.onchange = () => store.editLighting((s) => (s.direction = Number(lDir.value)));

  $('btn-kc-paint').onclick = () => {
    const v = kcColor.value;
    store.paintKeyColors({
      r: parseInt(v.slice(1, 3), 16),
      g: parseInt(v.slice(3, 5), 16),
      b: parseInt(v.slice(5, 7), 16),
    });
  };
  $('btn-kc-clear').onclick = () => store.paintKeyColors({ r: 0, g: 0, b: 0 });
  $('btn-kc-custom').onclick = () => store.useCustomEffect();

  function renderPerf(): void {
    applyLimitsIfNeeded();
    const recs = [...store.selected].map((i) => decodeRT(store.rt, i));
    $('sel-count').textContent = String(recs.length);
    ($('controls') as HTMLFieldSetElement).disabled = recs.length === 0 || store.busy;

    if (!recs.length) {
      for (const id of ['act-val', 'sens-val', 'press-val', 'release-val']) $(id).textContent = '—';
      for (const s of [act, sens, press, release]) syncRangeFill(s);
      return;
    }

    const a = common(recs.map((r) => r.actuation || store.model.defaultActuation));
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

    const separate =
      rtSep.checked || (p !== undefined && rl !== undefined && p !== rl) || p === undefined || rl === undefined;
    rtSep.checked = separate;
    $('row-both').hidden = separate;
    $('row-press').hidden = !separate;
    $('row-release').hidden = !separate;

    const fmt = (v: number | undefined) => (v === undefined ? 'mixed' : v === 0 ? 'off' : `${rawToMm(v)} mm`);
    $('sens-val').textContent = fmt(p === rl ? p : undefined);
    $('press-val').textContent = fmt(p);
    $('release-val').textContent = fmt(rl);
    $('rt-warn').hidden = !recs.some((r) => rtEnabled(r) && (r.press < 5 || r.release < 5));

    for (const s of [act, sens, press, release]) syncRangeFill(s);
  }

  function renderKeymap(): void {
    const table = store.kmWork.keymap;
    const targets = store.assignTargets('keymap');
    $('assign-count').textContent = String(store.selected.size);
    const media = picked.startsWith('Media|');
    modBoxes.forEach((cb) => (cb.disabled = media));
    assignGrid.querySelectorAll<HTMLButtonElement>('.pick').forEach((b) => {
      const on = b.dataset.value === picked;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    const btn = $<HTMLButtonElement>('btn-assign');
    btn.disabled = store.busy || !table || !targets.length || !picked;
    const pa = pickedAction();
    btn.textContent = pa ? `Assign ${actionLabel(pa)}` : 'Pick a key on the right';
    ($('btn-assign-default') as HTMLButtonElement).disabled = store.busy || !table || !targets.length;

    const note = $('assign-note');
    note.hidden = !store.selected.has(FN_KEY_INDEX);
    note.textContent = 'The Fn key itself cannot be remapped on the base layer (you would lose the Fn layer).';

    const cur = $('assign-current');
    if (!table) cur.textContent = 'Read from the board first.';
    else if (store.selected.size === 1) {
      cur.textContent = store.describeSelectedKeymap([...store.selected][0], 'keymap');
    } else {
      cur.textContent = store.selected.size
        ? `${store.selected.size} keys selected.`
        : 'Select one or more keys on the board.';
    }
  }

  function renderFn(): void {
    const detail = $('fn-detail');
    if (!store.kmWork.fn) {
      detail.textContent = 'Read from the board to inspect Fn-layer bindings.';
    } else if (store.selected.size === 1) {
      detail.textContent = store.describeSelectedKeymap([...store.selected][0], 'fn');
    } else {
      detail.textContent = store.selected.size
        ? `${store.selected.size} keys selected. Select a single key to inspect its Fn binding.`
        : 'Select a key on the board to inspect its Fn binding.';
    }
  }

  function renderLighting(): void {
    const s = store.lightWork;
    ($('light-fields') as HTMLFieldSetElement).disabled = !s || store.busy;
    for (const el of [lOn, lBright, lSpeed]) el.disabled = !s || store.busy;
    if (!s) {
      $('light-status').textContent = 'Read from the board first.';
    } else {
      const on = s.effect !== 0;
      const caps = EFFECTS[on ? s.effect : store.lastEffect];
      lOn.checked = on;
      lEffect.value = String(on ? s.effect : store.lastEffect);
      lEffect.disabled = !on;
      lColor.value = `#${hex2(s.r)}${hex2(s.g)}${hex2(s.b)}`;
      lRainbow.checked = !!s.rainbow;
      lRainbow.indeterminate = !store.colorKnown;
      $('light-color-label').textContent = store.colorKnown
        ? 'Colour'
        : 'Colour (unknown: board does not report it, please set it)';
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
      syncRangeFill(lBright);
      syncRangeFill(lSpeed);

      let status =
        s.effect === CUSTOM_EFFECT
          ? 'Custom (per-key) mode active. Paint keys below, then Write changes.'
          : store.isLightDirty()
            ? 'Changed, not written yet: click Write changes.'
            : 'Matches the board.';
      if (!store.colorKnown) {
        status +=
          ' Colour and rainbow are unknown: set both to match your keyboard before writing lighting.';
      }
      $('light-status').textContent = status;
    }

    const can = !!store.colorWork && !store.busy;
    ($('btn-kc-paint') as HTMLButtonElement).disabled = !can || !store.selected.size;
    ($('btn-kc-clear') as HTMLButtonElement).disabled = !can || !store.selected.size;
    ($('btn-kc-custom') as HTMLButtonElement).disabled = !can || !store.lightWork || store.lightWork.effect === CUSTOM_EFFECT;
    $('kc-count').textContent = String(store.selected.size);
    $('kc-note').textContent = !store.colorWork
      ? 'Read from the board first.'
      : store.lightWork?.effect === CUSTOM_EFFECT
        ? 'The Custom effect is selected: the keyboard shows these colours.'
        : 'Per-key colours are only shown in the Custom effect. Paint, then "Use Custom effect", then Write.';
  }

  return function renderInspector(): void {
    if (store.view === 'perf') renderPerf();
    else if (store.view === 'keymap') renderKeymap();
    else if (store.view === 'fn') renderFn();
    else renderLighting();
  };
}
