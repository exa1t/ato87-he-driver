import type { LogEntry } from '../hid';
import { profileFileName } from '../profile';
import { toHex } from '../protocol';
import { formatWhen } from '../time';
import type { DriverStore } from '../store';
import { $, downloadJson } from './dom';

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  requireText?: string;
  inputLabel?: string;
}

export function openOverlay(id: string): void {
  const el = $(id);
  el.hidden = false;
  el.setAttribute('aria-hidden', 'false');
}

export function closeOverlay(id: string): void {
  const el = $(id);
  el.hidden = true;
  el.setAttribute('aria-hidden', 'true');
}

export function askConfirm(opts: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const title = $('confirm-title');
    const msg = $('confirm-message');
    const wrap = $('confirm-input-wrap');
    const input = $<HTMLInputElement>('confirm-input');
    const inputLabel = $('confirm-input-label');
    const okBtn = $<HTMLButtonElement>('confirm-ok');
    const cancelBtn = $<HTMLButtonElement>('confirm-cancel');

    title.textContent = opts.title;
    msg.textContent = opts.message;
    okBtn.textContent = opts.confirmLabel ?? 'Confirm';
    okBtn.className = opts.danger ? 'btn-danger' : 'btn-cta';

    if (opts.requireText) {
      wrap.hidden = false;
      inputLabel.textContent = opts.inputLabel ?? `Type ${opts.requireText} to confirm`;
      input.value = '';
      okBtn.disabled = true;
      input.oninput = () => {
        okBtn.disabled = input.value !== opts.requireText;
      };
    } else {
      wrap.hidden = true;
      okBtn.disabled = false;
      input.oninput = null;
    }

    const done = (result: boolean) => {
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      closeOverlay('modal-confirm');
      resolve(result);
    };

    okBtn.onclick = () => done(true);
    cancelBtn.onclick = () => done(false);
    openOverlay('modal-confirm');
    if (opts.requireText) input.focus();
    else okBtn.focus();
  });
}

export function mountModals(store: DriverStore): () => void {
  // Generic close triggers
  document.querySelectorAll<HTMLElement>('[data-close]').forEach((el) => {
    el.onclick = () => closeOverlay(el.dataset.close!);
  });

  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    for (const id of ['drawer-log', 'modal-profiles', 'modal-backup', 'modal-info']) {
      if (!$(id).hidden) closeOverlay(id);
    }
  });

  $('btn-open-profiles').onclick = () => openOverlay('modal-profiles');
  $('btn-open-backup').onclick = () => openOverlay('modal-backup');
  $('btn-open-info').onclick = () => openOverlay('modal-info');
  $('btn-open-log').onclick = () => openOverlay('drawer-log');

  // ---- Backup
  $('btn-backup-save').onclick = async () => {
    const res = await store.createBackup();
    if (!res) return;
    downloadJson(res.filename, res.file);
    $('backup-info').textContent =
      `Saved ${res.filename} (SHA-256 ${res.file.sha256.slice(0, 12)}…). ` +
      `Tables: ${Object.keys(res.file.tables).join(', ')}. Real writes unlocked.`;
    store.notify();
  };

  const backupInput = $<HTMLInputElement>('file-backup');
  $('btn-backup-load').onclick = () => backupInput.click();
  backupInput.onchange = async () => {
    const f = backupInput.files?.[0];
    backupInput.value = '';
    if (!f) return;
    await store.loadBackupText(await f.text(), f.name);
    closeOverlay('modal-backup');
  };

  // ---- Profiles
  $('btn-profile-save').onclick = async () => {
    const input = $<HTMLInputElement>('profile-name');
    const name = input.value;
    await store.saveProfile(name, (trimmed) =>
      askConfirm({
        title: 'Overwrite profile?',
        message: `A profile named "${trimmed}" already exists. Overwrite it?`,
        confirmLabel: 'Overwrite',
      }),
    );
    input.value = '';
  };

  const profileInput = $<HTMLInputElement>('file-profile');
  $('btn-profile-import').onclick = () => profileInput.click();
  profileInput.onchange = async () => {
    const f = profileInput.files?.[0];
    profileInput.value = '';
    if (!f) return;
    await store.importProfileText(await f.text(), (name) =>
      askConfirm({
        title: 'Replace profile?',
        message: `A profile named "${name}" already exists. Replace it?`,
        confirmLabel: 'Replace',
      }),
    );
  };

  // ---- Factory Reset
  $('btn-reset').onclick = async () => {
    const ok = await askConfirm({
      title: 'Factory reset keyboard',
      message:
        'This sends AA 0F FF to the keyboard, resetting keymap, RT, lighting, and macros. Calibration is kept.',
      confirmLabel: 'Factory reset',
      danger: true,
      requireText: 'RESET',
      inputLabel: 'Type RESET to confirm',
    });
    if (!ok) return;
    closeOverlay('modal-info');
    await store.factoryReset();
  };

  // ---- Packet log
  const logEl = $('log');
  const showRx = $<HTMLInputElement>('chk-rx');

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
    while (logEl.childElementCount > 3000) logEl.firstElementChild?.remove();
    if (stick) logEl.scrollTop = logEl.scrollHeight;
  }

  function rebuildLog(): void {
    logEl.replaceChildren();
    store.log.forEach(appendLogRow);
  }

  store.subscribeLog((entry) => {
    $('log-count').textContent = String(store.log.length);
    if (entry === null) rebuildLog();
    else appendLogRow(entry);
  });

  showRx.onchange = rebuildLog;
  $('btn-clear').onclick = () => store.clearLog();
  $('btn-copy').onclick = () => {
    void navigator.clipboard.writeText(store.formatLogText(showRx.checked));
  };

  function renderProfiles(): void {
    const list = $('profile-list');
    const items = store.getProfiles();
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
      date.textContent = formatWhen(p.createdAt);

      const mk = (label: string, cls: string, fn: () => void) => {
        const b = document.createElement('button');
        b.className = cls;
        b.textContent = label;
        b.disabled = store.busy;
        b.onclick = fn;
        return b;
      };

      li.append(
        name,
        date,
        mk('Load', 'btn-small', () => {
          void store.loadProfile(p).then(() => closeOverlay('modal-profiles'));
        }),
        mk('Export', 'btn-small', () => downloadJson(profileFileName(p), p)),
        mk('Delete', 'btn-small', () => {
          void askConfirm({
            title: 'Delete profile?',
            message: `Delete the saved profile "${p.name}" from this browser? (The keyboard is not changed.)`,
            confirmLabel: 'Delete',
            danger: true,
          }).then((ok) => {
            if (ok) store.deleteSavedProfile(p.name);
          });
        }),
      );
      list.appendChild(li);
    }
    ($('btn-profile-save') as HTMLButtonElement).disabled = store.busy;
  }

  function renderBoardInfo(): void {
    const dl = $('info');
    const info = store.boardInfo;
    if (!info) return;
    dl.replaceChildren();
    const rows: Array<[string, string]> = [
      ['Model', info.modelName],
      [
        'VID/PID echo',
        `0x${info.vidEcho.toString(16).padStart(4, '0')} / 0x${info.pidEcho.toString(16).padStart(4, '0')}` +
          (info.vidPidMatchesUsb ? ' ✔ matches USB' : ' ✘ differs from USB'),
      ],
      ['Firmware', info.firmware],
      ['Switch model id (unverified)', String(info.switchModel)],
      ['Device info raw', info.deviceInfoRaw],
      ['Polling rate', info.pollingRateText],
      ['Top dead zone (raw)', String(info.topDeadZone)],
      ['Bottom dead zone (raw)', String(info.bottomDeadZone)],
      ['Stability mode', info.stability ? 'on' : 'off'],
      ['Adaptive calibration', info.autoCalibration ? 'on' : 'off'],
      ['Single-key wakeup', info.singleKeyWakeup ? 'on' : 'off'],
      ['Sleep timer (raw)', String(info.sleepTimer)],
    ];
    for (const [k, v] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      dl.append(dt, dd);
    }
  }

  function renderStats(): void {
    const s = store.kb.stats;
    $('stats').textContent =
      s.requests || s.timeouts
        ? `${s.requests} replies · avg ${s.avgLatencyMs.toFixed(1)} ms · last ${s.lastLatencyMs.toFixed(1)} ms · ${s.timeouts} timeouts`
        : '';
  }

  return function renderModals(): void {
    renderProfiles();
    renderBoardInfo();
    renderStats();
    ($('btn-backup-save') as HTMLButtonElement).disabled = store.busy || !store.rtFromBoard;
    ($('btn-backup-load') as HTMLButtonElement).disabled = store.busy;
    if (!store.backupSaved && !store.rtFromBoard) {
      $('backup-info').textContent = 'Real writes are locked until you read from the board and save a backup.';
    } else if (store.backupMatch && !$('backup-info').textContent.startsWith('Saved ')) {
      $('backup-info').textContent =
        `The board matches your backup ${store.backupMatch.filename} from ${formatWhen(store.backupMatch.createdAt)},` +
        'so live writes are unlocked without saving a new one. Keep that file: it is your undo.';
    } else if (!store.backupSaved) {
      $('backup-info').textContent =
        'The board does not match any backup saved in this browser (it may have changed). Save a new backup to unlock live writes.';
    }
    const badge = $('backup-badge');
    badge.className = `badge-dot ${store.backupSaved ? 'ok' : 'warn'}`;
    badge.title = store.backupSaved ? 'Backup saved for this session' : 'Backup required before live write';
    $('log-count').textContent = String(store.log.length);
  };
}
