import { HeKeyboard } from './hid';
import { formatWhen } from './time';
import { DriverStore } from './store';
import { mountBoard } from './ui/board';
import { $ } from './ui/dom';
import { mountInspector } from './ui/inspector';
import { askConfirm, mountModals } from './ui/modals';

const store = new DriverStore();
const renderBoard = mountBoard(store);
const renderInspector = mountInspector(store);
const renderModals = mountModals(store);

const dryChk = $<HTMLInputElement>('chk-dry');

function renderTopAndSafety(): void {
  store.enforceProbeOnly();
  const c = store.kb.connected;
  const probeOnly = store.isProbeOnly();

  dryChk.checked = store.kb.dryRun;
  dryChk.disabled = probeOnly;
  $('mode-label').textContent = store.kb.dryRun ? 'Dry-run' : 'Live write';
  $('mode-pill').title = probeOnly
    ? `Probe-only: "${store.kb.device?.productName}" (PID 0x${store.kb.productId?.toString(16)}) is not a confirmed ATO87, so writes are disabled.`
    : 'Dry-run: reads go to the board, writes are only logged';

  $('btn-connect').hidden = c;
  $('btn-disconnect').hidden = !c;
  ($('btn-read') as HTMLButtonElement).disabled = !c || store.busy;
  ($('btn-reset') as HTMLButtonElement).disabled = store.busy || (!store.kb.dryRun && !store.kb.writesAllowed);

  const status = $('status');
  status.textContent = store.busy
    ? 'working…'
    : c
      ? `connected · ${store.kb.knownBoard ? store.model.name : 'probe-only'}`
      : 'disconnected';
  status.className = `pill ${c ? 'ok' : ''} ${store.busy ? 'busy' : ''}`;

  document.body.classList.toggle('live', !store.kb.dryRun);

  const tag = $('safety-mode-tag');
  tag.textContent = store.kb.dryRun ? 'DRY-RUN SAFE' : 'LIVE ARMED';
  tag.className = `safety-tag ${store.kb.dryRun ? 'dry' : 'live'}`;

  $('backup-gate-text').textContent = store.kb.dryRun
    ? 'Writes are simulated in the packet log only.'
    : store.backupMatch
      ? `Board matches your backup ${store.backupMatch.filename} (${formatWhen(store.backupMatch.createdAt)}). Live writes armed.`
      : store.backupSaved
        ? 'Backup saved this session. Live writes armed.'
        : 'Save a backup first to unlock live writes (or load one that matches the board).';

  const pending = store.getPendingSummary();
  const dirtyEl = $('dirty-info');
  dirtyEl.textContent = pending.hasChanges
    ? `Pending: ${pending.labels.join(', ')} change(s).`
    : 'No pending changes.';
  dirtyEl.className = `dirty-info ${pending.hasChanges ? 'has-changes' : ''}`;

  ($('btn-revert') as HTMLButtonElement).disabled = !pending.hasChanges || store.busy;

  const writeBtn = $<HTMLButtonElement>('btn-write');
  writeBtn.textContent = store.kb.dryRun ? 'Log write (dry-run)' : 'Write changes';
  const blockReason = store.writeBlockReason();
  writeBtn.disabled = store.busy || Boolean(blockReason);
  writeBtn.title = blockReason;

  const bannerEl = $('banner');
  if (store.banner) {
    $('banner-text').textContent = store.banner.msg;
    bannerEl.className = `banner ${store.banner.kind}`;
    bannerEl.hidden = false;
  } else {
    bannerEl.hidden = true;
  }
}

function renderAll(): void {
  renderBoard();
  renderInspector();
  renderModals();
  renderTopAndSafety();
}

store.subscribe(renderAll);

// Topbar & Safety actions
$('btn-connect').onclick = () => void store.connect();
$('btn-disconnect').onclick = () => void store.disconnect();
$('btn-read').onclick = () => void store.refreshFromBoard();
$('btn-revert').onclick = () => store.revertChanges();
$('btn-banner-close').onclick = () => store.clearBanner();

dryChk.onchange = async () => {
  if (!dryChk.checked) {
    const ok = await askConfirm({
      title: 'Leave dry-run mode?',
      message:
        'Writes will be SENT directly to the keyboard.\n\n' +
        'Recovery if something goes wrong: Board info → Factory reset, or the official site (vter.driveall.cn) → Reset.',
      confirmLabel: 'Arm live writes',
      danger: true,
    });
    if (!ok) {
      dryChk.checked = true;
      return;
    }
  }
  store.setDryRun(dryChk.checked);
};

$('btn-write').onclick = () =>
  void store.writeChanges((jobs) =>
    askConfirm({
      title: 'Confirm first live write',
      message:
        `First real write this session: ${jobs.map((j) => j.name).join(' + ')}.\n\n` +
        'To undo later: Backup → Load backup… → Write, or Factory reset.',
      confirmLabel: 'Write to keyboard',
      danger: true,
    }),
  );

// Dev-only hook for inspecting views without hardware
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__ato87 = {
    store,
    render: renderAll,
  };
}

renderAll();

if (!HeKeyboard.supported()) {
  store.setBanner('WebHID is not available. Use Chrome or Edge over https:// or http://localhost.');
  ($('btn-connect') as HTMLButtonElement).disabled = true;
} else {
  store.addLog({ time: Date.now(), kind: 'info', text: 'dry-run ON (default). Reads are sent, writes are only logged.' });
  void store.reconnect();
}
