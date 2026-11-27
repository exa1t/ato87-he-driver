# ATO87 HE custom driver

**Live:** https://exa1t.github.io/ato87-he-driver/ (Chrome or Edge; dry-run is on by default)


A minimal WebHID configurator for the VTER ATO87 HE, written from the reverse-engineered spec in
[PROTOCOL.md](PROTOCOL.md).

## Run

```powershell
npm install
npm run dev      # http://localhost:5173 (Chrome or Edge; WebHID works on localhost)
npm test         # encoder unit tests
npm run build    # type-check + production build into dist/
```

## Safety model

- **Dry-run is on by default.** Reads (`0x10`, `0x11`, `0x17`) go to the board so you can see real
  values. Writes (`0x27`, `0x21`, `0x00`, `0x0F`) are only shown in the packet log.
- Every packet passes an allow-list check (`assertAllowed` in `src/protocol.ts`) right before
  `sendReport`. It checks the command *and* its arguments (LEN, offset, table bounds, zeroed
  reserved bytes). Calibration, firmware and unknown commands are refused.
- **Identity gate:** real writes only go to a device whose PID is known and whose product name is
  "Ato87", after its device-info table was read. Anything else is probe-only (dry-run locked on).
- **Write validator:** before any write, the RT table is compared with the last board read. It
  refuses changes to the switch-type byte, protected flag bits or unused bytes, and values outside
  the model's range.
- Replies must echo the request's command and offset. After a timeout there is a 100 ms quiet
  period before the retry.
- A Web Lock stops two tabs of this driver from using the board at once. (The official site doesn't
  use this lock, so close it first.)
- **Backup before writing:** real writes stay locked until you click **Save RT backup**. That
  downloads the board's RT table as JSON with a SHA-256 checksum. **Load backup…** puts a backup
  into the editor (it never writes by itself); you restore it with the normal Write button.
- A real write needs the RT table to have been read from the board in this session
  (read-modify-write). The first real write asks for confirmation. Each write is followed by a
  read-back that verifies it.
- Recovery: the **Factory reset** button (`AA 0F FF`, type `RESET` to confirm), or the official
  site → Reset.

## Profiles vs backups

- **Backup:** an exact snapshot of the board, for recovery. Lighting colour/rainbow are never restored
  from a backup, because this firmware does not report them.
- **Profile:** a named setup taken from the editor (RT, keymap, per-key colours, lighting including
  the colour when known). It's saved in the browser and can be exported/imported as JSON. Loading only
  fills the editor; Write applies it, and the board's switch type is always kept.

## Layout

| File | Role |
|---|---|
| `src/protocol.ts` | Pure encoders/decoders, allow-list, model limits |
| `src/hid.ts` | WebHID transport: connect, queued stop-and-wait transfers, dry-run |
| `src/layout.ts` | 87-key TKL geometry + firmware key indexes |
| `src/keymap.ts` | Keymap encode/decode, HID usage names, assign catalog, write validator |
| `src/lighting.ts` | Lighting effect + per-key colours: encode/decode, validators, firmware quirks |
| `src/backup.ts` | Backup files v2 (RT + keymaps + lighting) with SHA-256; v1 still loads |
| `scripts/hw.ts` | Terminal hardware-test runner (node-hid + the driver's own code); stages in the file header |
| `src/profile.ts` | Profiles: named setups from the editor, saved in the browser and as JSON files (import/export) |
| `src/fake-board.ts` | Simulated ATO87 used by `hid.test.ts` (test-only, not bundled) |
| `src/main.ts` | UI |
| `analysis/` | Prettified vendor bundles (reference only, not shipped) |
